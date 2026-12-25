﻿/**
 * 微压缩 / 上下文超窗恢复的端到端验证（TS 单侧）。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/chat-overflow.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "chat-overflow-token";
const S_MICRO = "s_micro";
const S_OVER = "s_over";
const S_FOLD = "s_fold";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-chat-overflow-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });
for (let i = 1; i <= 3; i += 1) {
  writeFileSync(resolve(box, `big${i}.txt`), `BIG${i}\n` + "x".repeat(12000), "utf8");
}

const TOOL_PREFIX = "工具执行结果如下，请据此继续：";

function microMessages(): Array<Record<string, unknown>> {
  return [
    { role: "user", content: "开始" },
    { role: "assistant", content: "好" },
    { role: "user", content: TOOL_PREFIX + "\n" + "a".repeat(3000) },
    { role: "assistant", content: "收到 1" },
    { role: "user", content: TOOL_PREFIX + "\n" + "b".repeat(3000) },
    { role: "assistant", content: "收到 2" },
    { role: "user", content: TOOL_PREFIX + "\n" + "c".repeat(3000) },
    { role: "assistant", content: "收到 3" },
    { role: "user", content: "继续" },
  ];
}

const streamHits = new Map<string, number>();
let microSummaryHits = 0;
let lastStreamBody: Record<string, unknown> = {};

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const msgs = Array.isArray(body["messages"]) ? (body["messages"] as Array<Record<string, unknown>>) : [];
    if (body["stream"] === false) {
      const last = String(msgs[msgs.length - 1]?.["content"] ?? "");
      if (last.startsWith("把下面这段工具结果压缩成")) {
        microSummaryHits += 1;
        return Response.json({
          choices: [{
            message: {
              role: "assistant",
              content: "微压缩摘要：报错 E1 在 app/x.py:10，已跑过 pytest。",
            },
            finish_reason: "stop",
          }],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        });
      }
      return Response.json({
        choices: [{
          message: {
            role: "assistant",
            content: "【摘要】\n## 主要请求与意图\n- ok\n\n【记忆要点】\n- 记住 M",
          },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 },
      });
    }
    lastStreamBody = body;
    const joined = msgs.map((m) => String(m["content"] ?? "")).join("\n");
    if (joined.includes("TRIGGER_OVERFLOW")) {
      const n = (streamHits.get("over") ?? 0) + 1;
      streamHits.set("over", n);
      if (n === 1) {
        return new Response(JSON.stringify({
          error: { message: "This model's maximum context length is 8192 tokens." },
        }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
    }
    let chunks = [
      'data: {"choices":[{"delta":{"content":"收到。"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":3,"total_tokens":53}}\n\n',
      "data: [DONE]\n\n",
    ];
    if (joined.includes("TRIGGER_FOLD")) {
      const n = (streamHits.get("fold") ?? 0) + 1;
      streamHits.set("fold", n);
      if (n <= 3) {
        chunks = [
          `data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{
              index: 0, id: `call_fold_${n}`, type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: `big${n}.txt` }) },
            }] } }],
          })}\n\n`,
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          "data: [DONE]\n\n",
        ];
      } else {
        chunks = [
          'data: {"choices":[{"delta":{"content":"读完了。"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":3,"total_tokens":53}}\n\n',
          "data: [DONE]\n\n",
        ];
      }
    }
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        const enc = new TextEncoder();
        for (const w of chunks) {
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
  chat_context_limit: 20000,
  chat_reserve_output: 100,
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
  token_profile: "quality",
  microcompact_trigger_ratio: 0.01,
  microcompact_min_tokens: 100,
  tool_result_trim_tokens: 1200,
  tool_result_trim_target: 600,
  tool_result_keep_recent: 0,
  tool_result_fold_chars: 120,
  tool_result_max: 30000,
  tool_spill_max: 0,
  agent_os_sandbox: false,
  agent_tool_parallel: false,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: S_MICRO, order: [S_MICRO, S_OVER, S_FOLD], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);

function writeSession(sid: string, messages: Array<Record<string, unknown>>): void {
  writeFileSync(
    resolve(dataDir, "session_store", `${sid}.json`),
    JSON.stringify({
      saved_at: 1,
      session: {
        id: sid,
        title: "t",
        updated_at: 1,
        messages,
        use_memory: false,
        use_profile: false,
        scene: "general",
        sandbox: box,
        agent_enabled: false,
        approval_mode: "ai",
      },
    }, null, 2),
    "utf8",
  );
}
writeSession(S_MICRO, microMessages());
writeSession(S_OVER, [{ role: "user", content: "历史一" }, { role: "assistant", content: "历史二" }]);
writeSession(S_FOLD, []);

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

async function ask(base: string, sid: string, content: string): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: sid, content }),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  return text.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Record<string, unknown>);
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // 1) 微压缩
  const ev1 = await ask(base, S_MICRO, "自己继续");
  const warn1 = ev1.filter((e) => e["type"] === "warn").map((e) => String(e["message"]));
  check("微压缩告警", warn1.some((w) => w.includes("已微压缩")), JSON.stringify(warn1));
  check("微压缩调用", microSummaryHits >= 1, String(microSummaryHits));
  const reqMsgs = Array.isArray(lastStreamBody["messages"])
    ? (lastStreamBody["messages"] as Array<Record<string, unknown>>) : [];
  check("请求里带微压缩标记", reqMsgs.some((m) => String(m["content"] ?? "").includes("【微压缩】")),
    JSON.stringify(reqMsgs.map((m) => String(m["content"] ?? "").slice(0, 30))));
  check("微压缩只动最旧一条",
    reqMsgs.filter((m) => String(m["content"] ?? "").includes("【微压缩】")).length === 1);

  // 2) 上下文超窗 → 折叠/裁剪 → 重试
  const ev2 = await ask(base, S_OVER, "TRIGGER_OVERFLOW");
  const warn2 = ev2.filter((e) => e["type"] === "warn").map((e) => String(e["message"]));
  check("超窗告警", warn2.some((w) => w.includes("上下文超窗")), JSON.stringify(warn2));
  check("重试一次", streamHits.get("over") === 2, String(streamHits.get("over")));
  const done2 = ev2.find((e) => e["type"] === "done") as Record<string, unknown> | undefined;
  check("最终正常结束", Boolean(done2) && done2?.["stopped"] !== true);

  // 3) 多轮工具结果折叠：累计折叠多次，但「清理较早工具结果」只提示一次（不堆叠）
  const ev3 = await ask(base, S_FOLD, "TRIGGER_FOLD");
  const warn3 = ev3.filter((e) => e["type"] === "warn").map((e) => String(e["message"]));
  const foldWarns = warn3.filter((w) => w.includes("清理较早的工具结果"));
  const timing3 = ev3.find((e) => e["type"] === "timing") as Record<string, unknown> | undefined;
  const obs3 = (timing3?.["timing"] as Record<string, unknown> | undefined)?.["obs"] as Record<string, unknown> | undefined;
  const done3 = ev3.find((e) => e["type"] === "done") as Record<string, unknown> | undefined;
  check("多轮工具结果折叠只提示一次（不堆叠）", foldWarns.length === 1
    && Number(obs3?.["fold"]) >= 2 && Number(obs3?.["fold_removed"]) >= 2
    && Boolean(done3) && done3?.["stopped"] !== true,
  JSON.stringify({ warn: foldWarns.length, fold: obs3?.["fold"], removed: obs3?.["fold_removed"], rounds: streamHits.get("fold") }));

  if (failures.length) {
    console.log("FAIL chat-overflow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   chat-overflow");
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
