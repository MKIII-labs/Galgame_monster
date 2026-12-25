/**
 * Phase 2B 审阅服务集成验证（真实 HTTP + 真实写盘）：
 * - /api/changes/flags、/api/changes/review
 * - /api/changes/diff?undo=&path=&live=1&dispositions=1
 * - POST /api/changes/hunks（accept 持久化 / reject 写盘 / 幂等 / 版本与磁盘冲突）
 * - POST /api/changes/settle（单条 / 整批逆序回滚 / 预检失败整批不改 / 旧 adapter 兼容）
 * - POST /api/changes/ack-expired（过期后 410）
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/review-api.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "review-api-token";
const SID = "s_review_api";
const OTHER_SID = "s_review_api_other";
type Dict = Record<string, unknown>;

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-review-api-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
for (const d of [dataDir, resolve(dataDir, "sessions"), resolve(dataDir, "session_store"), box]) {
  mkdirSync(d, { recursive: true });
}
const ORIG_TEXT = "review-1\nREVIEW_TOKEN_A\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8\nline-9\nreview-10\nREVIEW_TOKEN_B\nline-12\n";
writeFileSync(resolve(box, "review.txt"), ORIG_TEXT, "utf8");

const config: Dict = {
  chat_api_key: "test-key", chat_url: "http://127.0.0.1:1", chat_model: "test-model", chat_kind: "openai",
  chat_context_limit: 128000, chat_reserve_output: 1024, chat_max_tokens: 0, chat_output_window_ratio: 0.25,
  chat_think_enabled: false, search_enabled: false, chat_fallback: [], chat_presets: {}, usage_daily_tokens: 0,
  history_process_keep_turns: 0, history_process_digest: 0, agent_acceptance_review: false, agent_plan_review: false,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");
writeFileSync(resolve(dataDir, "sessions", "index.json"), JSON.stringify({
  current: SID, order: [SID, OTHER_SID], deleted: [], saved_at: 1,
}), "utf8");
function sessionRow(id: string, title: string): string {
  return JSON.stringify({
    saved_at: 1,
    session: {
      id, title, updated_at: 1, messages: [], use_memory: false, use_profile: false,
      scene: "general", sandbox: box, agent_enabled: true, approval_mode: "full",
    },
  }, null, 2);
}
writeFileSync(resolve(dataDir, "session_store", `${SID}.json`), sessionRow(SID, "审阅会话"));
writeFileSync(resolve(dataDir, "session_store", `${OTHER_SID}.json`), sessionRow(OTHER_SID, "其他会话"));

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
env["GM_PORT"] = "0";
env["GM_TOKEN"] = TOKEN;
env["GM_DATA_DIR"] = dataDir;
delete env["GM_CHANGE_STORE_V2"];
delete env["GM_REVIEW_STORE_V2"];
delete env["GM_DIFF_VIEWER_V2"];
const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env,
  stdout: "pipe",
  stderr: "inherit",
});

async function waitPort(): Promise<number> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /serving (\d+)/.exec(buf);
    if (m) { reader.releaseLock(); return Number(m[1]); }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}
async function getJson(base: string, path: string): Promise<{ status: number; body: Dict }> {
  const res = await fetch(`${base}${path}`, {
    headers: { "X-Auth-Token": TOKEN }, signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let body: Dict = {};
  try { body = JSON.parse(text) as Dict; } catch { body = { raw: text }; }
  return { status: res.status, body };
}
async function post(base: string, path: string, payload: Dict): Promise<{ status: number; body: Dict }> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, ...payload }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json() as Dict;
  return { status: res.status, body };
}
function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) sp.set(k, String(v));
  return sp.toString();
}
const fileText = (rel: string): string => readFileSync(resolve(box, rel), "utf8");

async function replaceOnce(base: string, rel: string, query: string, replacement: string): Promise<string> {
  const r = await post(base, "/api/ide/replace", {
    query, replacement, regex: false, dry_run: false, glob: rel,
  });
  check(`replace 事务成功（${query}）`, r.body["ok"] === true && Boolean(r.body["token"]), JSON.stringify(r.body));
  return String(r.body["token"] ?? "");
}
async function findChangeByFile(base: string, rel: string): Promise<{ change: Dict; file: Dict } | null> {
  const list = await getJson(base, `/api/changes?${qs({ session_id: SID, limit: 100 })}`);
  const changes = (list.body["changes"] ?? []) as Dict[];
  for (const c of changes) {
    for (const f of (c["files"] ?? []) as Dict[]) {
      if (f["rel_path"] === rel) return { change: c, file: f };
    }
  }
  return null;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // flags
  const flags = await getJson(base, "/api/changes/flags");
  check("flags 默认开启", flags.status === 200 && flags.body["ok"] === true
    && flags.body["changeStoreV2"] === true && flags.body["reviewStoreV2"] === true
    && flags.body["diffViewerV2"] === true, JSON.stringify(flags.body));

  // 产生第一个变更（两处替换）
  const t1 = await replaceOnce(base, "review.txt", "REVIEW_TOKEN", "REVIEW_CHANGED");
  check("第一次替换写盘", fileText("review.txt").includes("REVIEW_CHANGED_A")
    && fileText("review.txt").includes("REVIEW_CHANGED_B"), fileText("review.txt"));

  // 审阅列表
  const rv = await getJson(base, `/api/changes/review?${qs({ session_id: SID, status: "pending", limit: 100 })}`);
  check("review 列表返回变更与文件", rv.status === 200 && rv.body["ok"] === true
    && Number(rv.body["total"]) >= 1 && Array.isArray(rv.body["changes"]), JSON.stringify(rv.body).slice(0, 200));
  const found1 = await findChangeByFile(base, "review.txt");
  check("找到 review.txt 变更", Boolean(found1?.change["id"]) && Boolean(found1?.file["id"]));
  const changeId = String(found1?.change["id"]);
  const fileId = String(found1?.file["id"]);

  // 未启用前：未知 undo 查找 404
  const unknown = await getJson(base, `/api/changes/diff?${qs({
    session_id: SID, undo: "a_deadbeef00", path: "review.txt",
  })}`);
  check("未知 undo 返回 404 CHANGE_NOT_FOUND", unknown.status === 404
    && unknown.body["code"] === "CHANGE_NOT_FOUND", JSON.stringify(unknown.body));

  // 用 undo+path+live+dispositions 取 DiffDocument
  const diffPath = (extra: Record<string, string | number | undefined> = {}): string => `/api/changes/diff?${qs({
    session_id: SID, undo: t1, path: "review.txt", live: 1, dispositions: 1, context: 3, ...extra,
  })}`;
  const d0 = await getJson(base, diffPath());
  const hunks0 = (d0.body["hunks"] ?? []) as Dict[];
  check("live diff 返回统一文档", d0.status === 200 && d0.body["ok"] === true
    && d0.body["render_mode"] === "monaco-diff" && hunks0.length === 2
    && hunks0.every((h, i) => h["index"] === i)
    && typeof d0.body["disk_sha"] === "string" && String(d0.body["disk_sha"]).length === 40
    && d0.body["version"] === 1 && d0.body["change_id"] === changeId,
  JSON.stringify({ status: d0.status, hunks: hunks0.length, v: d0.body["version"] }));
  const diskSha0 = String(d0.body["disk_sha"]);

  // hunk accept 持久化 + 幂等 + 版本冲突
  const acc = await post(base, "/api/changes/hunks", {
    change_id: changeId, file_id: fileId, hunks: [0], action: "accept", version: 1, op_id: "hunk-acc-1",
  });
  check("hunk accept 成功且版本 +1", acc.status === 200 && acc.body["ok"] === true
    && acc.body["version"] === 2 && acc.body["action"] === "accept", JSON.stringify(acc.body));
  const accReplay = await post(base, "/api/changes/hunks", {
    change_id: changeId, file_id: fileId, hunks: [0], action: "accept", version: 1, op_id: "hunk-acc-1",
  });
  check("hunk accept 幂等回放", accReplay.status === 200 && accReplay.body["replayed"] === true
    && accReplay.body["version"] === 2, JSON.stringify(accReplay.body));
  const staleVer = await post(base, "/api/changes/hunks", {
    change_id: changeId, file_id: fileId, hunks: [1], action: "accept", version: 1,
  });
  check("版本冲突 409", staleVer.status === 409 && staleVer.body["code"] === "VERSION_CONFLICT",
    JSON.stringify({ s: staleVer.status, b: staleVer.body }));
  const d1 = await getJson(base, diffPath());
  const hunks1 = (d1.body["hunks"] ?? []) as Dict[];
  check("accept 处置跨请求持久", d1.status === 200 && hunks1[0]?.["disposition"] === "accept"
    && hunks1[1]?.["disposition"] === undefined
    && (d1.body["review"] as Dict)?.["accepted"] === 1, JSON.stringify(d1.body["review"]));
  const rv2 = await getJson(base, `/api/changes/review?${qs({ session_id: SID, limit: 100 })}`);
  const rvChange = ((rv2.body["changes"] ?? []) as Dict[]).find((c) => c["id"] === changeId);
  const rvFile = ((rvChange?.["files"] ?? []) as Dict[])[0];
  check("review 列表带 dispositions", rvFile?.["dispositions"] instanceof Array
    && (rvFile["dispositions"] as unknown[]).length === 1, JSON.stringify(rvFile?.["dispositions"]));

  // hunk reject 写盘 + 磁盘冲突
  const badSha = await post(base, "/api/changes/hunks", {
    change_id: changeId, file_id: fileId, hunks: [1], action: "reject",
    expected_sha: "0".repeat(40), version: 2,
  });
  check("磁盘 sha 不符 409", badSha.status === 409 && badSha.body["code"] === "DISK_CONFLICT",
    JSON.stringify({ s: badSha.status, c: badSha.body["code"] }));
  const rej = await post(base, "/api/changes/hunks", {
    change_id: changeId, file_id: fileId, hunks: [1], action: "reject",
    expected_sha: diskSha0, version: 2, op_id: "hunk-rej-1",
  });
  check("hunk reject 写盘成功", rej.status === 200 && rej.body["ok"] === true
    && rej.body["changed"] === 1 && rej.body["version"] === 3
    && typeof rej.body["token"] === "string", JSON.stringify(rej.body));
  const afterReject = fileText("review.txt");
  check("reject 只恢复第二段", afterReject.includes("REVIEW_CHANGED_A")
    && afterReject.includes("REVIEW_TOKEN_B") && !afterReject.includes("REVIEW_CHANGED_B"), afterReject);
  const staleDisk = await post(base, "/api/changes/hunks", {
    change_id: changeId, file_id: fileId, hunks: [0], action: "reject",
    expected_sha: diskSha0, version: 3,
  });
  check("旧磁盘 sha 再次拒绝冲突 409", staleDisk.status === 409
    && staleDisk.body["code"] === "DISK_CONFLICT", JSON.stringify(staleDisk.body));
  const d2 = await getJson(base, diffPath());
  const hunks2 = (d2.body["hunks"] ?? []) as Dict[];
  check("reject 后 live diff 只剩 1 段且 accepted 处置按指纹保留", d2.status === 200 && hunks2.length === 1
    && hunks2[0]?.["disposition"] === "accept" && d2.body["version"] === 3,
  JSON.stringify({ n: hunks2.length, v: d2.body["version"], d: hunks2[0]?.["disposition"] }));
  const rvList2 = await getJson(base, `/api/changes?${qs({ session_id: SID, limit: 100 })}`);
  const derived = ((rvList2.body["changes"] ?? []) as Dict[])
    .find((c) => (c["meta"] as Dict)?.["review_action"] === "reject_hunk");
  check("reject 产生可撤销的新 ChangeSet", Boolean(derived)
    && (derived?.["meta"] as Dict)?.["parent_change"] === changeId, JSON.stringify(derived?.["meta"]));

  // 旧 adapter 兼容：旧 /api/sandbox/diff 仍能打开当前变更
  const oldDiff = await post(base, "/api/sandbox/diff", { path: "review.txt", undo: t1 });
  check("旧 /api/sandbox/diff 仍可用", oldDiff.status === 200 && oldDiff.body["ok"] === true
    && String(oldDiff.body["new"]).includes("REVIEW_CHANGED_A"), JSON.stringify(oldDiff.body).slice(0, 200));

  // 整批预检失败：未知 token 整批不改
  const batchBad = await post(base, "/api/changes/settle", {
    action: "reject", tokens: [t1, "a_deadbeef00"],
  });
  check("整批未知 token 404 CHANGE_NOT_FOUND", batchBad.status === 404
    && batchBad.body["code"] === "CHANGE_NOT_FOUND", JSON.stringify({ s: batchBad.status, b: batchBad.body }));
  check("整批预检失败磁盘未变", fileText("review.txt").includes("REVIEW_CHANGED_A")
    && fileText("review.txt").includes("REVIEW_TOKEN_B"), fileText("review.txt"));

  // 单条 settle reject（用 token；版本与磁盘校验）
  const settleBadVer = await post(base, "/api/changes/settle", {
    action: "reject", change_id: changeId, tokens: [t1], expected_version: 1,
  });
  check("settle 版本冲突 409", settleBadVer.status === 409
    && settleBadVer.body["code"] === "VERSION_CONFLICT", JSON.stringify(settleBadVer.body));
  const settleRej = await post(base, "/api/changes/settle", {
    action: "reject", change_id: changeId, tokens: [t1], expected_version: 3, op_id: "settle-rej-1",
  });
  check("settle reject 成功并恢复磁盘", settleRej.status === 200 && settleRej.body["ok"] === true
    && fileText("review.txt") === ORIG_TEXT, JSON.stringify({ b: settleRej.body, txt: fileText("review.txt") }));
  const settleReplay = await post(base, "/api/changes/settle", {
    action: "reject", tokens: [t1], op_id: "settle-rej-1",
  });
  check("settle 幂等回放", settleReplay.status === 200 && settleReplay.body["replayed"] === true,
    JSON.stringify(settleReplay.body));
  const rvAfterRej = await getJson(base, `/api/changes?${qs({ session_id: SID, limit: 100 })}`);
  const origChange = ((rvAfterRej.body["changes"] ?? []) as Dict[]).find((c) => c["id"] === changeId);
  check("原变更状态 rejected", origChange?.["status"] === "rejected", String(origChange?.["status"]));
  const oldUndoAfter = await post(base, "/api/agent/undo", { token: t1 });
  check("已拒绝的旧 token 不能再撤销", oldUndoAfter.body["ok"] === false, JSON.stringify(oldUndoAfter.body));

  // settle accept（按 token 解析）+ 已处理后冲突
  const t2 = await replaceOnce(base, "review.txt", "REVIEW_TOKEN_A", "REVIEW_KEPT");
  const settleAcc = await post(base, "/api/changes/settle", { action: "accept", tokens: [t2] });
  check("settle accept 成功且保留磁盘", settleAcc.status === 200 && settleAcc.body["ok"] === true
    && fileText("review.txt").includes("REVIEW_KEPT"), JSON.stringify(settleAcc.body));
  const settledAgain = await post(base, "/api/changes/settle", { action: "reject", tokens: [t2] });
  check("已接受后拒绝 409 SETTLED", settledAgain.status === 409
    && settledAgain.body["code"] === "SETTLED", JSON.stringify({ s: settledAgain.status, b: settledAgain.body }));

  // 整批拒绝：同一文件两次替换，逆序回滚到最初
  const t3 = await replaceOnce(base, "review.txt", "REVIEW_KEPT", "REVIEW_STEP3");
  const t4 = await replaceOnce(base, "review.txt", "REVIEW_STEP3", "REVIEW_STEP4");
  const list4 = await getJson(base, `/api/changes?${qs({ session_id: SID, limit: 100 })}`);
  const pendingChanges = ((list4.body["changes"] ?? []) as Dict[]).filter((c) => c["status"] === "pending");
  check("两次替换各产生 pending 变更", pendingChanges.filter((c) => ((c["files"] ?? []) as Dict[]).some((f) => f["rel_path"] === "review.txt")).length >= 2,
    String(pendingChanges.length));
  const batchRej = await post(base, "/api/changes/settle", { action: "reject", tokens: [t3, t4] });
  const afterBatch = fileText("review.txt");
  check("整批拒绝逆序回滚到第二次替换前", batchRej.status === 200 && batchRej.body["ok"] === true
    && afterBatch === ORIG_TEXT.replace("REVIEW_TOKEN_A", "REVIEW_KEPT"), JSON.stringify({ b: batchRej.body, afterBatch }));

  // ack-expired + 过期后 410
  const t5 = await replaceOnce(base, "review.txt", "REVIEW_KEPT", "REVIEW_EXP");
  const ack = await post(base, "/api/changes/ack-expired", { tokens: [t5] });
  check("ack-expired 成功", ack.status === 200 && ack.body["ok"] === true
    && Number(ack.body["done"]) >= 1, JSON.stringify(ack.body));
  const expDiff = await getJson(base, `/api/changes/diff?${qs({
    session_id: SID, undo: t5, path: "review.txt", live: 1,
  })}`);
  check("过期后 diff 返回 410", expDiff.status === 410 && expDiff.body["code"] === "EXPIRED",
    JSON.stringify({ s: expDiff.status, b: expDiff.body }));
  const expSettle = await post(base, "/api/changes/settle", { action: "accept", tokens: [t5] });
  check("过期后 settle 返回 410", expSettle.status === 410 && expSettle.body["code"] === "EXPIRED",
    JSON.stringify({ s: expSettle.status, b: expSettle.body }));
  check("过期处理不改文件", fileText("review.txt").includes("REVIEW_EXP"), fileText("review.txt"));

  // 跨会话归属
  const cross = await getJson(base, `/api/changes/diff?${qs({
    session_id: OTHER_SID, change_id: changeId, file_id: fileId,
  })}`);
  check("跨会话读 diff 404", cross.status === 404, String(cross.status));
  const crossPost = await post(base, "/api/changes/hunks", {
    session_id: OTHER_SID, change_id: changeId, file_id: fileId, hunks: [0], action: "accept",
  });
  check("跨会话动作 404", crossPost.status === 404, String(crossPost.status));

  // 非法参数
  const noSid = await fetch(`${base}/api/changes/settle`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ action: "accept" }),
  });
  check("缺 session_id 400", noSid.status === 400, String(noSid.status));

  if (failures.length) {
    console.log("FAIL review-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   review-api");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try { proc.kill(); } catch { /* ignore */ }
  try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
}
main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
