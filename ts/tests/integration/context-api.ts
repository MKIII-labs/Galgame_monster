/**
 * /api/context/compress / summary / restore 的端到端验证（TS 单侧）。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/context-api.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

const TOKEN = "context-api-token";
const S_LONG = "s_ctx_long";
const S_SHORT = "s_ctx_short";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-context-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

function history(count: number): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `${i}:` + "x".repeat(400),
    });
  }
  return out;
}

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (body["stream"] === false) {
      return Response.json({
        choices: [{
          message: {
            role: "assistant",
            content: "【摘要】\n## 主要请求与意图\n- ok\n\n【记忆要点】\n- 记住 C",
          },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 },
      });
    }
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
  },
});

const config = {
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
  token_profile: "quality",
  compress_keep_ratio: 0.1,
  compress_summary_tokens: 512,
};
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: S_LONG, order: [S_LONG, S_SHORT], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);

function writeSession(sid: string, messages: Array<Record<string, unknown>>): void {
  writeFileSync(
    resolve(dataDir, "session_store", `${sid}.json`),
    JSON.stringify({
      saved_at: 1,
      session: {
        id: sid, title: "t", updated_at: 1, messages,
        use_memory: false, use_profile: false, scene: "general",
        agent_enabled: false, approval_mode: "ai",
      },
    }, null, 2),
    "utf8",
  );
}
writeSession(S_LONG, history(16));
writeSession(S_SHORT, history(3));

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

async function post(base: string, path: string, body: Record<string, unknown>): Promise<{
  status: number;
  json: Record<string, unknown>;
}> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

function diskSession(sid: string): Record<string, unknown> {
  const p = resolve(dataDir, "session_store", `${sid}.json`);
  const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  return (raw["session"] ?? {}) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // 1) 手动压缩
  const c1 = await post(base, "/api/context/compress", { session_id: S_LONG });
  check("压缩 ok", c1.json["ok"] === true, JSON.stringify(c1.json["message"]));
  check("压缩提示", String(c1.json["message"]).includes("已压缩较早的历史对话"));
  const slim = (c1.json["sessions"] ?? {}) as Record<string, unknown>;
  check("返回 sessions/context", Array.isArray(slim["sessions"]) && Boolean(c1.json["context"]),
    JSON.stringify(Object.keys(c1.json)));
  const disk1 = diskSession(S_LONG);
  check("摘要已落盘", String(disk1["summary"] ?? "").includes("主要请求与意图"),
    JSON.stringify(disk1["summary"]));
  check("压缩点 > 0", Number(disk1["summary_upto"] ?? 0) > 0, String(disk1["summary_upto"]));

  // 2) 压缩详情
  const c2 = await post(base, "/api/context/summary", { session_id: S_LONG });
  check("summary ok", c2.json["ok"] === true);
  check("summary 内容", String(c2.json["summary"] ?? "").includes("主要请求与意图"));
  check("summary busy=false", c2.json["busy"] === false);
  check("summary 字段", Number(c2.json["upto"] ?? 0) > 0
    && Number(c2.json["total"] ?? 0) === 16
    && Number(c2.json["remaining"] ?? -1) === 16 - Number(c2.json["upto"]),
  JSON.stringify({ upto: c2.json["upto"], total: c2.json["total"] }));
  check("summary 带 context", Boolean(c2.json["context"]));

  // 3) 撤销压缩
  const c3 = await post(base, "/api/context/restore", { session_id: S_LONG });
  check("restore ok", c3.json["ok"] === true && Number(c3.json["restored"]) > 0,
    JSON.stringify(c3.json));
  const disk3 = diskSession(S_LONG);
  check("摘要已清空", !disk3["summary"] && Number(disk3["summary_upto"] ?? 0) === 0,
    JSON.stringify({ s: disk3["summary"], u: disk3["summary_upto"] }));

  // 4) 历史太少
  const c4 = await post(base, "/api/context/compress", { session_id: S_SHORT });
  check("太少不压缩", c4.json["ok"] === false
    && String(c4.json["message"]).includes("可压缩的历史太少"), JSON.stringify(c4.json["message"]));

  // 5) 会话不存在
  const c5 = await post(base, "/api/context/compress", { session_id: "s_missing" });
  check("404", c5.status === 404 && c5.json["ok"] === false, String(c5.status));

  // 6) 没有可恢复记录
  const c6 = await post(base, "/api/context/restore", { session_id: S_SHORT });
  check("无可恢复", c6.json["ok"] === false
    && String(c6.json["message"]).includes("没有可恢复的压缩记录"), JSON.stringify(c6.json));

  if (failures.length) {
    console.log("FAIL context-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   context-api");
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
