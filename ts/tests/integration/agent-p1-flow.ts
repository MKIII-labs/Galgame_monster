/**
 * P1 能力回归：只读并发预取 / finish 验收子代理 / 可写子代理共享沙箱写入。
 *
 * 用 mock 上游按请求序号返回：两个 read_file 调用 → finish → 验收报告 →
 * explore(allow_write) → 子代理 write_file → 子代理总结 → finish → 验收报告。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "p1-flow-token";
const SID = "s_p1_flow";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-p1-flow-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });
writeFileSync(resolve(box, "a.txt"), "AAA\n", "utf8");
writeFileSync(resolve(box, "b.txt"), "BBB\n", "utf8");

function sseContent(text: string): string[] {
  return [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n\n`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ];
}
function sseTextCalls(text: string, calls: Array<{ name: string; args: Record<string, unknown> }>): string[] {
  const out: string[] = [`data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n\n`];
  calls.forEach((c, i) => {
    out.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
      index: i, id: `c_${i}_${c.name}`, type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.args) },
    }] } }] })}\n\n`);
  });
  out.push(`data: ${JSON.stringify({
    choices: [{ delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
  })}\n\n`);
  out.push("data: [DONE]\n\n");
  return out;
}
function sseCalls(calls: Array<{ name: string; args: Record<string, unknown> }>): string[] {
  const out: string[] = [];
  calls.forEach((c, i) => {
    out.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
      index: i, id: `c_${i}_${c.name}`, type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.args) },
    }] } }] })}\n\n`);
  });
  out.push(`data: ${JSON.stringify({
    choices: [{ delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
  })}\n\n`);
  out.push("data: [DONE]\n\n");
  return out;
}
const REVIEW_PASS = JSON.stringify({
  verdict: "pass",
  criteria: [{ criterion: "任务完成", passed: true, evidence: "read_file / write_file 成功" }],
  gaps: [],
});

let calls = 0;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    const n = calls++;
    let writes: string[];
    const twoReads = [
      { name: "read_file", args: { path: "a.txt" } },
      { name: "read_file", args: { path: "b.txt" } },
    ];
    if (n === 0) {
      // 第一轮两个读工具：计划闸门会先要求建计划（真实行为）
      writes = sseCalls(twoReads);
    } else if (n === 1) {
      writes = sseCalls([{
        name: "update_plan",
        args: {
          goal: "读两个文件",
          steps: [{ id: "S1", text: "读取 a.txt / b.txt", status: "done", verify: "看到正文" }],
        },
      }]);
    } else if (n === 2) {
      writes = sseCalls(twoReads);
    } else if (n === 3) {
      writes = sseTextCalls("读完了。", [{ name: "finish", args: { summary: "读完了" } }]);
    } else if (n === 4) {
      writes = sseContent(REVIEW_PASS);
    } else if (n === 5) {
      // finish 后主循环还会再请求一轮：返回纯文本，不再调用工具
      writes = sseContent("完成了。");
    } else if (n === 6) {
      writes = sseCalls([{
        name: "explore",
        args: {
          goal: "写一个文件",
          questions: ["把 ok 写入 out.txt 并确认"],
          allow_write: true,
        },
      }]);
    } else if (n === 7) {
      writes = sseCalls([{
        name: "write_file", args: { path: "out.txt", content: "ok\n" },
      }]);
    } else if (n === 8) {
      writes = sseContent("已写入 out.txt。");
    } else if (n === 9) {
      writes = sseTextCalls("写好了。", [{ name: "finish", args: { summary: "写好了" } }]);
    } else if (n === 10) {
      writes = sseContent(REVIEW_PASS);
    } else {
      writes = sseContent("完成了。");
    }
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
  agent_acceptance_review: true,
  agent_acceptance_max_reviews: 2,
  agent_plan_review: false,
  agent_auto_plan: false,
  agent_tool_parallel: true,
  agent_tool_parallel_max: 10,
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");
writeFileSync(resolve(dataDir, "sessions", "index.json"), JSON.stringify({
  current: SID, order: [SID], deleted: [], saved_at: 1,
}), "utf8");
writeFileSync(resolve(dataDir, "session_store", `${SID}.json`), JSON.stringify({
  saved_at: 1,
  session: {
    id: SID, title: "P1", updated_at: 1, messages: [],
    use_memory: false, use_profile: false, scene: "general",
    sandbox: box, agent_enabled: true, approval_mode: "full",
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

async function chat(base: string, content: string): Promise<Record<string, unknown>[]> {
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, content }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  return text.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Record<string, unknown>);
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  // 继续排空 stdout，避免日志写满管道把子进程卡住
  void (async () => {
    const r = proc.stdout.getReader();
    for (;;) {
      const c = await r.read();
      if (c.done) return;
    }
  })();

  const first = await chat(base, "读一下 a 和 b");
  const reads = first.filter((e) => e["type"] === "tool_done" && e["name"] === "read_file");
  check("两个只读工具都执行", reads.length === 2, String(reads.length));
  const done1 = first.find((e) => e["type"] === "done");
  const blocks1 = Array.isArray(done1?.["blocks"])
    ? (done1!["blocks"] as Record<string, unknown>[]) : [];
  check("blocks 全部带 step", blocks1.length > 0
    && blocks1.every((b) => b["step"] != null), JSON.stringify(blocks1).slice(0, 300));
  check("blocks 全部带 ts", blocks1.length > 0
    && blocks1.every((b) => b["ts"] != null), JSON.stringify(blocks1).slice(0, 300));
  const texts1 = blocks1.filter((b) => b["kind"] === "text");
  check("text 全部带 role", texts1.length > 0
    && texts1.every((b) => b["role"] === "narration" || b["role"] === "answer"),
    JSON.stringify(texts1));
  check("最后一段 text 是 answer", texts1[texts1.length - 1]?.["role"] === "answer",
    JSON.stringify(texts1[texts1.length - 1]));
  const review1 = first.find((e) => e["type"] === "acceptance_review");
  check("finish 前有验收卡", Boolean(review1));
  check("验收通过", Boolean((review1?.["report"] as Record<string, unknown> | undefined)?.["passed"]));
  const doneEvent = first.find((e) => e["type"] === "done");
  const doneMessage = (doneEvent?.["message"] || {}) as Record<string, unknown>;
  const doneReviews = Array.isArray(doneMessage["acceptance_reviews"])
    ? (doneMessage["acceptance_reviews"] as Record<string, unknown>[]) : [];
  check("done 消息携带结构化复核报告", doneReviews.length >= 1
    && doneReviews[0]?.["passed"] === true, JSON.stringify(doneReviews).slice(0, 200));
  const doneCrits = Array.isArray(doneReviews[0]?.["criteria"])
    ? (doneReviews[0]!["criteria"] as Record<string, unknown>[]) : [];
  check("复核报告保留检查项与证据", doneCrits.length >= 1
    && doneCrits[0]?.["passed"] === true
    && String(doneCrits[0]?.["criterion"] || "") === "任务完成",
    JSON.stringify(doneCrits).slice(0, 200));
  const doneMeta = ((doneEvent?.["run_meta"] || doneMessage["run_meta"]) || {}) as Record<string, unknown>;
  check("done 消息携带 run_meta", doneMeta["version"] === 1
    && typeof doneMeta["title"] === "string" && String(doneMeta["title"]).length > 0
    && Array.isArray(doneMeta["phases"]) && (doneMeta["phases"] as unknown[]).length >= 1
    && Number(doneMeta["steps"] || 0) >= 2,
    JSON.stringify(doneMeta).slice(0, 300));
  const msgRes = await fetch(`${base}/api/session/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, limit: 10 }),
  });
  const msgData = await msgRes.json() as Record<string, unknown>;
  const msgList = Array.isArray(msgData["messages"])
    ? (msgData["messages"] as Record<string, unknown>[]) : [];
  const lastAssistant = [...msgList].reverse().find((m) => m?.["role"] === "assistant");
  const storedReviews = Array.isArray(lastAssistant?.["acceptance_reviews"])
    ? (lastAssistant!["acceptance_reviews"] as Record<string, unknown>[]) : [];
  check("落库消息保留结构化复核报告", storedReviews.length >= 1
    && storedReviews[0]?.["passed"] === true,
    JSON.stringify(storedReviews).slice(0, 200));
  const storedMeta = (lastAssistant?.["run_meta"] || {}) as Record<string, unknown>;
  check("落库消息保留 run_meta", storedMeta["version"] === 1
    && Array.isArray(storedMeta["phases"]) && (storedMeta["phases"] as unknown[]).length >= 1
    && (storedMeta["reviews"] as Record<string, unknown> | undefined)?.["count"] !== 0,
    JSON.stringify(storedMeta).slice(0, 300));

  const second = await chat(base, "写个文件");
  check("共享沙箱可写子代理落盘", existsSync(resolve(box, "out.txt")));
  if (existsSync(resolve(box, "out.txt"))) {
    check("写入内容正确", readFileSync(resolve(box, "out.txt"), "utf8").includes("ok"));
  }
  const review2 = second.find((e) => e["type"] === "acceptance_review");
  check("第二轮也有验收卡", Boolean(review2));
  check("第二轮验收通过",
    Boolean((review2?.["report"] as Record<string, unknown> | undefined)?.["passed"]));

  if (failures.length) {
    console.log("FAIL agent-p1-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   agent-p1-flow");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try { proc.kill(); } catch { /* ignore */ }
  try { stub.stop(true); } catch { /* ignore */ }
  try { if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
