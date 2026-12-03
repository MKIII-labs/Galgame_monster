/**
 * Stop hook 收尾闸门接线验证：
 * hook 返回 decision=block 时，本轮不应直接结束，而是把理由回灌再跑一轮；
 * 每回合最多拦 1 次，第二次必须放行，避免死循环。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "stop-hook-token";
const SID = "s_stop_hook";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-stop-hook-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });

const stopCmd = resolve(tmpRoot, "stop.cmd");
writeFileSync(
  stopCmd,
  '@echo off\r\necho {"decision":"block","reason":"tests not run"}\r\n',
  "utf8",
);

let calls = 0;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    calls += 1;
    await req.json().catch(() => ({}));
    const chunks = [
      'data: {"choices":[{"delta":{"content":"完成。"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":2,"total_tokens":22}}\n\n',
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
  search_enabled: false,
  chat_fallback: [],
  chat_presets: {},
  usage_daily_tokens: 0,
  history_process_keep_turns: 0,
  history_process_digest: 0,
  agent_acceptance_review: false,
  agent_plan_review: false,
  agent_auto_review: false,
  agent_auto_continue: 0,
  hooks_enabled: true,
  hooks: {
    Stop: [{ type: "command", command: stopCmd, timeout: 5 }],
  },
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
      title: "Stop hook",
      updated_at: 1,
      messages: [{ role: "user", content: "帮我看看项目" }],
      use_memory: false,
      use_profile: false,
      scene: "general",
      agent_enabled: true,
      sandbox: box,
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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, content: "帮我看看项目" }),
    signal: AbortSignal.timeout(90_000),
  });
  check("HTTP 200", res.status === 200, String(res.status));
  const text = await res.text();
  check("Stop hook 拦住了收尾", text.includes("Stop hook 拦住了收尾"), text.slice(-600));
  check("hook 理由回灌", text.includes("tests not run"), text.slice(-600));
  check("被拦后至少再跑一轮", calls >= 2, String(calls));

  // 只拦一次：如果一直 block，请求会超时而不是正常结束
  check("第二轮仍正常结束", text.includes('"type":"done"') || text.includes('"type": "done"'),
    text.slice(-300));

  if (failures.length) {
    console.log("FAIL stop-hook-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   stop-hook-flow");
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
