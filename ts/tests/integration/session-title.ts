/**
 * 会话自动标题端到端验证（TS 单侧）：
 * 首轮回复落库后后台生成标题、推 session_title 事件、不重复生成、手动改名不被覆盖。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/session-title.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "session-title-token";
const SID = "s_session_title";
const SID2 = "s_session_title_manual";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-session-title-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

let titleCalls = 0;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as Dict;
    const msgs = Array.isArray(body["messages"]) ? (body["messages"] as Dict[]) : [];
    const isTitle = msgs.some((m) => String(m["content"] ?? "").includes("会话标题生成器"));
    if (isTitle) {
      titleCalls += 1;
      return Response.json({
        choices: [{
          message: { role: "assistant", content: "标题：「傅里叶变换讲解」。" },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
      });
    }
    const chunks = [
      'data: {"choices":[{"delta":{"content":"这是关于傅里叶变换的简要回答。"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":8,"total_tokens":28}}\n\n',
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
  session_memory_enabled: false,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID, SID2], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);
for (const sid of [SID, SID2]) {
  writeFileSync(
    resolve(dataDir, "session_store", `${sid}.json`),
    JSON.stringify({
      saved_at: 1,
      session: {
        id: sid,
        title: "新对话",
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
}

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

async function post(base: string, path: string, body: Dict): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
}

async function sendChat(base: string, sid: string, content: string): Promise<boolean> {
  const res = await post(base, "/api/chat", { session_id: sid, content });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let sawDone = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    if (buf.includes('"type":"done"')) { sawDone = true; break; }
  }
  try { await reader.cancel(); } catch { /* ignore */ }
  return sawDone;
}

function readStore(sid: string): Dict {
  const raw = JSON.parse(readFileSync(resolve(dataDir, "session_store", `${sid}.json`), "utf8")) as Dict;
  return (raw["session"] as Dict) ?? {};
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // 先连常驻事件流，再发聊天；避免 session_title 在连接前推送而丢失
  const ac = new AbortController();
  const evRes = await fetch(`${base}/api/events`, {
    headers: { "X-Auth-Token": TOKEN },
    signal: ac.signal,
  });
  const evReader = evRes.body!.getReader();
  const dec = new TextDecoder();
  let evBuf = "";
  async function readEventUntil(match: (buf: string) => boolean, ms = 8_000): Promise<string> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (match(evBuf)) return evBuf;
      const chunk = await Promise.race([
        evReader.read(),
        Bun.sleep(200).then(() => ({ done: false, value: new Uint8Array() } as const)),
      ]);
      if (chunk.done) break;
      if (chunk.value && chunk.value.length) evBuf += dec.decode(chunk.value, { stream: true });
    }
    return evBuf;
  }
  await readEventUntil((b) => b.includes("session_pending_snapshot"), 6_000);

  // 1) 首轮对话 → 后台生成标题并推事件
  const ok1 = await sendChat(base, SID, "帮我解释一下傅里叶变换");
  check("首轮聊天正常结束", ok1);
  const afterEvent = await readEventUntil((b) => b.includes('"type":"session_title"'), 8_000);
  const titleEvLine = afterEvent.split(/\r?\n/).find((l) =>
    l.startsWith("data: ") && l.includes('"type":"session_title"'));
  const titleEv = titleEvLine
    ? JSON.parse(titleEvLine.slice("data: ".length)) as Dict
    : null;
  check("推送 session_title 事件", !!titleEv && titleEv["sid"] === SID
    && titleEv["title"] === "傅里叶变换讲解", JSON.stringify(titleEv));
  check("标题模型只调用一次", titleCalls === 1, String(titleCalls));
  const s1 = readStore(SID);
  check("会话标题与 title_source 已落库",
    s1["title"] === "傅里叶变换讲解" && s1["title_source"] === "auto",
    JSON.stringify({ title: s1["title"], title_source: s1["title_source"] }));

  // 2) 同一会话再发一轮：标题已生成，不再调用标题模型也不覆盖
  const ok2 = await sendChat(base, SID, "再举一个例子");
  check("第二轮回话正常结束", ok2);
  await Bun.sleep(600);
  check("已有自动标题不重复生成", titleCalls === 1, String(titleCalls));
  check("标题保持不变", readStore(SID)["title"] === "傅里叶变换讲解");

  // 3) 用户手动改名后不再覆盖
  const renamed = await post(base, "/api/session/rename", { id: SID2, title: "我的手动标题" });
  check("手动改名接口成功", renamed.status === 200);
  const ok3 = await sendChat(base, SID2, "再来一个新会话");
  check("手动标题会话聊天正常结束", ok3);
  await Bun.sleep(800);
  check("手动改名后不再调用标题模型", titleCalls === 1, String(titleCalls));
  const s2 = readStore(SID2);
  check("手动标题未被覆盖",
    s2["title"] === "我的手动标题" && s2["title_source"] === "manual",
    JSON.stringify({ title: s2["title"], title_source: s2["title_source"] }));

  ac.abort();
  try { await evReader.cancel(); } catch { /* ignore */ }

  if (failures.length) {
    console.log("FAIL session-title");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   session-title");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try { proc.kill(); } catch { /* ignore */ }
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
