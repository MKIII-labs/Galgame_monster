/**
 * /api/pending 与 /api/events 端到端验证（TS 单侧）：
 * 常驻 SSE 连上先发 connected + 待办快照，心跳不崩；/api/pending 返回空表。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/events-flow.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "events-flow-token";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-events-flow-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000, hybrid_mode: "off",
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");
writeFileSync(resolve(dataDir, "sessions", "index.json"), JSON.stringify({
  current: "", order: [], deleted: [], saved_at: 1,
}), "utf8");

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

  const pending = await fetch(`${base}/api/pending`, {
    headers: { "X-Auth-Token": TOKEN },
    signal: AbortSignal.timeout(15_000),
  });
  const pdata = await pending.json() as Dict;
  check("pending 200", pending.status === 200, String(pending.status));
  check("pending 为空", pdata["ok"] === true
    && JSON.stringify(pdata["pending"]) === "{}", JSON.stringify(pdata));

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20_000);
  const res = await fetch(`${base}/api/events`, {
    headers: { "X-Auth-Token": TOKEN },
    signal: ac.signal,
  });
  check("events 200", res.status === 200, String(res.status));
  check("SSE 头", String(res.headers.get("Content-Type")).includes("text/event-stream"),
    String(res.headers.get("Content-Type")));
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      Bun.sleep(1_000).then(() => ({ done: false, value: new Uint8Array() } as const)),
    ]);
    if (chunk.done) break;
    if (chunk.value && chunk.value.length) buf += dec.decode(chunk.value, { stream: true });
    if (buf.includes("session_pending_snapshot")) break;
  }
  clearTimeout(timer);
  ac.abort();
  try {
    await reader.cancel();
  } catch {
    /* ignore */
  }
  check("连接后有 connected 注释", buf.includes(": connected"), buf.slice(0, 200));
  check("连接后有待办快照", buf.includes("session_pending_snapshot") && buf.includes('"pending":{}'),
    buf.slice(0, 400));

  if (failures.length) {
    console.log("FAIL events-flow");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   events-flow");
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
