/**
 * 会话批量操作验证（TS 单侧）：
 * /api/session/pin 的 ids 批量置顶、/api/session/delete 的 ids 批量删除与边界保护。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/session-batch.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "session-batch-token";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-session-batch-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

const ids = ["s_a", "s_b", "s_c"];
for (const id of ids) {
  write("session_store/" + id + ".json", {
    saved_at: 1,
    session: {
      id,
      title: "标题 " + id,
      updated_at: 1,
      messages: [{ role: "user", content: "hi " + id }],
    },
  });
}
write("config.json", { chat_context_limit: 128000, hybrid_mode: "off" });
write("user_profile.json", { rules: [] });
write("sessions/index.json", {
  current: "s_a", order: ids.slice(), deleted: [], saved_at: 1,
});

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

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function payloadOf(r: Dict): { current: string; sessions: Dict[] } {
  const p = r["sessions"] && typeof r["sessions"] === "object"
    ? r["sessions"] as Dict : {};
  return {
    current: String(p["current"] ?? ""),
    sessions: Array.isArray(p["sessions"]) ? p["sessions"] as Dict[] : [],
  };
}

function pinnedMap(r: Dict): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const s of payloadOf(r).sessions) out[String(s["id"])] = Boolean(s["pinned"]);
  return out;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // 批量置顶
  const pin = await post(base, "/api/session/pin", { ids: ["s_a", "s_c"], pinned: true });
  const pm = pinnedMap(pin);
  check("批量置顶", pin["ok"] === true && pm["s_a"] === true && pm["s_c"] === true
    && pm["s_b"] === false, JSON.stringify({ status: pin["__status"], pm }));

  // 批量取消置顶
  const unpin = await post(base, "/api/session/pin", { ids: ["s_a", "s_c"], pinned: false });
  const um = pinnedMap(unpin);
  check("批量取消置顶", unpin["ok"] === true && um["s_a"] === false && um["s_c"] === false,
    JSON.stringify({ status: unpin["__status"], um }));

  // 空 ids 报错
  const emptyPin = await post(base, "/api/session/pin", { ids: [], pinned: true });
  check("空 ids 置顶报错", emptyPin["__status"] === 400 && emptyPin["ok"] === false,
    JSON.stringify(emptyPin));

  // 批量删除两个会话
  const del = await post(base, "/api/session/delete", { ids: ["s_b", "s_c"] });
  const delPayload = payloadOf(del);
  const remain = delPayload.sessions.map((s) => String(s["id"]));
  check("批量删除", del["ok"] === true && remain.length === 1 && remain[0] === "s_a",
    JSON.stringify({ status: del["__status"], remain }));
  check("批量删除保持当前会话有效", delPayload.current === "s_a",
    JSON.stringify(delPayload));

  // 不允许删光
  const all = await post(base, "/api/session/delete", { ids: ["s_a"] });
  check("至少保留一个会话", all["__status"] === 400 && all["ok"] === false
    && String(all["error"] ?? "").includes("至少保留一个"), JSON.stringify(all));

  // 不存在的 id 报错
  const missing = await post(base, "/api/session/delete", { ids: ["nope"] });
  check("删除不存在会话报错", missing["__status"] === 400 && missing["ok"] === false,
    JSON.stringify(missing));

  if (failures.length) {
    console.log("FAIL session-batch");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   session-batch");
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
