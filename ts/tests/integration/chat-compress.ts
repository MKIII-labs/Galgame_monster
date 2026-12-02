/**
 * 聊天发送前压缩的端到端验证（TS 单侧）：
 * 上下文超限 → SSE compressing → 摘要模型 → 写回会话 → 主对话继续。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/chat-compress.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "chat-compress-token";
const SID = "s_chat_compress";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-chat-compress-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

function historyMessages(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 14; i += 1) {
    out.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `${i}:` + "x".repeat(500),
    });
  }
  return out;
}

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (body["stream"] === false) {
      return Response.json({
        choices: [{
          message: {
            role: "assistant",
            content: "【摘要】\n## 主要请求与意图\n- ok\n\n【记忆要点】\n- 记住 Q",
          },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
      });
    }
    const chunks = [
      'data: {"choices":[{"delta":{"content":"收到。"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":3,"total_tokens":53}}\n\n',
      "data: [DONE]\n\n",
    ];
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
  chat_context_limit: 4500,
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
  compress_keep_ratio: 0.1,
  compress_summary_tokens: 512,
  // 模拟「没有 Skill」的安装：否则预设会被播种进临时目录，系统提示变大，
  // 这个用例的较小窗口（4500）会被索引本身占满，测不到压缩流程。
  // 4500：补齐「能力工具 / 定时提醒」提示后，固定提示约 3.8k tokens，需留出压缩余量。
  skills_seeded: true,
  skills_seeded_ids: readdirSync(resolve(ROOT, "resources/presets/skills")),
  skills_preset_version: 3,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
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
      title: "长会话",
      updated_at: 1,
      messages: historyMessages(),
      use_memory: false,
      use_profile: false,
      scene: "general",
      agent_enabled: false,
      approval_mode: "ai",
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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, content: "新问题" }),
    signal: AbortSignal.timeout(90_000),
  });
  check("HTTP 200", res.status === 200, String(res.status));
  const text = await res.text();
  const events = text.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Record<string, unknown>);

  check("有 compressing 事件", events.some((e) => e["type"] === "compressing"),
    JSON.stringify(events.map((e) => e["type"])));
  const ctxCount = events.filter((e) => e["type"] === "context").length;
  check("压缩后重发 context", ctxCount >= 2, String(ctxCount));
  check("没有超限告警", !events.some((e) => e["type"] === "warn"
    && String(e["message"]).includes("超出上限")), JSON.stringify(events.filter((e) => e["type"] === "warn")));
  const done = events.find((e) => e["type"] === "done") as Record<string, unknown> | undefined;
  check("正常结束", Boolean(done) && done?.["stopped"] !== true);

  const storePath = resolve(dataDir, "session_store", `${SID}.json`);
  check("会话已落盘", existsSync(storePath), storePath);
  const stored = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, unknown>;
  const sess = (stored["session"] ?? {}) as Record<string, unknown>;
  check("摘要已持久化", String(sess["summary"] ?? "").includes("主要请求与意图"),
    JSON.stringify(sess["summary"]));
  check("压缩点前进", Number(sess["summary_upto"] ?? 0) > 0, String(sess["summary_upto"]));
  check("分隔线标记", Array.isArray(sess["compress_marks"])
    && (sess["compress_marks"] as unknown[]).length >= 1);
  const msgs = (sess["messages"] as Array<Record<string, unknown>>) ?? [];
  check("消息已追加", msgs.length >= 16, String(msgs.length));

  if (failures.length) {
    console.log("FAIL chat-compress");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   chat-compress");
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

