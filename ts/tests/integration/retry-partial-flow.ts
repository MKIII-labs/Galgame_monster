/**
 * 上游「吐出半截正文后断流」的重试验证：
 * 只要 stream_state 是可重试失败（eof / idle / timeout / error），即使已经有可见正文，
 * 也要整步重试并 rewind，不能把半截回答当成完成结果落库。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "retry-partial-token";
const SID = "s_retry_partial";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-retry-partial-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

let calls = 0;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    calls += 1;
    await req.json().catch(() => ({}));
    const first = calls === 1;
    const chunks = first
      ? ['data: {"choices":[{"delta":{"content":"半截回答"}}]}\n\n']
      : [
        'data: {"choices":[{"delta":{"content":"完整回答。"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":4,"total_tokens":24}}\n\n',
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

const config: Dict = {
  chat_api_key: "test-key",
  chat_url: `http://127.0.0.1:${stub.port}`,
  chat_model: "test-model",
  chat_kind: "openai",
  chat_context_limit: 128000,
  chat_reserve_output: 1024,
  chat_max_tokens: 0,
  chat_output_window_ratio: 0.25,
  chat_think_enabled: false,
  chat_round_retries: 2,
  chat_retry_mode: "always",
  chat_transport_backoff_ms: 0,
  chat_transport_backoff_max_ms: 0,
  chat_retry_backoff_ms: 0,
  chat_retry_backoff_max_ms: 0,
  chat_retry_jitter: 0,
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
  JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);
writeFileSync(
  resolve(dataDir, "session_store", `${SID}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID,
      title: "重试",
      updated_at: 1,
      messages: [],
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
    body: JSON.stringify({ session_id: SID, content: "讲一下环论" }),
    signal: AbortSignal.timeout(90_000),
  });
  check("HTTP 200", res.status === 200, String(res.status));
  const text = await res.text();
  check("发生了重试", text.includes('"type":"retry"') || text.includes('"type": "retry"'),
    text.slice(0, 500));
  check("重试状态是 eof", text.includes('"state":"eof"') || text.includes('"state": "eof"'),
    text.slice(0, 500));
  check("至少请求两次", calls >= 2, String(calls));

  const stored = JSON.parse(
    readFileSync(resolve(dataDir, "session_store", `${SID}.json`), "utf8"),
  ) as Dict;
  const sess = (stored["session"] ?? {}) as Dict;
  const msgs = (sess["messages"] as Dict[]) ?? [];
  const last = [...msgs].reverse().find((m) => m["role"] === "assistant") as Dict | undefined;
  check("落库的是完整回答", String(last?.["content"] ?? "") === "完整回答。",
    String(last?.["content"]));
  check("半截回答没有落库", !String(last?.["content"] ?? "").includes("半截回答"));

  if (failures.length) {
    console.log("FAIL retry-partial-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   retry-partial-flow");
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

main().catch((e) => {
  console.error(e);
  cleanup();
  process.exit(1);
});
