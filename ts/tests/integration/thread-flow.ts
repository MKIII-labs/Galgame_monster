/**
 * P0-1 线程账本端到端回归：真实 /api/chat + mock 上游。
 * 验证：用户消息 / tool_call / tool_result（callId 与 untrusted_data 边界）/ 最终助手消息 / turn_end
 * 都写入 data/sessions/<sid>/thread.jsonl，且工具结果在下一轮请求里带不可信数据边界。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "thread-flow-token";
const SID = "s_thread_flow";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-thread-flow-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });
writeFileSync(resolve(box, "a.txt"), "AAA\n", "utf8");

function sseContent(text: string): string[] {
  return [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n\n`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ];
}
function sseCall(id: string, name: string, args: Record<string, unknown>): string[] {
  return [
    `data: ${JSON.stringify({
      choices: [{ delta: { tool_calls: [{
        index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] } }],
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
}

let calls = 0;
const upstreamBodies: string[] = [];
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const n = calls++;
    try {
      upstreamBodies.push(await req.text());
    } catch {
      upstreamBodies.push("");
    }
    const writes = n === 0
      ? sseCall("call_read_1", "read_file", { path: "a.txt" })
      : sseContent("读完了。");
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
  agent_plan_enabled: false,
  agent_plan_review: false,
  agent_auto_plan: false,
  agent_acceptance_enabled: false,
  agent_os_sandbox: false,
  agent_tool_parallel: false,
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");
writeFileSync(resolve(dataDir, "sessions", "index.json"), JSON.stringify({
  current: SID, order: [SID], deleted: [], saved_at: 1,
}), "utf8");
writeFileSync(resolve(dataDir, "session_store", `${SID}.json`), JSON.stringify({
  saved_at: 1,
  session: {
    id: SID, title: "Thread", updated_at: 1, messages: [],
    use_memory: false, use_profile: false, scene: "general",
    // 本用例只验线程账本；Agent 模式下 mock 停住不调 finish 会被无限拉回，故用非 Agent 会话
    sandbox: box, agent_enabled: false, approval_mode: "full",
  },
}), "utf8");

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
    if (m) { reader.releaseLock(); return Number(m[1]); }
  }
  throw new Error("server 未就绪：\n" + buf);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  void (async () => {
    const r = proc.stdout.getReader();
    for (;;) {
      const c = await r.read();
      if (c.done) return;
    }
  })();

  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, content: "读一下 a.txt" }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  const events = text.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Record<string, unknown>);
  check("chat 正常结束", events.some((e) => e["type"] === "done"), `calls=${calls}`);

  const threadPath = join(dataDir, "sessions", SID, "thread.jsonl");
  check("thread.jsonl 已写入", existsSync(threadPath));
  const rows = existsSync(threadPath)
    ? readFileSync(threadPath, "utf8").trim().split(/\r?\n/).filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> })
    : [];
  const byType = (t: string) => rows.filter((r) => r.type === t);
  check("记录 turn/start 与 turn/end", byType("turn/start").length >= 1 && byType("turn/end").length >= 1,
    JSON.stringify(rows.map((r) => r.type)));
  const users = byType("user/message");
  check("用户消息带 messageIndex", users.length === 1 && users[0].data["messageIndex"] === 0
    && String(users[0].data["content"]).includes("读一下 a.txt"), JSON.stringify(users));
  const callsEv = byType("tool/call");
  const resultsEv = byType("tool/result");
  check("tool/call 使用模型 callId", callsEv.length === 1 && callsEv[0].data["callId"] === "call_read_1"
    && callsEv[0].data["name"] === "read_file", JSON.stringify(callsEv));
  check("tool/result 与 callId 配对且标记 untrusted", resultsEv.length === 1
    && resultsEv[0].data["callId"] === "call_read_1"
    && resultsEv[0].data["untrusted"] === true
    && String(resultsEv[0].data["content"]).includes("AAA"), JSON.stringify(resultsEv).slice(0, 400));
  const assists = byType("assistant/message");
  check("最终助手消息写入账本", assists.length >= 1
    && assists[assists.length - 1].data["final"] === true
    && String(assists[assists.length - 1].data["content"]).includes("读完了")
    && assists[assists.length - 1].data["messageIndex"] === 1, JSON.stringify(assists).slice(0, 400));
  const turnEnd = byType("turn/end")[0];
  check("turn/end 带 messageIndex", turnEnd?.data["messageIndex"] === 1, JSON.stringify(turnEnd));
  const cps = byType("step/checkpoint");
  check("工具轮后写入 step/checkpoint", cps.length >= 1
    && cps[cps.length - 1].data["round"] === 1
    && cps[cps.length - 1].data["phase"] === "checkpoint"
    && cps[cps.length - 1].data["tools"] === 1, JSON.stringify(cps).slice(0, 400));

  // 第二轮请求的模型上下文里，工具结果必须处于 untrusted_data 边界内
  check("上游至少收到两轮请求", upstreamBodies.length >= 2, String(upstreamBodies.length));
  const second = upstreamBodies[1] ?? "";
  check("工具结果带 untrusted_data 边界与 call_id",
    second.includes("<untrusted_data") && second.includes('call_id=\\"call_read_1\\"')
    && second.includes('tool=\\"read_file\\"'));
  check("工具结果包含文件正文", second.includes("AAA"));

  // 分叉 API：新会话应复制账本前缀（tool_call / tool_result / callId 保留）
  const branchRes = await fetch(`${base}/api/save/branch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, upto: 2 }),
    signal: AbortSignal.timeout(30_000),
  });
  const branchJson = (await branchRes.json().catch(() => ({}))) as { ok?: boolean; new_session_id?: string };
  const forkSid = String(branchJson.new_session_id ?? "");
  check("分叉 API 成功", Boolean(branchJson.ok && forkSid), JSON.stringify(branchJson));
  const forkPath = forkSid ? join(dataDir, "sessions", forkSid, "thread.jsonl") : "";
  check("分叉会话复制了 thread.jsonl", Boolean(forkPath && existsSync(forkPath)));
  if (forkPath && existsSync(forkPath)) {
    const forkRows = readFileSync(forkPath, "utf8").trim().split(/\r?\n/).filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });
    const forkTools = forkRows.filter((r) => r.type === "tool/result");
    check("分叉账本保留 callId 与工具结果", forkTools.length === 1
      && forkTools[0].data["callId"] === "call_read_1", JSON.stringify(forkTools).slice(0, 300));
  }

  if (failures.length) {
    console.error("FAIL:\n- " + failures.join("\n- "));
    process.exit(1);
  }
  console.log("PASS thread-flow:", rows.map((r) => r.type).join(" → "));
}

try {
  await main();
} finally {
  try { proc.kill(); } catch { /* ignore */ }
  try { stub.stop(true); } catch { /* ignore */ }
  setTimeout(() => {
    try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }, 300);
}
