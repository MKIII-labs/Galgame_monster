/**
 * 写文件链路的功能验证（TS 单侧，不需要 Python）：
 * 聊天里 read_file → edit_file → write_file → finish，检查事件、落盘与撤销。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/write-flow.ts
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "write-flow-token";
const SID = "s_write_flow";
const OTHER_SID = "s_write_flow_other";
const BIN_TOKEN = "a_b1b2c3d4e5";
const SECRET_TOKEN = "a_c1c2c3c4c5";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-write-flow-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });
writeFileSync(resolve(box, "a.txt"), "line1\nline2\n", "utf8");
writeFileSync(resolve(box, "bin.dat"), Buffer.from([0, 1, 2, 3, 0xff]));
writeFileSync(resolve(box, ".env"), "SECRET=1\n", "utf8");

// ---------- 桩模型：read → edit → write → finish → 终答 ----------

function toolCall(name: string, args: Record<string, unknown>, content = ""): string[] {
  const out: string[] = [];
  if (content) out.push(`data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\n`);
  const argsStr = JSON.stringify(JSON.stringify(args));
  out.push(`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_${name}","type":"function","function":{"name":"${name}","arguments":${argsStr}}}]}}]}\n\n`);
  out.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":30,"completion_tokens":4,"total_tokens":34}}\n\n');
  out.push("data: [DONE]\n\n");
  return out;
}

const FINAL = [
  'data: {"choices":[{"delta":{"content":"完成。"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":2,"total_tokens":52}}\n\n',
  "data: [DONE]\n\n",
];

let calls = 0;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    const n = calls++;
    let writes: string[];
    if (n === 0) {
      writes = toolCall("update_plan", {
        goal: "改文件",
        steps: [
          { id: "S1", text: "读 a.txt", status: "done", verify: "看到内容" },
          { id: "S2", text: "改成 LINE2", status: "doing", verify: "查看 a.txt" },
          { id: "S3", text: "新建 b.txt", status: "pending", verify: "查看 b.txt" },
        ],
      });
    } else if (n === 1) writes = toolCall("read_file", { path: "a.txt" });
    else if (n === 2) writes = toolCall("edit_file", { path: "a.txt", old: "line2", new: "LINE2" });
    else if (n === 3) writes = toolCall("write_file", { path: "b.txt", content: "b\n" });
    else if (n === 4) writes = toolCall("write_file", { path: "bad.py", content: "def f(:\n" });
    else if (n === 5) writes = toolCall("finish", { summary: "写入完成" }, "写好了");
    else writes = FINAL;
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        const enc = new TextEncoder();
        for (const w of writes) {
          ctl.enqueue(enc.encode(w));
          await Bun.sleep(1);
        }
        ctl.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  },
});

const config: Record<string, unknown> = {
  chat_api_key: "test-key",
  chat_url: `http://127.0.0.1:${stub.port}`,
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
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID, OTHER_SID], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);
function sessionRow(id: string, title: string): string {
  return JSON.stringify({
    saved_at: 1,
    session: {
      id,
      title,
      updated_at: 1,
      messages: [],
      use_memory: false,
      use_profile: false,
      scene: "general",
      sandbox: box,
      agent_enabled: true,
      approval_mode: "full",
    },
  }, null, 2);
}
writeFileSync(resolve(dataDir, "session_store", `${SID}.json`), sessionRow(SID, "新对话"), "utf8");
writeFileSync(resolve(dataDir, "session_store", `${OTHER_SID}.json`), sessionRow(OTHER_SID, "其他会话"), "utf8");
// 为 OTHER_SID 预置二进制 / 密钥文件的 diff 快照（隔离主会话的 undo 步骤计数）
const otherKey = createHash("sha1").update(OTHER_SID, "utf8").digest("hex").slice(0, 16);
mkdirSync(resolve(dataDir, "undo"), { recursive: true });
writeFileSync(resolve(dataDir, "undo", `${otherKey}.json`), JSON.stringify({
  version: 1,
  tokens: {
    [BIN_TOKEN]: {
      label: "二进制写", ts: 1, undone: false,
      ops: [{
        kind: "restore", path: resolve(box, "bin.dat"), existed: true,
        data: Buffer.from([0, 1, 2, 3, 0xfe]).toString("base64"), _b64: true,
      }],
    },
    [SECRET_TOKEN]: {
      label: "密钥写", ts: 2, undone: false,
      ops: [{
        kind: "restore", path: resolve(box, ".env"), existed: true,
        data: Buffer.from("SECRET=0\n").toString("base64"), _b64: true,
      }],
    },
  },
}, null, 2), "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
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

type Dict = Record<string, unknown>;

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, ...body }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, content: "读一下再改再写" }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  const events = text.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Record<string, unknown>);

  const doneTools = events.filter((e) => e["type"] === "tool_done") as Array<Record<string, unknown>>;
  const byName = new Map(doneTools.map((t) => [String(t["name"]), t]));
  const writeDones = doneTools.filter((t) => t["name"] === "write_file");
  check("read_file 成功", byName.get("read_file")?.["ok"] === true);
  check("edit_file 成功且是写操作", byName.get("edit_file")?.["ok"] === true
    && byName.get("edit_file")?.["write"] === true);
  check("write_file 成功且返回 undo", writeDones[0]?.["ok"] === true
    && Boolean(writeDones[0]?.["undo"]));
  check("语法错误回灌【自检】", writeDones.some((t) => String(t["result"]).includes("【自检】")),
    JSON.stringify(writeDones.map((t) => t["result"])));

  check("a.txt 已改", readFileSync(resolve(box, "a.txt"), "utf8") === "line1\nLINE2\n",
    JSON.stringify(readFileSync(resolve(box, "a.txt"), "utf8")));
  check("b.txt 已写", existsSync(resolve(box, "b.txt"))
    && readFileSync(resolve(box, "b.txt"), "utf8") === "b\n");

  const done = events.find((e) => e["type"] === "done") as Record<string, unknown> | undefined;
  check("done 工具数", Array.isArray(done?.["tools"]) && (done!["tools"] as unknown[]).length === 5,
    JSON.stringify(done?.["tools"]));
  const patch = done?.["session_patch"] as Record<string, unknown> | undefined;
  check("落库消息数", patch?.["msg_total"] === 2, JSON.stringify(patch));

  const editToken = byName.get("edit_file")?.["undo"] as string;

  // ---- Phase 0 安全：跨会话 token / 缺失 session_id / 二进制与密钥 diff ----
  const writeTokenForSec = (writeDones.find((t) => String(t["result"]).includes("b.txt"))?.["undo"] as string)
    || (writeDones[0]?.["undo"] as string);
  const undoNoSid = await fetch(`${base}/api/agent/undo`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ token: writeTokenForSec }),
  });
  check("undo 缺 session_id 返回 400", undoNoSid.status === 400, String(undoNoSid.status));
  const undoCross = await post(base, "/api/agent/undo", { session_id: OTHER_SID, token: writeTokenForSec });
  check("跨会话撤回被拒绝", undoCross["ok"] === false && existsSync(resolve(box, "b.txt")),
    JSON.stringify(undoCross));
  const redoCross = await post(base, "/api/agent/redo", { session_id: OTHER_SID, token: writeTokenForSec });
  check("跨会话重做被拒绝", redoCross["ok"] === false, JSON.stringify(redoCross));
  const accCross = await post(base, "/api/agent/accept", { session_id: OTHER_SID, token: writeTokenForSec });
  check("跨会话接纳被拒绝且 token 仍有效", accCross["ok"] === false
    && existsSync(resolve(box, "b.txt")), JSON.stringify(accCross));

  const binDiff = await post(base, "/api/sandbox/diff", {
    session_id: OTHER_SID, path: "bin.dat", undo: BIN_TOKEN,
  });
  check("二进制文件 diff 明确拒绝", binDiff["__status"] === 415
    && binDiff["binary"] === true && String(binDiff["error"]).includes("二进制"), JSON.stringify(binDiff));
  const secDiff = await post(base, "/api/sandbox/diff", {
    session_id: OTHER_SID, path: ".env", undo: SECRET_TOKEN,
  });
  check("密钥文件 diff 拒绝展示", secDiff["__status"] === 403
    && String(secDiff["error"]).includes("密钥"), JSON.stringify(secDiff));
  const binReve = await post(base, "/api/sandbox/revert_hunks", {
    session_id: OTHER_SID, path: "bin.dat", undo: BIN_TOKEN, hunks: [0], sha: "x",
  });
  check("二进制文件 hunk 撤销拒绝", binReve["__status"] === 415, JSON.stringify(binReve));
  const secReve = await post(base, "/api/sandbox/revert_hunks", {
    session_id: OTHER_SID, path: ".env", undo: SECRET_TOKEN, hunks: [0], sha: "x",
  });
  check("密钥文件 hunk 撤销拒绝", secReve["__status"] === 403, JSON.stringify(secReve));

  // ---- diff：edit_file 前后的内容 ----
  const df = await post(base, "/api/sandbox/diff", { path: "a.txt", undo: editToken });
  const hunks = (df["hunks"] ?? []) as Dict[];
  check("diff 返回新旧内容", df["ok"] === true && df["old"] === "line1\nline2\n"
    && df["new"] === "line1\nLINE2\n", JSON.stringify(df));
  check("diff 统计与 sha", df["adds"] === 1 && df["dels"] === 1
    && String(df["new_sha"]).length === 40, JSON.stringify({ adds: df["adds"], dels: df["dels"] }));
  check("diff 有 hunk", hunks.length > 0 && Array.isArray(hunks[0]["new"]), JSON.stringify(hunks));
  const dfStat = await post(base, "/api/sandbox/diff", {
    path: "a.txt", undo: editToken, stat: true,
  });
  check("diff stat 只回数字", dfStat["ok"] === true && dfStat["adds"] === 1
    && dfStat["old"] === undefined, JSON.stringify(dfStat));
  const dfMiss = await post(base, "/api/sandbox/diff", { path: "a.txt", undo: "a_deadbeef00" });
  check("diff 未知 token 404", dfMiss["__status"] === 404, JSON.stringify(dfMiss));

  // ---- steps / undo preview（回滚前，a.txt 仍是改后内容） ----
  const steps = await post(base, "/api/agent/steps", {});
  const stepRows = (steps["steps"] ?? []) as Dict[];
  check("steps 返回 3 条写操作", steps["ok"] === true && stepRows.length === 3
    && stepRows.every((s) => s["undone"] === false), JSON.stringify(steps));
  check("steps 带文件与 token", stepRows[0]?.["token"] === editToken
    && (stepRows[0]?.["files"] as unknown[])?.[0] === resolve(box, "a.txt"),
    JSON.stringify(stepRows[0]));
  const pv = await post(base, "/api/agent/undo/preview", { tokens: [editToken] });
  const pvFiles = (pv["files"] ?? []) as Dict[];
  check("preview 单 token 预览", pv["ok"] === true && pv["total"] === 1
    && pvFiles.length === 1 && pvFiles[0]["path"] === "a.txt"
    && pvFiles[0]["action"] === "modify" && pvFiles[0]["adds"] === 1
    && pvFiles[0]["dels"] === 1 && pvFiles[0]["skipped"] === false
    && pv["conflicts"] === 0, JSON.stringify(pv));
  const pvTurn = await post(base, "/api/agent/undo/preview", { scope: "turn" });
  check("preview 整轮预览", pvTurn["ok"] === true && pvTurn["total"] === 3
    && ((pvTurn["files"] ?? []) as Dict[]).length === 3, JSON.stringify(pvTurn));
  const pvNoSid = await post(base, "/api/agent/undo/preview", { session_id: "", tokens: [] });
  check("preview 缺 session_id 400", pvNoSid["__status"] === 400, JSON.stringify(pvNoSid));
  const pvBadTok = await post(base, "/api/agent/undo/preview", { tokens: "x" });
  check("preview tokens 非数组 400", pvBadTok["__status"] === 400, JSON.stringify(pvBadTok));

  // ---- revert_hunks：按段撤销 ----
  const rvNoIdx = await post(base, "/api/sandbox/revert_hunks", {
    path: "a.txt", undo: editToken, hunks: [], sha: df["new_sha"],
  });
  check("revert_hunks 空选择 400", rvNoIdx["__status"] === 400, JSON.stringify(rvNoIdx));
  const rvBadSha = await post(base, "/api/sandbox/revert_hunks", {
    path: "a.txt", undo: editToken, hunks: [0], sha: "0".repeat(40),
  });
  check("revert_hunks sha 不符 409", rvBadSha["__status"] === 409, JSON.stringify(rvBadSha));
  const rv = await post(base, "/api/sandbox/revert_hunks", {
    path: "a.txt", undo: editToken, hunks: [0], sha: df["new_sha"],
  });
  check("revert_hunks 成功", rv["ok"] === true && rv["changed"] === 1
    && Boolean(rv["token"]), JSON.stringify(rv));
  check("revert_hunks 已还原", readFileSync(resolve(box, "a.txt"), "utf8") === "line1\nline2\n",
    JSON.stringify(readFileSync(resolve(box, "a.txt"), "utf8")));
  const pvSkip = await post(base, "/api/agent/undo/preview", { tokens: [editToken] });
  const pvSkipFiles = (pvSkip["files"] ?? []) as Dict[];
  check("preview 已还原会跳过", pvSkip["skipped"] === 1 && pvSkipFiles[0]?.["skipped"] === true
    && pvSkipFiles[0]?.["action"] === "modify", JSON.stringify(pvSkip));

  // 撤销 write_file → b.txt 删除
  const bWrite = writeDones.find((t) => String(t["result"]).includes("b.txt"));
  const writeToken = bWrite?.["undo"] as string;
  const undo1 = await fetch(`${base}/api/agent/undo`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, token: writeToken }),
  });
  const undo1Json = (await undo1.json()) as { ok?: boolean };
  check("撤销 write_file", undo1Json.ok === true);
  check("b.txt 已删除", !existsSync(resolve(box, "b.txt")));

  // 撤销 edit_file → a.txt 还原
  const undo2 = await fetch(`${base}/api/agent/undo`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, token: editToken }),
  });
  const undo2Json = (await undo2.json()) as { ok?: boolean };
  check("撤销 edit_file", undo2Json.ok === true);
  check("a.txt 已还原", readFileSync(resolve(box, "a.txt"), "utf8") === "line1\nline2\n");

  // ---- checkpoint：回到最早步骤 → 只撤销仍有效的 revert 步骤 ----
  const ckBad = await post(base, "/api/agent/checkpoint", { session_id: SID, token: "a_deadbeef00" });
  check("checkpoint 未知步骤 404", ckBad["__status"] === 404, JSON.stringify(ckBad));
  const ckNoArg = await post(base, "/api/agent/checkpoint", { session_id: SID });
  check("checkpoint 缺参数 400", ckNoArg["__status"] === 400, JSON.stringify(ckNoArg));
  const ck = await post(base, "/api/agent/checkpoint", { session_id: SID, token: editToken });
  check("checkpoint 撤销剩余步骤", ck["ok"] === true && ck["done"] === 2
    && ck["total"] === 2, JSON.stringify(ck));
  check("checkpoint 已回退 revert", readFileSync(resolve(box, "a.txt"), "utf8") === "line1\nLINE2\n",
    JSON.stringify(readFileSync(resolve(box, "a.txt"), "utf8")));
  check("checkpoint 撤销 bad.py", !existsSync(resolve(box, "bad.py")));

  // ---- redo / accept / turn_undo / interactions ----
  const steps2 = await post(base, "/api/agent/steps", {});
  const stepRows2 = (steps2["steps"] ?? []) as Dict[];
  check("steps 全部已撤销", stepRows2.length === 4
    && stepRows2.every((s) => s["undone"] === true), JSON.stringify(stepRows2));
  const it = await post(base, "/api/interactions", {});
  check("interactions 无待处理项", it["ok"] === true
    && Array.isArray(it["items"]) && (it["items"] as unknown[]).length === 0, JSON.stringify(it));
  const redo = await post(base, "/api/agent/redo", { token: writeToken });
  check("redo 恢复 b.txt", redo["ok"] === true && existsSync(resolve(box, "b.txt"))
    && readFileSync(resolve(box, "b.txt"), "utf8") === "b\n", JSON.stringify(redo));
  const acc = await post(base, "/api/agent/accept", { token: writeToken });
  check("accept 丢弃快照", acc["ok"] === true, JSON.stringify(acc));
  const undoAfter = await post(base, "/api/agent/undo", { token: writeToken });
  check("已接纳不能再撤销", undoAfter["ok"] === false, JSON.stringify(undoAfter));
  const tu = await post(base, "/api/agent/turn_undo", {});
  check("turn_undo 无可回滚步骤", tu["ok"] === false && tu["done"] === 0
    && tu["failed"] === 3 && String(tu["error"]).includes("没有可回滚"),
  JSON.stringify(tu));

  if (failures.length) {
    console.log("FAIL write-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   write-flow");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    stub.stop(true);
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
