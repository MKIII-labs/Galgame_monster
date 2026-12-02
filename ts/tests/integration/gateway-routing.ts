/**
 * 迁移网关路由验证（TS 单侧）：
 * - 所有请求（/api、/share）统一转发 TS；
 * - /api/* 只认 TS token，扩展桥除外；
 * - 未注册路由返回 404，不再回落 Python。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/gateway-routing.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-gw-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });

const tsHits: Array<{ path: string; body: string }> = [];
let lastTsHeaders: Record<string, string> = {};

const tsStub = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    lastTsHeaders = Object.fromEntries(req.headers);
    const body = req.method === "GET" ? "" : await req.text();
    tsHits.push({ path: url.pathname, body });
    if (url.pathname === "/api/unregistered") {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    if (url.pathname === "/api/business404") {
      return Response.json({ ok: false, error: "业务 404" }, { status: 404 });
    }
    if (url.pathname === "/api/boom") {
      return Response.json({ ok: false, error: "炸了" }, { status: 500 });
    }
    return Response.json({ from: "ts", path: url.pathname });
  },
});

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/gateway/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: {
    ...process.env,
    GM_GATEWAY_PORT: "0",
    GM_DATA_DIR: dataDir,
    GM_TS_PORT: String(tsStub.port),
    GM_TS_TOKEN: "ts-token",
  },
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
    const m = /\[gw\] serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`gateway 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function call(
  base: string, path: string,
  opts: { method?: string; body?: Dict; token?: string; headers?: Record<string, string> } = {},
): Promise<Dict> {
  const headers: Record<string, string> = {
    "X-Auth-Token": opts.token ?? "ts-token",
    ...(opts.headers ?? {}),
  };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? "POST",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function count(path: string): number {
  return tsHits.filter((h) => h.path === path).length;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  const migrated = await call(base, "/api/hall/stock/list", { body: {} });
  check("迁移路由走 TS", migrated["from"] === "ts"
    && migrated["__status"] === 200 && count("/api/hall/stock/list") === 1,
  JSON.stringify(migrated));

  const read = await call(base, "/api/hall/stock/list", { method: "GET" });
  check("GET 同样走 TS", read["from"] === "ts"
    && count("/api/hall/stock/list") === 2, JSON.stringify(read));

  const forwarded = await call(base, "/api/hall/stock/list", {
    body: {},
    headers: {
      "X-Stt-Sid": "sid-1",
      Range: "bytes=0-1",
      Origin: "http://127.0.0.1:1",
    },
  });
  check("转发端到端头并注入 TS token", forwarded["from"] === "ts"
    && lastTsHeaders["x-stt-sid"] === "sid-1"
    && lastTsHeaders["range"] === "bytes=0-1"
    && lastTsHeaders["origin"] === "http://127.0.0.1:1"
    && lastTsHeaders["host"] === new URL(base).host
    && lastTsHeaders["x-auth-token"] === "ts-token",
  JSON.stringify(lastTsHeaders));

  const chat = await call(base, "/api/chat", { body: { messages: [] } });
  check("聊天走 TS", chat["from"] === "ts"
    && count("/api/chat") === 1, JSON.stringify({ chat }));

  const rename = await call(base, "/api/session/rename", { body: { id: "s1" } });
  check("会话写走 TS", rename["from"] === "ts"
    && count("/api/session/rename") === 1, JSON.stringify(rename));

  const state = await call(base, "/api/state", { method: "GET" });
  check("会话状态走 TS", state["from"] === "ts"
    && count("/api/state") === 1, JSON.stringify(state));

  const messages = await call(base, "/api/session/messages", { body: { session_id: "s1" } });
  check("会话消息走 TS", messages["from"] === "ts"
    && count("/api/session/messages") === 1, JSON.stringify(messages));

  const compress = await call(base, "/api/context/compress", { body: { session_id: "s1" } });
  check("上下文压缩走 TS", compress["from"] === "ts"
    && count("/api/context/compress") === 1, JSON.stringify(compress));

  const workflow = await call(base, "/api/workflow/status", { body: { id: "w1" } });
  check("工作流走 TS", workflow["from"] === "ts"
    && count("/api/workflow/status") === 1, JSON.stringify(workflow));

  const stt = await call(base, "/api/stt/start", { body: {} });
  check("STT 走 TS", stt["from"] === "ts"
    && count("/api/stt/start") === 1, JSON.stringify(stt));

  const reparse = await call(base, "/api/attach/reparse", { body: { index: 0 } });
  check("附件重解析走 TS", reparse["from"] === "ts"
    && count("/api/attach/reparse") === 1, JSON.stringify(reparse));

  const bridge = await call(base, "/api/computer/bridge/status", { token: "", body: {} });
  check("扩展桥不需要网关 token", bridge["from"] === "ts"
    && bridge["__status"] === 200, JSON.stringify(bridge));

  const share = await call(base, "/share/abc", { method: "GET", token: "" });
  check("分享页不需要网关 token 且走 TS", share["from"] === "ts"
    && share["__status"] === 200, JSON.stringify(share));

  const preflight = await fetch(`${base}/api/computer/bridge/status`, {
    method: "OPTIONS",
    headers: { Origin: "chrome-extension://abc" },
  });
  check("扩展桥 OPTIONS 预检", preflight.status === 204
    && preflight.headers.get("access-control-allow-origin") === "chrome-extension://abc",
  String(preflight.status));

  const unknown = await call(base, "/api/unregistered", { body: { a: 1 } });
  check("未注册路由返回 404（不回落）", unknown["__status"] === 404
    && unknown["error"] === "not found"
    && count("/api/unregistered") === 1, JSON.stringify(unknown));

  const business = await call(base, "/api/business404", { body: {} });
  check("业务 404 原样返回", business["__status"] === 404
    && business["ok"] === false, JSON.stringify(business));

  const boom = await call(base, "/api/boom", { body: {} });
  check("TS 5xx 原样返回", boom["__status"] === 500, JSON.stringify(boom));

  const denied = await call(base, "/api/hall/stock/list", { body: {}, token: "bad" });
  check("错误 token 403", denied["__status"] === 403
    && denied["error"] === "unauthorized", JSON.stringify(denied));

  if (failures.length) {
    console.log("FAIL gateway-routing");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   gateway-routing");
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
    tsStub.stop(true);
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
