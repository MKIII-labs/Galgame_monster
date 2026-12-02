/**
 * 聊天记忆写入端到端验证（TS 单侧）：
 * 模型发起原生 memory_apply 工具调用 → 后端执行 ops → 结果回灌 → SSE mem_write → 落盘。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/mem-flow.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "mem-flow-token";
const SID = "s_mem_flow";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-mem-flow-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

const OPS = [{
  scope: "session", op: "add", title: "偏好简洁",
  content: "回答先给结论", category: "喜好", aliases: ["简洁"],
}];
const ANSWER = "好的，记下了。";

let round = 0;

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as Dict;
    if (body["stream"] === false) {
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
    }
    round += 1;
    const chunks: string[] = [];
    if (round === 1) {
      const callArgs = JSON.stringify({ ops: OPS });
      chunks.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
        index: 0, id: "call_mem_1", type: "function",
        function: { name: "memory_apply", arguments: callArgs },
      }] } }] })}\n`);
      chunks.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],'
        + '"usage":{"prompt_tokens":40,"completion_tokens":12,"total_tokens":52}}\n\n');
    } else {
      chunks.push(`data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER } }] })}\n`);
      chunks.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}],'
        + '"usage":{"prompt_tokens":60,"completion_tokens":8,"total_tokens":68}}\n\n');
    }
    chunks.push("data: [DONE]\n\n");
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
  history_process_keep_turns: 0,
  history_process_digest: 0,
  agent_acceptance_review: false,
  agent_plan_review: false,
  token_profile: "quality",
  memory_llm_pick: false,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "user_profile.json"),
  JSON.stringify({ rules: [], auto_learn_enabled: false }, null, 2),
  "utf8",
);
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
      id: SID, title: "记忆写入", updated_at: 1, messages: [],
      memory: { nodes: [], edges: [] },
      use_memory: true, use_profile: false, ai_write: true,
      scene: "general", agent_enabled: false, approval_mode: "ai",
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
    body: JSON.stringify({ session_id: SID, content: "记住我喜欢简洁" }),
    signal: AbortSignal.timeout(90_000),
  });
  check("HTTP 200", res.status === 200, String(res.status));
  const text = await res.text();
  const events = text.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)) as Dict);

  const mem = events.find((e) => e["type"] === "mem_write") as Dict | undefined;
  const note = (mem?.["memory"] ?? {}) as Dict;
  check("有 mem_write", Boolean(mem), JSON.stringify(events.map((e) => e["type"])));
  check("写入计数为 1", Number(note["applied"] ?? 0) === 1, JSON.stringify(note));
  check("摘要文案为新增", String(note["summary"] ?? "").includes("新增 1"), String(note["summary"]));
  const replaced = events.filter((e) => e["type"] === "replace").map((e) => String(e["text"]));
  check("最终正文为模型回答", replaced.join("") === ANSWER, JSON.stringify(replaced));
  check("正文不含工具协议文本", !replaced.some((t) => /memory_apply|```memory/.test(t)),
    JSON.stringify(replaced));

  const storePath = resolve(dataDir, "session_store", `${SID}.json`);
  check("会话已落盘", existsSync(storePath), storePath);
  const stored = JSON.parse(readFileSync(storePath, "utf8")) as Dict;
  const sess = (stored["session"] ?? {}) as Dict;
  const nodes = ((sess["memory"] as Dict)?.["nodes"] ?? []) as Dict[];
  check("会话记忆已写入", nodes.length === 1, JSON.stringify(nodes));
  const node = nodes[0] ?? {};
  check("标题正确", node["title"] === "偏好简洁", String(node["title"]));
  check("别名已保留", JSON.stringify(node["aliases"]) === JSON.stringify(["简洁"]),
    JSON.stringify(node["aliases"]));
  const msgs = (sess["messages"] as Dict[]) ?? [];
  const last = msgs[msgs.length - 1] ?? {};
  check("最后一条是 assistant", last["role"] === "assistant");
  check("消息带 memory 卡", Number((last["memory"] as Dict)?.["applied"] ?? 0) === 1,
    JSON.stringify(last["memory"]));
  check("原话锚点指向本条消息", Number(node["source_msg"]) === msgs.length - 1,
    `${String(node["source_msg"])} vs ${msgs.length - 1}`);

  if (failures.length) {
    console.log("FAIL mem-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   mem-flow");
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
