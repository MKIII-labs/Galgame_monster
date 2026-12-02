/**
 * 工具守卫的功能验证（TS 单侧）：
 * 模型连续用同一参数读同一文件 → 第 4 次被窗口拦截、第 5 次被连续重复拦截。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/guard-flow.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "guard-flow-token";
const SID = "s_guard_flow";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-guard-flow-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });
writeFileSync(resolve(box, "a.txt"), "line1\n", "utf8");

function toolCall(name: string, args: Record<string, unknown>, content = ""): string[] {
  const out: string[] = [];
  if (content) out.push(`data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\n`);
  const argsStr = JSON.stringify(JSON.stringify(args));
  out.push(`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_${name}","type":"function","function":{"name":"${name}","arguments":${argsStr}}}]}}]}\n\n`);
  out.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":20,"completion_tokens":2,"total_tokens":22}}\n\n');
  out.push("data: [DONE]\n\n");
  return out;
}

const FINAL = [
  'data: {"choices":[{"delta":{"content":"完成。"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":40,"completion_tokens":2,"total_tokens":42}}\n\n',
  "data: [DONE]\n\n",
];

let calls = 0;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    const n = calls++;
    let writes: string[];
    if (n < 10) writes = toolCall("read_file", { path: "a.txt" });
    else if (n === 10) writes = toolCall("finish", { summary: "看完了" }, "看完了");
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

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, content: "一直读同一个文件" }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const events = text.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Record<string, unknown>);

  const readDones = events.filter((e) => e["type"] === "tool_done" && e["name"] === "read_file");
  check("前 3 次执行", readDones.length === 3, String(readDones.length));
  const warns = events.filter((e) => e["type"] === "warn").map((e) => String(e["message"] ?? ""));
  check("窗口拦截提示", warns.some((w) => w.includes("重复出现")));
  check("连续重复拦截提示", warns.some((w) => w.includes("连续重复调用")));

  const done = events.find((e) => e["type"] === "done") as Record<string, unknown> | undefined;
  const tools = (done?.["tools"] as Array<Record<string, unknown>>) ?? [];
  check("时间线只记 3 次读", tools.filter((t) => t["tool"] === "read_file").length === 3);
  check("finish 已执行", tools.some((t) => t["tool"] === "finish"));

  if (failures.length) {
    console.log("FAIL guard-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   guard-flow");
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
    if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
