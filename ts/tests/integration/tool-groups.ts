/**
 * 工具组按需解锁（tool_search）端到端验证：
 * 第一轮 schema 隐藏 visual 组并提供 tool_search；模型调用后，第二轮 schema 带上该组。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/tool-groups.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "tool-groups-token";
const SID = "s_tool_groups";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-tool-groups-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });

function namesOf(tools: unknown): string[] {
  const rows = Array.isArray(tools) ? (tools as Dict[]) : [];
  return rows.map((t) => {
    const fn = t["function"];
    return fn && typeof fn === "object" ? String((fn as Dict)["name"] ?? "") : "";
  }).filter(Boolean);
}

let calls = 0;
const toolsSeen: string[][] = [];

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as Dict;
    if (body["stream"] === false) {
      return Response.json({
        choices: [{ message: { role: "assistant", content: "（摘要）" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
      });
    }
    toolsSeen.push(namesOf(body["tools"]));
    calls += 1;
    const lines = calls === 1
      ? [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_search",'
          + '"type":"function","function":{"name":"tool_search",'
          + '"arguments":"{\\"query\\":\\"visual\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],'
          + '"usage":{"prompt_tokens":50,"completion_tokens":5,"total_tokens":55}}\n\n',
        "data: [DONE]\n\n",
      ]
      : calls === 2
        ? [
          'data: {"choices":[{"delta":{"content":"已完成。","tool_calls":[{"index":0,"id":"call_finish",'
            + '"type":"function","function":{"name":"finish",'
            + '"arguments":"{\\"summary\\":\\"已解锁 visual 工具组\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],'
            + '"usage":{"prompt_tokens":60,"completion_tokens":5,"total_tokens":65}}\n\n',
          "data: [DONE]\n\n",
        ]
        : [
          'data: {"choices":[{"delta":{"content":"已经解锁。"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],'
            + '"usage":{"prompt_tokens":70,"completion_tokens":5,"total_tokens":75}}\n\n',
          "data: [DONE]\n\n",
        ];
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        const enc = new TextEncoder();
        for (const w of lines) {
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
  chat_reserve_output: 200,
  chat_max_tokens: 0,
  chat_think_enabled: false,
  chat_native_tools: true,
  search_enabled: false,
  chat_fallback: [],
  chat_presets: {},
  usage_daily_tokens: 0,
  history_process_keep_turns: 0,
  history_process_digest: 0,
  agent_acceptance_review: false,
  agent_plan_review: false,
  skills_seeded: true,
  skills_seeded_ids: [],
  skills_preset_version: 3,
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
      id: SID, title: "工具组", updated_at: 1, messages: [],
      use_memory: false, use_profile: false, scene: "general",
      sandbox: box, agent_enabled: true, approval_mode: "full",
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
    body: JSON.stringify({ session_id: SID, content: "画个流程图" }),
    signal: AbortSignal.timeout(90_000),
  });
  check("HTTP 200", res.status === 200, String(res.status));
  const text = await res.text();
  const events = text.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Dict);

  check("两轮请求", toolsSeen.length >= 2, JSON.stringify(toolsSeen.map((n) => n.length)));
  const first = toolsSeen[0] ?? [];
  const second = toolsSeen.find((n) => n.includes("render_check")) ?? [];
  check("首轮隐藏 visual", !first.includes("render_check") && !first.includes("visual_check"),
    JSON.stringify(first));
  check("工具名唯一（服务商要求，重复会整单 400）", new Set(first).size === first.length,
    JSON.stringify(first));
  check("首轮提供 tool_search", first.includes("tool_search"), JSON.stringify(first));
  check("utility 常驻", first.includes("set_reminder") && first.includes("sleep"),
    JSON.stringify(first));
  check("基础读取仍在", first.includes("read_file") && first.includes("write_file"),
    JSON.stringify(first));
  check("tool_search 执行成功", events.some((e) => e["type"] === "tool_done"
    && e["name"] === "tool_search" && String(e["result"]).includes("已解锁")),
    JSON.stringify(events.filter((e) => e["type"] === "tool_done")));
  check("解锁后 schema 带上 visual", second.includes("render_check")
    && second.includes("visual_check") && second.includes("scene_assert"),
    JSON.stringify(second));
  const done = events.find((e) => e["type"] === "done");
  check("正常结束", Boolean(done) && done?.["stopped"] !== true, JSON.stringify(done));

  if (failures.length) {
    console.log("FAIL tool-groups");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   tool-groups");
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
  console.error("TEST ERROR:", err);
  console.error("toolsSeen:", JSON.stringify(toolsSeen));
  cleanup();
  process.exit(2);
});
