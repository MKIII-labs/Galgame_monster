/**
 * Phase 1 读接口集成验证：
 * - GET /api/changes（分页/过滤/字段/权限）
 * - GET /api/changes/diff（DiffDocument/ETag/304/选项/编码/二进制/分级/快照缺失）
 * - 旧 /api/sandbox/diff adapter 兼容与影子对比
 * - 旧 undo API 与新 ChangeStore 状态联动
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/changes-api.ts
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import iconv from "iconv-lite";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "changes-api-token";
const SID = "s_changes_api";
const OTHER_SID = "s_changes_api_other";

type Dict = Record<string, unknown>;

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-changes-api-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "undo"), { recursive: true });
mkdirSync(box, { recursive: true });

// ---------- 写入磁盘上的「写后」状态与旧 undo 快照（模拟已有会话） ----------
const aPath = resolve(box, "a.ts");
writeFileSync(aPath, "line1\nLINE2\n", "utf8");
const bPath = resolve(box, "b.txt");
writeFileSync(bPath, "b\n", "utf8");
const binPath = resolve(box, "bin.dat");
writeFileSync(binPath, Buffer.from([0, 1, 2, 3, 0xff]));
const eolPath = resolve(box, "eol.txt");
writeFileSync(eolPath, "a\nb\n", "utf8");
const wsPath = resolve(box, "ws.txt");
writeFileSync(wsPath, "code here\n", "utf8");
const gbOldBuf = Buffer.from(iconv.encode("中文\n", "gb18030"));
const gbNewBuf = Buffer.from(iconv.encode("中文\n改动\n", "gb18030"));
const gbPath = resolve(box, "gb.txt");
writeFileSync(gbPath, gbNewBuf);
const bigBase = Array.from({ length: 1200 }, (_, i) => `line-${i}-` + "x".repeat(1000));
const bigNewArr = [...bigBase];
bigNewArr[600] = "CHANGED";
const bigOldText = bigBase.join("\n") + "\n";
const bigNewText = bigNewArr.join("\n") + "\n";
const bigPath = resolve(box, "big.txt");
writeFileSync(bigPath, bigNewText, "utf8");

function restoreOp(path: string, oldBuf: Buffer, newBuf?: Buffer | null, existed = true): Dict {
  const op: Dict = { kind: "restore", path, existed, data: oldBuf.toString("base64"), _b64: true };
  if (newBuf !== undefined) {
    op["after"] = newBuf === null ? "" : newBuf.toString("base64");
    op["_after_b64"] = true;
    op["after_existed"] = newBuf !== null;
  }
  return op;
}
const sidKey = createHash("sha1").update(SID, "utf8").digest("hex").slice(0, 16);
writeFileSync(resolve(dataDir, "undo", `${sidKey}.json`), JSON.stringify({
  version: 1,
  tokens: {
    t_modify: {
      label: "改 a", ts: 10, undone: false,
      ops: [restoreOp(aPath, Buffer.from("line1\nline2\n"), Buffer.from("line1\nLINE2\n"))],
    },
    t_add: {
      label: "加 b", ts: 11, undone: false,
      ops: [restoreOp(bPath, Buffer.alloc(0), Buffer.from("b\n"), false)],
    },
    t_delete: {
      label: "删 gone", ts: 12, undone: false,
      ops: [restoreOp(resolve(box, "gone.txt"), Buffer.from("bye\n"), null)],
    },
    t_rename: {
      label: "重命名", ts: 13, undone: false,
      ops: [{ kind: "move_back", src: resolve(box, "old.txt"), dst: resolve(box, "moved.txt") }],
    },
    t_binary: {
      label: "二进制", ts: 14, undone: false,
      ops: [restoreOp(binPath, Buffer.from([0, 1, 2, 3, 0xfe]))],
    },
    t_eol: {
      label: "EOL", ts: 15, undone: false,
      ops: [restoreOp(eolPath, Buffer.from("a\r\nb\r\n"), Buffer.from("a\nb\n"))],
    },
    t_ws: {
      label: "空白", ts: 16, undone: false,
      ops: [restoreOp(wsPath, Buffer.from("code  here\n"), Buffer.from("code here\n"))],
    },
    t_gb: {
      label: "GB", ts: 17, undone: false,
      ops: [restoreOp(gbPath, gbOldBuf, gbNewBuf)],
    },
    t_big: {
      label: "大文件", ts: 18, undone: false,
      ops: [restoreOp(bigPath, Buffer.from(bigOldText, "utf8"), Buffer.from(bigNewText, "utf8"))],
    },
  },
}, null, 2), "utf8");
writeFileSync(resolve(box, "moved.txt"), "mv\n", "utf8");

const config: Dict = {
  chat_api_key: "test-key",
  chat_url: "http://127.0.0.1:1",
  chat_model: "test-model",
  chat_kind: "openai",
  chat_context_limit: 128000,
  chat_reserve_output: 1024,
  chat_max_tokens: 0,
  chat_output_window_ratio: 0.25,
  chat_think_enabled: false,
  search_enabled: false,
  chat_fallback: [],
  chat_presets: {},
  usage_daily_tokens: 0,
  history_process_keep_turns: 0,
  history_process_digest: 0,
  agent_acceptance_review: false,
  agent_plan_review: false,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(resolve(dataDir, "sessions", "index.json"), JSON.stringify({
  current: SID, order: [SID, OTHER_SID], deleted: [], saved_at: 1,
}, null, 2), "utf8");
function sessionRow(id: string, title: string): string {
  return JSON.stringify({
    saved_at: 1,
    session: {
      id, title, updated_at: 1, messages: [], use_memory: false, use_profile: false,
      scene: "general", sandbox: box, agent_enabled: true, approval_mode: "full",
    },
  }, null, 2);
}
writeFileSync(resolve(dataDir, "session_store", `${SID}.json`), sessionRow(SID, "变更会话"), "utf8");
writeFileSync(resolve(dataDir, "session_store", `${OTHER_SID}.json`), sessionRow(OTHER_SID, "其他会话"), "utf8");

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v !== undefined) env[k] = v;
}
env["GM_PORT"] = "0";
env["GM_TOKEN"] = TOKEN;
env["GM_DATA_DIR"] = dataDir;
delete env["GM_CHANGE_STORE_V2"];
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
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

interface GetResult {
  status: number;
  body: Dict;
  headers: Headers;
}
async function getJson(base: string, path: string, extraHeaders: Record<string, string> = {}): Promise<GetResult> {
  const res = await fetch(`${base}${path}`, {
    headers: { "X-Auth-Token": TOKEN, ...extraHeaders },
    signal: AbortSignal.timeout(60_000),
  });
  if (res.status === 304) return { status: 304, body: {}, headers: res.headers };
  const text = await res.text();
  let body: Dict = {};
  try {
    body = JSON.parse(text) as Dict;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, headers: res.headers };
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
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) sp.set(k, String(v));
  }
  return sp.toString();
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---------- 1. 列表接口 + 旧数据导入 + 分页/过滤 ----------
  const list1 = await getJson(base, `/api/changes?${qs({ session_id: SID, limit: 100 })}`);
  check("列表 200 且 ok", list1.status === 200 && list1.body["ok"] === true, JSON.stringify(list1.body));
  check("列表导入 9 条旧变更", list1.body["total"] === 9, String(list1.body["total"]));
  const allChanges = (list1.body["changes"] ?? []) as Dict[];
  check("列表不泄露内部 meta/token", !JSON.stringify(list1.body).includes("_abs_path")
    && !JSON.stringify(list1.body).includes("undo_token"));
  const byLabel = new Map<string, { change: Dict; file: Dict }>();
  for (const c of allChanges) {
    const files = (c["files"] ?? []) as Dict[];
    if (files.length) byLabel.set(String(c["label"]), { change: c, file: files[0] });
  }
  const aPair = byLabel.get("改 a");
  check("改 a 文件带 language=typescript", aPair?.file["language"] === "typescript"
    && aPair?.file["rel_path"] === "a.ts" && aPair?.file["op"] === "modify", JSON.stringify(aPair?.file));
  check("文件不泄露 _abs_path", aPair?.file["meta"] !== undefined
    && (aPair?.file["meta"] as Dict)["_abs_path"] === undefined, JSON.stringify(aPair?.file["meta"]));

  const page1 = await getJson(base, `/api/changes?${qs({ session_id: SID, limit: 2 })}`);
  const p1 = (page1.body["changes"] ?? []) as Dict[];
  check("分页第一页 2 条且有 cursor", p1.length === 2 && Boolean(page1.body["next_cursor"]), JSON.stringify(page1.body));
  const page2 = await getJson(base, `/api/changes?${qs({
    session_id: SID, limit: 50, cursor: String(page1.body["next_cursor"]),
  })}`);
  const p2 = (page2.body["changes"] ?? []) as Dict[];
  check("分页第二页不重复", p2.length === 7
    && p1.every((x) => !p2.some((y) => y["id"] === x["id"])), String(p2.length));
  const filtered = await getJson(base, `/api/changes?${qs({ session_id: SID, status: "pending", limit: 100 })}`);
  check("状态过滤 pending=9", filtered.body["total"] === 9, String(filtered.body["total"]));
  const rejected = await getJson(base, `/api/changes?${qs({ session_id: SID, status: "rejected" })}`);
  check("状态过滤 rejected=0", rejected.body["total"] === 0, String(rejected.body["total"]));
  const badStatus = await getJson(base, `/api/changes?${qs({ session_id: SID, status: "bogus" })}`);
  check("非法 status 400", badStatus.status === 400, String(badStatus.status));

  // ---------- 2. 权限与参数校验 ----------
  check("缺 session_id 400", (await getJson(base, "/api/changes")).status === 400);
  check("非法 session_id 400", (await getJson(base, `/api/changes?${qs({ session_id: "a/b" })}`)).status === 400);
  check("未知 session 404", (await getJson(base, `/api/changes?${qs({ session_id: "s_no_such_session" })}`)).status === 404);
  const diffOf = (pair: { change: Dict; file: Dict } | undefined, extra: Record<string, string | number | undefined> = {}): string => {
    return `/api/changes/diff?${qs({
      session_id: SID, change_id: String(pair?.change["id"] ?? ""), file_id: String(pair?.file["id"] ?? ""), ...extra,
    })}`;
  };
  check("diff 缺参数 400", (await getJson(base, `/api/changes/diff?${qs({ session_id: SID })}`)).status === 400);
  const cross = await getJson(base, `/api/changes/diff?${qs({
    session_id: OTHER_SID, change_id: String(aPair?.change["id"] ?? ""), file_id: String(aPair?.file["id"] ?? ""),
  })}`);
  check("跨会话访问 diff 404", cross.status === 404, JSON.stringify(cross.body));
  const missingChange = await getJson(base, `/api/changes/diff?${qs({
    session_id: SID, change_id: "chg_nope", file_id: "cf_nope",
  })}`);
  check("未知 change 404", missingChange.status === 404);

  // ---------- 3. a.ts：DiffDocument / ETag / 选项 / 影子对比 ----------
  const ad = await getJson(base, diffOf(aPair));
  const aDoc = ad.body;
  check("a.ts diff 200 与文档字段", ad.status === 200 && aDoc["ok"] === true
    && aDoc["render_mode"] === "monaco-diff" && aDoc["language"] === "typescript"
    && aDoc["binary"] === false && aDoc["encoding"] === "utf-8"
    && aDoc["old_text"] === "line1\nline2\n" && aDoc["new_text"] === "line1\nLINE2\n",
  JSON.stringify(aDoc).slice(0, 400));
  const aStats = aDoc["stats"] as Dict;
  check("a.ts 统计", aStats["adds"] === 1 && aStats["dels"] === 1
    && aStats["old_total"] === 3 && aStats["new_total"] === 3, JSON.stringify(aStats));
  const aHunks = (aDoc["hunks"] ?? []) as Dict[];
  check("a.ts hunk 与词级", aHunks.length === 1 && Array.isArray(aHunks[0]["word_diff"])
    && (aHunks[0]["word_diff"] as unknown[]).length === 1, JSON.stringify(aHunks[0]));
  check("a.ts 元信息", aDoc["op"] === "modify" && aDoc["change_status"] === "pending"
    && aDoc["version"] === 1 && String(aDoc["etag"]).length > 0
    && String(aDoc["old_sha"]).length === 40 && String(aDoc["new_sha"]).length === 40,
  JSON.stringify({ op: aDoc["op"], status: aDoc["change_status"], version: aDoc["version"] }));
  const aEtag = String(aDoc["etag"]);
  check("ETag 响应头一致", ad.headers.get("etag") === aEtag, String(ad.headers.get("etag")));
  const notMod = await getJson(base, diffOf(aPair), { "If-None-Match": aEtag });
  check("If-None-Match 命中 304", notMod.status === 304, String(notMod.status));
  const notMatch = await getJson(base, diffOf(aPair), { "If-None-Match": '"deadbeef"' });
  check("If-None-Match 不命中 200", notMatch.status === 200, String(notMatch.status));

  const noWord = await getJson(base, diffOf(aPair, { word: 0 }));
  const noWordHunks = (noWord.body["hunks"] ?? []) as Dict[];
  check("word=0 关闭词级且 etag 变化", noWord.status === 200
    && noWordHunks.length === 1 && noWordHunks[0]["word_diff"] === undefined
    && noWord.body["etag"] !== aEtag, JSON.stringify(noWord.body["etag"]));
  const ctx0 = await getJson(base, diffOf(aPair, { context: 0 }));
  const ctx0Hunks = (ctx0.body["hunks"] ?? []) as Dict[];
  check("context=0 只含改动行", ctx0.status === 200 && ctx0Hunks.length === 1
    && JSON.stringify(ctx0Hunks[0]["old"]) === JSON.stringify(["line2"])
    && JSON.stringify(ctx0Hunks[0]["new"]) === JSON.stringify(["LINE2"]), JSON.stringify(ctx0Hunks[0]));
  const expanded = await getJson(base, diffOf(aPair, { context: 0, expand: 1 }));
  const expHunks = (expanded.body["hunks"] ?? []) as Dict[];
  check("expand=1 扩大上下文", expanded.status === 200
    && (expHunks[0]["old"] as unknown[]).length > (ctx0Hunks[0]["old"] as unknown[]).length,
  JSON.stringify(expHunks[0]?.["old"]));

  // 影子对比：旧 /api/sandbox/diff 与新 DiffDocument 对同一改动一致
  const oldA = await post(base, "/api/sandbox/diff", { path: "a.ts", undo: "t_modify" });
  check("旧 API adapter 仍返回旧字段", oldA.status === 200 && oldA.body["ok"] === true
    && oldA.body["old"] === "line1\nline2\n" && oldA.body["new"] === "line1\nLINE2\n"
    && oldA.body["adds"] === 1 && oldA.body["dels"] === 1
    && oldA.body["new_sha"] === aDoc["new_sha"], JSON.stringify(oldA.body).slice(0, 300));
  const stripWord = (hs: Dict[]): Dict[] => hs.map((h) => {
    const copy: Dict = { ...h };
    delete copy["word_diff"];
    return copy;
  });
  check("影子对比 hunks 一致", JSON.stringify(stripWord(aHunks)) === JSON.stringify(oldA.body["hunks"]),
    JSON.stringify({ newH: stripWord(aHunks), oldH: oldA.body["hunks"] }).slice(0, 500));
  const oldStat = await post(base, "/api/sandbox/diff", { path: "ws.txt", undo: "t_ws", stat: true });
  check("旧 API stat 模式兼容", oldStat.status === 200 && oldStat.body["ok"] === true
    && oldStat.body["adds"] === 1 && oldStat.body["dels"] === 1 && oldStat.body["old"] === undefined,
  JSON.stringify(oldStat.body));

  // ---------- 4. add / delete / rename ----------
  const addPair = byLabel.get("加 b");
  const addD = await getJson(base, diffOf(addPair));
  const addStats = addD.body["stats"] as Dict;
  check("新增文件 diff", addD.status === 200 && addD.body["op"] === "add"
    && addD.body["old_text"] === "" && addD.body["new_text"] === "b\n"
    && Number(addStats["adds"]) >= 1 && addStats["dels"] === 0
    && String(addD.body["old_sha"]).length === 40, JSON.stringify(addD.body).slice(0, 300));
  const delPair = byLabel.get("删 gone");
  const delD = await getJson(base, diffOf(delPair));
  const delStats = delD.body["stats"] as Dict;
  check("删除文件 diff", delD.status === 200 && delD.body["op"] === "delete"
    && delD.body["old_text"] === "bye\n" && delD.body["new_text"] === ""
    && Number(delStats["dels"]) >= 1 && delStats["adds"] === 0, JSON.stringify(delD.body).slice(0, 300));
  const mvPair = byLabel.get("重命名");
  const mvD = await getJson(base, diffOf(mvPair));
  const mvWarns = (mvD.body["warnings"] ?? []) as string[];
  check("重命名元信息与警告", mvD.status === 200 && mvD.body["op"] === "rename"
    && mvD.body["old_path"] === "old.txt" && mvWarns.some((w) => w.includes("重命名")),
  JSON.stringify({ op: mvD.body["op"], old_path: mvD.body["old_path"], warns: mvWarns }));

  // ---------- 5. 二进制 / EOL / 空白 / GB18030 / 大文件 ----------
  const binPair = byLabel.get("二进制");
  const binD = await getJson(base, diffOf(binPair));
  const binWarns = (binD.body["warnings"] ?? []) as string[];
  check("二进制走 DiffDocument binary", binD.status === 200 && binD.body["binary"] === true
    && binD.body["render_mode"] === "binary" && binWarns.some((w) => w.includes("二进制"))
    && String(binD.body["old_sha"]).length === 40 && String(binD.body["new_sha"]).length === 40,
  JSON.stringify(binD.body).slice(0, 300));
  const oldBin = await post(base, "/api/sandbox/diff", { path: "bin.dat", undo: "t_binary" });
  check("旧 API 二进制仍 415", oldBin.status === 415 && oldBin.body["binary"] === true,
    JSON.stringify({ status: oldBin.status, body: oldBin.body }));

  const eolPair = byLabel.get("EOL");
  const eolD = await getJson(base, diffOf(eolPair));
  const eolWarns = (eolD.body["warnings"] ?? []) as string[];
  const eolStats = eolD.body["stats"] as Dict;
  check("仅 EOL 变化提示且统计为 0", eolD.status === 200 && eolD.body["eol_changed"] === true
    && eolStats["adds"] === 0 && eolStats["dels"] === 0
    && eolWarns.some((w) => w.includes("仅行尾")), JSON.stringify(eolD.body).slice(0, 300));
  const eolIgn = await getJson(base, diffOf(eolPair, { ignore_eol: 1 }));
  const eolIgnWarns = (eolIgn.body["warnings"] ?? []) as string[];
  check("ignore_eol 明确忽略", eolIgn.status === 200 && eolIgn.body["eol_changed"] === true
    && eolIgnWarns.some((w) => w.includes("已忽略")), JSON.stringify(eolIgnWarns));

  const wsPair = byLabel.get("空白");
  const wsD = await getJson(base, diffOf(wsPair));
  const wsStats = wsD.body["stats"] as Dict;
  check("空白差异默认可见", wsD.status === 200 && wsStats["adds"] === 1 && wsStats["dels"] === 1,
    JSON.stringify(wsStats));
  const wsIgn = await getJson(base, diffOf(wsPair, { ignore_whitespace: 1 }));
  const wsIgnStats = wsIgn.body["stats"] as Dict;
  check("ignore_whitespace 忽略空白差异", wsIgn.status === 200
    && (wsIgn.body["hunks"] as unknown[]).length === 0
    && wsIgnStats["adds"] === 0 && wsIgnStats["dels"] === 0, JSON.stringify(wsIgn.body).slice(0, 300));

  const gbPair = byLabel.get("GB");
  const gbD = await getJson(base, diffOf(gbPair));
  const gbStats = gbD.body["stats"] as Dict;
  check("GB18030 编码与内容正确", gbD.status === 200 && gbD.body["encoding"] === "gb18030"
    && gbD.body["old_text"] === "中文\n" && gbD.body["new_text"] === "中文\n改动\n"
    && gbStats["adds"] === 1 && gbStats["dels"] === 0, JSON.stringify(gbD.body).slice(0, 300));

  const bigPair = byLabel.get("大文件");
  const bigD = await getJson(base, diffOf(bigPair));
  const bigWarns = (bigD.body["warnings"] ?? []) as string[];
  const bigStats = bigD.body["stats"] as Dict;
  check("大文件降级 hunks 且不返回原文", bigD.status === 200
    && bigD.body["render_mode"] === "hunks" && bigD.body["old_text"] === undefined
    && (bigD.body["hunks"] as unknown[]).length > 0
    && bigStats["adds"] === 1 && bigStats["dels"] === 1
    && bigWarns.some((w) => w.includes("变更块")), JSON.stringify(bigD.body).slice(0, 400));

  // ---------- 6. 快照缺失 fail-closed（409） ----------
  const gbOldHash = createHash("sha256").update(gbOldBuf).digest("hex");
  const gbBlobFile = resolve(dataDir, "changes", "blobs", gbOldHash.slice(0, 2), gbOldHash);
  check("快照 blob 已内容寻址落盘", existsSync(gbBlobFile), gbBlobFile);
  unlinkSync(gbBlobFile);
  const gbGone = await getJson(base, diffOf(gbPair));
  check("缺失快照返回 409 SNAPSHOT_MISSING", gbGone.status === 409
    && gbGone.body["code"] === "SNAPSHOT_MISSING", JSON.stringify({ status: gbGone.status, body: gbGone.body }));

  // ---------- 7. 旧 undo API 与新 ChangeStore 状态联动 ----------
  const undoRes = await post(base, "/api/agent/undo", { token: "t_modify" });
  check("旧 undo 仍可撤销", undoRes.status === 200 && undoRes.body["ok"] === true,
    JSON.stringify(undoRes.body));
  const listAfterUndo = await getJson(base, `/api/changes?${qs({ session_id: SID, limit: 100 })}`);
  const aAfter = ((listAfterUndo.body["changes"] ?? []) as Dict[])
    .find((c) => c["label"] === "改 a");
  check("undo 后 ChangeSet 标 rejected 且 version+1", aAfter?.["status"] === "rejected"
    && aAfter?.["version"] === 2, JSON.stringify({ s: aAfter?.["status"], v: aAfter?.["version"] }));
  const aAfterPair = byLabel.get("改 a")!;
  const diffAfterUndo = await getJson(base, diffOf(aAfterPair));
  check("diff 返回最新状态/版本", diffAfterUndo.status === 200
    && diffAfterUndo.body["change_status"] === "rejected"
    && diffAfterUndo.body["version"] === 2, JSON.stringify({
    s: diffAfterUndo.body["change_status"], v: diffAfterUndo.body["version"],
  }));
  const redoRes = await post(base, "/api/agent/redo", { token: "t_modify" });
  check("旧 redo 仍可重做", redoRes.status === 200 && redoRes.body["ok"] === true,
    JSON.stringify(redoRes.body));
  const listAfterRedo = await getJson(base, `/api/changes?${qs({ session_id: SID, limit: 100 })}`);
  const aRedo = ((listAfterRedo.body["changes"] ?? []) as Dict[])
    .find((c) => c["label"] === "改 a");
  check("redo 后 ChangeSet 回 pending 且 version+1", aRedo?.["status"] === "pending"
    && aRedo?.["version"] === 3, JSON.stringify({ s: aRedo?.["status"], v: aRedo?.["version"] }));

  // ---------- 8. 统一文本 diff / 笔记版本 diff（Phase 4） ----------
  const textDiffRes = await post(base, "/api/diff/text", {
    old_text: "const a = 1;\n", new_text: "const a = 2;\n", path: "demo.js",
  });
  const td = textDiffRes.body["document"] as Dict;
  const tdHunks = (td?.["hunks"] ?? []) as Dict[];
  const tdWords = (tdHunks[0]?.["word_diff"] ?? []) as Dict[];
  check("文本 diff 统一输出 DiffDocument 与词级片段", textDiffRes.status === 200
    && td?.["render_mode"] === "monaco-diff" && (td["stats"] as Dict)["adds"] === 1
    && (td["stats"] as Dict)["dels"] === 1 && tdWords.length >= 1,
  JSON.stringify({ status: textDiffRes.status, doc: td }).slice(0, 300));
  const textDiffBig = await post(base, "/api/diff/text", {
    old_text: "x".repeat(600 * 1024), new_text: "y",
  });
  check("文本 diff 超限 413", textDiffBig.status === 413, String(textDiffBig.status));

  await post(base, "/api/notes/new", { path: "diff-note.md" });
  await post(base, "/api/notes/save", { path: "diff-note.md", content: "第一行\n第二行\n" });
  const createdVer = await post(base, "/api/notes/version/create", { path: "diff-note.md" });
  const verId = String(((createdVer.body["version"] ?? {}) as Dict)["id"] ?? "");
  await post(base, "/api/notes/save", { path: "diff-note.md", content: "第一行\n改动行\n" });
  const ndRes = await post(base, "/api/notes/version/diff", {
    path: "diff-note.md", id: verId, current: "第一行\n改动行\n",
  });
  const nd = ndRes.body["document"] as Dict;
  check("笔记版本 diff 返回 DiffDocument", ndRes.status === 200 && !!nd
    && nd["render_mode"] === "monaco-diff" && String(nd["old_text"]).includes("第二行")
    && String(nd["new_text"]).includes("改动行")
    && (nd["stats"] as Dict)["adds"] === 1 && (nd["stats"] as Dict)["dels"] === 1,
  JSON.stringify({ status: ndRes.status, body: ndRes.body }).slice(0, 300));
  const ndMissing = await post(base, "/api/notes/version/diff", {
    path: "diff-note.md", id: "0", current: "",
  });
  check("笔记版本 diff 缺版本 404", ndMissing.status === 404, String(ndMissing.status));

  // ---------- 9. live 审阅时的「改动已消失」（先写后删 / 已还原） ----------
  const goneSave = await post(base, "/api/sandbox/save", {
    path: "_gone_tmp.py", content: "print('tmp')\n",
  });
  const goneTok = String(goneSave.body["token"] ?? "");
  check("临时文件保存返回 token", goneSave.status === 200 && Boolean(goneTok), JSON.stringify(goneSave.body));
  unlinkSync(resolve(box, "_gone_tmp.py"));
  const goneDiff = await getJson(base, `/api/changes/diff?${qs({
    session_id: SID, undo: goneTok, path: "_gone_tmp.py", live: 1, dispositions: 1,
  })}`);
  const goneWarns = (goneDiff.body["warnings"] ?? []) as string[];
  const goneStats = (goneDiff.body["stats"] ?? {}) as Dict;
  check("先写后删：live diff 标记 no_effect/file_missing 并给提示", goneDiff.status === 200
    && goneDiff.body["no_effect"] === true && goneDiff.body["no_effect_reason"] === "file_missing"
    && goneWarns.some((w) => w.includes("当前不存在")) && (goneDiff.body["hunks"] as unknown[]).length === 0
    && Number(goneStats["adds"]) === 0 && Number(goneStats["dels"]) === 0,
  JSON.stringify({ status: goneDiff.status, body: goneDiff.body }).slice(0, 400));

  const revSave1 = await post(base, "/api/sandbox/save", { path: "noop_revert.txt", content: "v1\n" });
  const revSave2 = await post(base, "/api/sandbox/save", { path: "noop_revert.txt", content: "v2\n" });
  const revTok = String(revSave2.body["token"] ?? "");
  writeFileSync(resolve(box, "noop_revert.txt"), "v1\n", "utf8");
  const revDiff = await getJson(base, `/api/changes/diff?${qs({
    session_id: SID, undo: revTok, path: "noop_revert.txt", live: 1, dispositions: 1,
  })}`);
  const revWarns = (revDiff.body["warnings"] ?? []) as string[];
  check("手工还原：live diff 标记 no_effect/reverted 并给提示",
    revSave1.status === 200 && revSave2.status === 200 && revDiff.status === 200
    && revDiff.body["no_effect"] === true && revDiff.body["no_effect_reason"] === "reverted"
    && revWarns.some((w) => w.includes("与改动前一致")),
  JSON.stringify({ status: revDiff.status, body: revDiff.body }).slice(0, 400));

  if (failures.length) {
    console.log("FAIL changes-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   changes-api");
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
