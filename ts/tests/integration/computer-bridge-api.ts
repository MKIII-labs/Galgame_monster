/**
 * 扩展桥接口验证（TS 单侧）：?k= 鉴权、chrome-extension 来源放行、心跳/轮询/结果。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/computer-bridge-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "bridge-main-token";
const BRIDGE_KEY = "bridge-test-key";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-bridge-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  computer_bridge_key: BRIDGE_KEY,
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

async function req(
  base: string, path: string, opts: { method?: string; body?: Dict; origin?: string } = {},
): Promise<Dict> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.origin) headers["Origin"] = opts.origin;
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const mainPort = await waitPort();
  const base = `http://127.0.0.1:${mainPort}`;

  const st = await req(base, `/api/computer/bridge/status?k=${BRIDGE_KEY}`, {
    origin: "chrome-extension://abcdef",
  });
  const pairing = String(st["pairing"] ?? "");
  check("扩展来源 + key 放行", st["__status"] === 200 && st["ok"] === true
    && st["connected"] === false && pairing.startsWith(`http://127.0.0.1:${mainPort}#`)
    && pairing.endsWith(`#${BRIDGE_KEY}`), JSON.stringify(st).slice(0, 300));

  const denied = await req(base, "/api/computer/bridge/status?k=wrong-key");
  check("错误 key 403", denied["__status"] === 403
    && denied["error"] === "unauthorized", JSON.stringify(denied));

  const noKey = await req(base, "/api/computer/bridge/hello", {
    method: "POST", body: { url: "https://a", title: "T", attached: true },
  });
  check("缺 key 403", noKey["__status"] === 403, JSON.stringify(noKey));

  const hello = await req(base, `/api/computer/bridge/hello?k=${BRIDGE_KEY}`, {
    method: "POST",
    body: { url: "https://example.com", title: "示例", attached: true },
  });
  check("心跳", hello["ok"] === true && hello["server"] === "galgame-monster",
    JSON.stringify(hello));

  const st2 = await req(base, `/api/computer/bridge/status?k=${BRIDGE_KEY}`);
  check("心跳后已连接", st2["connected"] === true
    && st2["url"] === "https://example.com" && st2["title"] === "示例"
    && st2["attached"] === true, JSON.stringify(st2));

  const polled = await req(base, `/api/computer/bridge/poll?k=${BRIDGE_KEY}&wait=0`);
  check("空轮询", polled["__status"] === 200 && polled["op"] === "",
    JSON.stringify(polled));

  const badResult = await req(base, `/api/computer/bridge/result?k=${BRIDGE_KEY}`, {
    method: "POST", body: { id: "r_nope", ok: true },
  });
  check("未知请求结果", badResult["__status"] === 200 && badResult["ok"] === false,
    JSON.stringify(badResult));

  const event = await req(base, `/api/computer/bridge/event?k=${BRIDGE_KEY}`, {
    method: "POST", body: { method: "Page.loadEventFired", params: { a: 1 } },
  });
  check("上报事件", event["ok"] === true, JSON.stringify(event));

  if (failures.length) {
    console.log("FAIL computer-bridge-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   computer-bridge-api");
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
