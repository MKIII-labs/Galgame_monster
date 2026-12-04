/**
 * 断线恢复：提问卡在 SSE 断开后仍可从 /api/interactions 取回，并能通过
 * /api/agent/answer 唤醒等待中的对话，直到 streaming 清空。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "ask-recover-token";
const SID = "s_ask_recover";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-ask-recover-"));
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
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    const n = calls++;
    const writes = n === 0
      ? toolCall("ask_user", {
        questions: [{ question: "选哪个", options: [{ label: "A", desc: "快", recommended: true }] }],
      })
      : n === 1 ? toolCall("finish", { summary: "问完了" }, "收到") : FINAL;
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
  chat_think_enabled: false,
  search_enabled: false,
  chat_fallback: [],
  usage_daily_tokens: 0,
  agent_acceptance_review: false,
  agent_plan_review: false,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }, null, 2), "utf8");
writeFileSync(resolve(dataDir, "session_store", `${SID}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID, title: "断线恢复", updated_at: 1, messages: [],
      use_memory: false, use_profile: false, scene: "general",
      sandbox: box, agent_enabled: true, approval_mode: "full",
    },
  }, null, 2), "utf8");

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
  const ac = new AbortController();
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, content: "先问我一个问题" }),
    signal: ac.signal,
  });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let qid = "";
  try {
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
          if (ev["type"] === "ask" && !qid) qid = String(ev["qid"] || "");
        }
        idx = buf.indexOf("\n\n");
      }
      if (qid) break;
    }
  } catch {
    /* abort 后 reader 报错是预期 */
  }
  // 模拟 SSE 断开：客户端不再收流，服务端任务继续等待回答
  ac.abort();
  try { await reader.cancel(); } catch { /* ignore */ }
  check("收到 ask 事件", Boolean(qid), qid);

  await Bun.sleep(300);
  const ir = await fetch(`${base}/api/interactions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID }),
  });
  const ij = (await ir.json()) as { ok?: boolean; items?: Array<Record<string, unknown>> };
  const hit = (ij.items ?? []).find((x) => x["qid"] === qid && x["kind"] === "ask");
  check("断线后 interactions 仍能取回提问卡", ij.ok === true && Boolean(hit), JSON.stringify(ij));

  const ans = await fetch(`${base}/api/agent/answer`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ qid, answers: ["A"] }),
  });
  const ansJson = (await ans.json()) as { ok?: boolean };
  check("回答提交成功", ansJson.ok === true, JSON.stringify(ansJson));

  const deadline = Date.now() + 30_000;
  let streaming = true;
  while (Date.now() < deadline) {
    const st = await fetch(`${base}/api/state`, {
      headers: { "X-Auth-Token": TOKEN },
    });
    const sj = (await st.json()) as { streaming?: string[] };
    streaming = (sj.streaming ?? []).includes(SID);
    if (!streaming) break;
    await Bun.sleep(300);
  }
  check("回答后任务正常收尾（streaming 清空）", streaming === false);

  if (failures.length) {
    console.log("FAIL ask-recover-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   ask-recover-flow");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try { proc.kill(); } catch { /* ignore */ }
  try { stub.stop(true); } catch { /* ignore */ }
  try { if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
