/**
 * stepctx 软提示接线验证（TS 单侧）：
 * 1. 用户说「继续」→ 上一版计划被继承，系统提示里出现【已有计划（从上一轮继承）】
 *    与【本轮可执行】；
 * 2. 工具失败 → 下一次请求的工具结果里带【失败诊断】。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "stepctx-flow-token";
const SID = "s_stepctx_flow";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-stepctx-flow-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });

function toolCall(name: string, args: Dict, content = ""): string[] {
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

const seen: string[] = [];
let calls = 0;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const n = calls++;
    try {
      const body = (await req.json()) as Dict;
      seen.push(JSON.stringify(body["messages"] ?? []));
    } catch {
      seen.push("");
    }
    let chunks: string[];
    if (n === 0) chunks = toolCall("read_file", { path: "missing.txt" });
    else if (n === 1) chunks = toolCall("finish", { summary: "做完了", incomplete: ["S1"] }, "完成。");
    else chunks = FINAL;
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
      title: "长任务",
      updated_at: 1,
      messages: [
        { role: "user", content: "把 a.txt 改好" },
        {
          role: "assistant",
          content: "先按这个计划做。",
          plan: {
            revision: 1,
            goal: "把 a.txt 改好",
            steps: [
              {
                id: "S1", text: "改 a.txt", status: "done", milestone: "M1",
                verify: "查看内容", accept: ["A1"],
              },
              { id: "S2", text: "补测试", status: "pending", milestone: "M1", deps: ["S1"] },
            ],
            milestones: [{ id: "M1", title: "实现" }],
            log: [],
            retro: "",
          },
        },
      ],
      acceptance: {
        scope: "把 a.txt 改好",
        criteria: [{ id: "A1", text: "测试通过", status: "pending" }],
      },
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
    body: JSON.stringify({ session_id: SID, content: "继续" }),
    signal: AbortSignal.timeout(90_000),
  });
  check("HTTP 200", res.status === 200, String(res.status));
  await res.text();

  const first = seen[0] ?? "";
  check("继承了上一版计划", first.includes("已有计划（从上一轮继承）"), first.slice(0, 300));
  check("注入了本轮可执行步骤", first.includes("【本轮可执行】"), first.slice(0, 300));
  check("继承计划包含原步骤", first.includes("【当前计划】") && first.includes("补测试"),
    first.slice(0, 300));
  check("计划完成但验收未过 → 验收联动", first.includes("【验收联动】"), first.slice(0, 400));

  const second = seen[1] ?? "";
  check("失败后带失败诊断", second.includes("【失败诊断】"), second.slice(-500));
  check("诊断指出先确认路径", second.includes("确认目录结构"), second.slice(-500));

  const stored = JSON.parse(
    readFileSync(resolve(dataDir, "session_store", `${SID}.json`), "utf8"),
  ) as Dict;
  const sess = (stored["session"] ?? {}) as Dict;
  const msgs = (sess["messages"] as Dict[]) ?? [];
  const lastAsst = [...msgs].reverse().find((m) => m["role"] === "assistant");
  check("计划仍在会话里", Boolean(lastAsst?.["plan"]));

  if (failures.length) {
    console.log("FAIL stepctx-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   stepctx-flow");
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
