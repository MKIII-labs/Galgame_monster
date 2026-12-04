/**
 * 提问链路的功能验证（TS 单侧）：
 * ask_user → 前端回答 /api/agent/answer → 结果回灌 → finish。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/ask-flow.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "ask-flow-token";
const SID = "s_ask_flow";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-ask-flow-"));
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
let sawAnswers = "";
let sawAskDoc = "";
let sawAskImg = "";

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const n = calls++;
    let writes: string[];
    if (n === 0) {
      writes = toolCall("ask_user", {
        questions: [
          {
            question: "选哪个",
            options: [
              { label: "A", desc: "快", recommended: true },
              "B",
            ],
          },
          { question: "颜色", multiple: true, options: ["红", "蓝"] },
        ],
      });
    } else if (n === 1) {
      try {
        const body = (await req.json()) as { messages?: Array<Record<string, unknown>> };
        const text = JSON.stringify(body.messages ?? []);
        const idx = text.indexOf("【ask_user】用户回答");
        if (idx >= 0) sawAnswers = text.slice(idx, idx + 400);
        if (text.includes("附件正文-ASK-123") && text.includes("【提问卡附件】")) sawAskDoc = text;
        if (text.includes("image_url") && text.includes("【图片：dot.png】")) sawAskImg = text;
      } catch {
        /* ignore */
      }
      writes = toolCall("finish", { summary: "问完了" }, "收到");
    } else {
      writes = FINAL;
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
    body: JSON.stringify({ session_id: SID, content: "先问两个问题" }),
    signal: AbortSignal.timeout(60_000),
  });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const events: Array<Record<string, unknown>> = [];
  let answered = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx = buf.indexOf("\n\n");
    while (idx >= 0) {
      const block = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (block.startsWith("data: ")) {
        const ev = JSON.parse(block.slice(6)) as Record<string, unknown>;
        events.push(ev);
        if (ev["type"] === "ask" && !answered) {
          answered = true;
          const ir = await fetch(`${base}/api/interactions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
            body: JSON.stringify({ session_id: SID }),
          });
          const ij = (await ir.json()) as {
            ok?: boolean; items?: Array<Record<string, unknown>>;
          };
          const hit = (ij.items ?? []).find((x) => x["qid"] === ev["qid"]);
          check("interactions 返回待回答", ij.ok === true && Boolean(hit)
            && hit?.["kind"] === "ask" && (hit?.["questions"] as unknown[])?.length === 2,
          JSON.stringify(ij));
          const ans = await fetch(`${base}/api/agent/answer`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
            body: JSON.stringify({
              qid: ev["qid"], answers: ["A", "红"],
              docs: [{
                name: "提问卡附件.txt", mime: "text/plain",
                data: Buffer.from("附件正文-ASK-123", "utf8").toString("base64"),
              }],
              images: [{ name: "dot.png", mime: "image/png", data: TINY_PNG }],
            }),
          });
          const ansJson = (await ans.json()) as { ok?: boolean };
          check("回答提交成功", ansJson.ok === true);
        }
      }
      idx = buf.indexOf("\n\n");
    }
  }

  const ask = events.find((e) => e["type"] === "ask") as Record<string, unknown> | undefined;
  const qs = (ask?.["questions"] as Array<Record<string, unknown>>) ?? [];
  check("收到 ask 事件", Boolean(ask));
  check("两个问题", qs.length === 2, String(qs.length));
  const opts = (qs[0]?.["options"] as Array<Record<string, unknown>>) ?? [];
  check("选项规整", opts.length === 2
    && opts[0]?.["label"] === "A" && opts[0]?.["recommended"] === true
    && opts[0]?.["desc"] === "快" && opts[1]?.["label"] === "B");
  check("多选标注", String(qs[1]?.["question"] ?? "").includes("（多选）"));
  check("回答已回灌", sawAnswers.includes("选哪个 → A") && sawAnswers.includes("颜色（多选） → 红"),
    sawAnswers.slice(0, 160));
  check("本轮能看到提问卡文档正文", sawAskDoc.length > 0);
  check("本轮能看到提问卡图片（原生视觉附图）", sawAskImg.length > 0);

  const done = events.find((e) => e["type"] === "done") as Record<string, unknown> | undefined;
  const tools = (done?.["tools"] as Array<Record<string, unknown>>) ?? [];
  const askTool = tools.find((t) => t["tool"] === "ask_user");
  check("ask_user 进时间线", Boolean(askTool));
  const asks = (askTool?.["asks"] as Array<Record<string, unknown>>) ?? [];
  check("回答写进时间线", asks[0]?.["answer"] === "A" && asks[1]?.["answer"] === "红");
  check("finish 已执行", tools.some((t) => t["tool"] === "finish"));

  if (failures.length) {
    console.log("FAIL ask-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   ask-flow");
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
