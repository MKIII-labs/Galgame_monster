/**
 * 轨迹写入链路验证（TS 单侧）：一次真实聊天（桩模型）→ 事件账本 → 投影接口。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/trajectory-flow.ts
 */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "trajectory-flow-token";
const SID = "s_traj_flow";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-trajectory-flow-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });
writeFileSync(resolve(box, "a.txt"), "line1\nline2\n", "utf8");

function toolCall(name: string, args: Dict, content = "我先读一下。"): string[] {
  const argsStr = JSON.stringify(JSON.stringify(args));
  return [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\n`,
    `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_${name}","type":"function","function":{"name":"${name}","arguments":${argsStr}}}]}}]}\n\n`,
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":30,"completion_tokens":4,"total_tokens":34}}\n\n',
    "data: [DONE]\n\n",
  ];
}

const FINAL = [
  'data: {"choices":[{"delta":{"content":"读到了 line1。"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":5,"total_tokens":55}}\n\n',
  "data: [DONE]\n\n",
];

let calls = 0;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    const n = calls++;
    let writes: string[];
    if (n === 0) writes = toolCall("read_file", { path: "a.txt" });
    else if (n === 1) writes = toolCall("finish", { summary: "读完了" }, "读到了。");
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

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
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
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);
writeFileSync(
  resolve(dataDir, "session_store", `${SID}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID,
      title: "新对话",
      updated_at: 1,
      messages: [],
      use_memory: false,
      use_profile: false,
      scene: "general",
      sandbox: box,
      agent_enabled: true,
      approval_mode: "full",
    },
  }, null, 2),
  "utf8",
);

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

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, ...body }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function cellsOf(view: Dict): Dict[] {
  const out: Dict[] = [];
  for (const t of (view["turns"] as Dict[]) ?? []) {
    for (const g of (t["groups"] as Dict[]) ?? []) {
      for (const c of (g["cells"] as Dict[]) ?? []) out.push(c);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, content: "读一下文件" }),
    signal: AbortSignal.timeout(60_000),
  });
  const sse = await res.text();
  const events = sse.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Dict);
  check("聊天完成", events.some((e) => e["type"] === "done"), sse.slice(0, 200));

  // ---- 原始事件账本（SQLite） ----
  const db = new Database(resolve(dataDir, "assistant.db"), { readonly: true });
  let dbRows: Dict[] = [];
  try {
    dbRows = db.query(
      "SELECT seq,ts,type,data FROM trajectory_events WHERE sid=? "
      + "ORDER BY CAST(seq AS INTEGER) ASC, id ASC",
    ).all(SID) as Dict[];
  } finally {
    db.close();
  }
  const raw = dbRows.map((r) => ({
    seq: r["seq"], ts: r["ts"], type: r["type"],
    data: JSON.parse(String(r["data"] ?? "{}")) as Dict,
  }));
  const types = raw.map((e) => String(e["type"]));
  check("事件类型齐全", types.filter((t) => t === "turn/start").length === 1
    && types.includes("user/message") && types.includes("request/header")
    && types.includes("step/start") && types.includes("assistant/message")
    && types.includes("tool/call") && types.includes("tool/result")
    && types.includes("step/end") && types.includes("turn/end"),
    JSON.stringify(types));

  const turnEnd = raw.find((e) => e["type"] === "turn/end");
  check("结束原因 completed", (turnEnd?.["data"] as Dict)?.["reason"] === "completed",
    JSON.stringify(turnEnd));

  const userEv = raw.find((e) => e["type"] === "user/message");
  check("用户消息入账", (userEv?.["data"] as Dict)?.["content"] === "读一下文件"
    && ((userEv?.["data"] as Dict)?.["source"] as Dict)?.["kind"] === "human",
    JSON.stringify(userEv));

  const headerEv = raw.find((e) => e["type"] === "request/header");
  const hd = (headerEv?.["data"] as Dict)?.["header"] as Dict | undefined;
  check("请求头已记录", Boolean(hd?.["systemHash"])
    && String(hd?.["model"]) === "test-model"
    && ((headerEv?.["data"] as Dict)?.["reason"]) === "initial",
    JSON.stringify(headerEv).slice(0, 300));

  const toolEv = raw.find((e) => e["type"] === "tool/result");
  const td = (toolEv?.["data"] as Dict) ?? {};
  check("工具结果入账", td["name"] === "read_file" && td["ok"] === true
    && String(td["result"]).includes("line1") && Number(td["ms"]) >= 0,
    JSON.stringify(td).slice(0, 300));

  // ---- 会话锚点 ----
  const store = JSON.parse(readFileSync(
    resolve(dataDir, "session_store", `${SID}.json`), "utf8",
  )) as Dict;
  const msgs = ((store["session"] as Dict)?.["messages"] as Dict[]) ?? [];
  const userMsg = msgs.find((m) => m["role"] === "user");
  check("用户消息锚定轨迹轮次", userMsg?.["traj_turn"] === 1, JSON.stringify(userMsg));

  // ---- 投影接口 ----
  const viewRes = await post(base, "/api/trajectory", { limit: 8 });
  const view = (viewRes["view"] ?? {}) as Dict;
  const cells = cellsOf(view);
  const kinds = new Set(cells.map((c) => String(c["kind"])));
  check("投影来自事件", view["source"] === "events"
    && ((view["turns"] as unknown[]) ?? []).length === 1
    && kinds.has("system") && kinds.has("user") && kinds.has("message")
    && kinds.has("tool") && kinds.has("context"),
    JSON.stringify({ source: view["source"], kinds: [...kinds] }));

  const turnsRes = await post(base, "/api/trajectory/turns", {});
  const rows = (turnsRes["turns"] as Dict[]) ?? [];
  check("轮次导航标题", rows.length === 1 && rows[0]?.["title"] === "读一下文件"
    // read_file + finish：finish 也进轨迹（与 Python 的 _log_tool 一致）
    && (rows[0]?.["stats"] as Dict)?.["tools"] === 2, JSON.stringify(rows));

  const found = await post(base, "/api/trajectory/search", { q: "a.txt" });
  const hits = (found["hits"] as Dict[]) ?? [];
  check("搜索到工具参数", Number(found["total"]) >= 1
    && hits.some((h) => h["kind"] === "tool"), JSON.stringify(found).slice(0, 300));

  const toolCell = cells.find((c) => c["kind"] === "tool") ?? {};
  const detail = await post(base, "/api/trajectory/cell", {
    refs: toolCell["refs"], kind: "tool", tool_name: toolCell["toolName"],
    schema_ref: toolCell["schemaRef"],
  });
  const parts = (detail["parts"] ?? {}) as Dict;
  check("工具详情有完整输出", detail["ok"] === true
    && String(parts["output"]).includes("line1")
    && String(parts["input"]).includes("a.txt"), JSON.stringify(detail).slice(0, 300));

  const full = await post(base, "/api/trajectory/tool", { call_id: toolCell["callId"] });
  check("工具结果按 call_id 取回", full["ok"] === true
    && String(full["result"]).includes("line2"), JSON.stringify(full).slice(0, 200));

  const html = await post(base, "/api/trajectory/export", { format: "html" });
  check("HTML 导出包含对话", html["ok"] === true
    && String(html["html"]).includes("读一下文件"), String(html["html"]).slice(0, 120));

  if (failures.length) {
    console.log("FAIL trajectory-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   trajectory-flow");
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
    stub.stop();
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
