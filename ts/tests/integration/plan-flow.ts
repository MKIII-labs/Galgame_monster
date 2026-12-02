/**
 * 计划链路的功能验证（TS 单侧）：
 * 第一批写操作先被「计划闸门」拦住 → update_plan → 再写 → finish；
 * 检查 plan 事件、闸门提示、计划落库与工具时间线。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/plan-flow.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "plan-flow-token";
const SID = "s_plan_flow";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-plan-flow-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });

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
let gateNudged = false;

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const n = calls++;
    if (n > 0) {
      // 第 2 次请求应带上「先建计划」的系统提示
      try {
        const body = (await req.json()) as { messages?: Array<Record<string, unknown>> };
        const text = JSON.stringify(body.messages ?? []);
        if (text.includes("这次需要动手（改文件 / 跑命令 / 多步处理）")) gateNudged = true;
      } catch {
        /* ignore */
      }
    }
    let writes: string[];
    if (n === 0) writes = toolCall("write_file", { path: "a.txt", content: "a\n" });
    else if (n === 1) {
      writes = toolCall("update_plan", {
        goal: "写文件",
        steps: [{ id: "S1", text: "写 a.txt", status: "doing", verify: "查看内容" }],
      });
    } else if (n === 2) writes = toolCall("write_file", { path: "a.txt", content: "a\n" });
    else if (n === 3) writes = toolCall("finish", { summary: "写好了" }, "写完了");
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
    body: JSON.stringify({ session_id: SID, content: "先写个文件" }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  const events = text.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Record<string, unknown>);

  check("计划闸门提示已回灌", gateNudged);
  const planEv = events.find((e) => e["type"] === "plan") as Record<string, unknown> | undefined;
  check("收到 plan 事件", Boolean(planEv));
  check("计划有 1 步", Array.isArray(planEv?.["steps"]) && (planEv!["steps"] as unknown[]).length === 1);
  check("计划版本 v1", planEv?.["revision"] === 1);

  const writeDones = events.filter((e) => e["type"] === "tool_done" && e["name"] === "write_file");
  check("write_file 只执行一次", writeDones.length === 1, String(writeDones.length));
  check("a.txt 已写", readFileSync(resolve(box, "a.txt"), "utf8") === "a\n");

  const msgs = (await (await fetch(`${base}/api/session/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, limit: 10 }),
  })).json()) as { messages?: Array<Record<string, unknown>> };
  const asst = (msgs.messages ?? []).find((m) => m["role"] === "assistant");
  const plan = asst?.["plan"] as Record<string, unknown> | undefined;
  check("计划已落库", Boolean(plan) && Array.isArray(plan?.["steps"]));
  check("落库计划 1 步", ((plan?.["steps"] as unknown[]) ?? []).length === 1);

  if (failures.length) {
    console.log("FAIL plan-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   plan-flow");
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
