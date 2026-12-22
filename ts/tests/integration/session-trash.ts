/**
 * 会话软删除（回收站）验证（TS 单侧，临时数据目录）：
 * 当前会话删除确认守卫 / 删除移入回收站（含 uploads） / 列表 / 恢复 / 过期清理。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/session-trash.ts
 */
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "session-trash-token";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-session-trash-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}
function writeText(rel: string, text: string): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text, "utf8");
}

const ids = ["s_a", "s_b", "s_c"];
for (const id of ids) {
  write("session_store/" + id + ".json", {
    saved_at: 1,
    session: {
      id, title: "会话 " + id, updated_at: 1,
      messages: [{ role: "user", content: "hi " + id }],
    },
  });
  write("sessions/" + id + "/events.jsonl", {
    ts: 1790000000, seq: 1, type: "message/append", index: 0,
    message: { role: "user", content: "hi " + id },
  });
  writeText("uploads/" + id + "/note.txt", "upload-" + id);
}
write("config.json", { chat_context_limit: 128000, hybrid_mode: "off", backup_trash_days: 7 });
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: "s_a", order: ids.slice(), deleted: [], saved_at: 1 });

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
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}
function payloadOf(r: Dict): { current: string; sessions: Dict[] } {
  const p = r["sessions"] && typeof r["sessions"] === "object" ? r["sessions"] as Dict : {};
  return {
    current: String(p["current"] ?? ""),
    sessions: Array.isArray(p["sessions"]) ? p["sessions"] as Dict[] : [],
  };
}
function readIndex(): Dict {
  try { return JSON.parse(readFileSync(resolve(dataDir, "sessions", "index.json"), "utf8")) as Dict; }
  catch { return {}; }
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // 1) 删除当前会话不带 confirm_current 必须被守卫拒绝
  const guard1 = await post(base, "/api/session/delete", { id: "s_a" });
  check("单删当前会话守卫", guard1["__status"] === 400 && guard1["ok"] === false
    && String(guard1["error"] ?? "").includes("confirm_current")
    && existsSync(resolve(dataDir, "session_store", "s_a.json")), JSON.stringify(guard1));

  const guard2 = await post(base, "/api/session/delete", { ids: ["s_a"] });
  check("批删当前会话守卫", guard2["__status"] === 400 && guard2["ok"] === false
    && String(guard2["error"] ?? "").includes("confirm_current")
    && existsSync(resolve(dataDir, "session_store", "s_a.json")), JSON.stringify(guard2));

  // 2) 删除非当前会话（批量）：移入回收站，原文件消失但回收站有完整产物
  const del = await post(base, "/api/session/delete", { ids: ["s_b", "s_c"] });
  const dp = payloadOf(del);
  check("批量删除移入回收站", del["ok"] === true && dp.sessions.length === 1
    && dp.current === "s_a", JSON.stringify(del));
  const trashedStore = !existsSync(resolve(dataDir, "session_store", "s_b.json"))
    && !existsSync(resolve(dataDir, "uploads", "s_b", "note.txt"))
    && !existsSync(resolve(dataDir, "sessions", "s_b"));
  check("回收站移走原产物", trashedStore);
  const list1 = await post(base, "/api/session/trash/list", {});
  const items1 = Array.isArray(list1["items"]) ? list1["items"] as Dict[] : [];
  const slotB = items1.find((x) => String(x["sid"]) === "s_b");
  check("回收站列表包含已删会话", list1["ok"] === true && items1.length === 2 && !!slotB
    && String(slotB?.["title"]) === "会话 s_b" && Number(slotB?.["order_index"]) === 1,
  JSON.stringify({ n: items1.length, slotB }));
  const slotDir = resolve(dataDir, "trash", "sessions", String(slotB?.["slot"] ?? ""));
  check("回收站槽位含 store/events/uploads", existsSync(resolve(slotDir, "session_store", "s_b.json"))
    && existsSync(resolve(slotDir, "sessions", "s_b", "events.jsonl"))
    && existsSync(resolve(slotDir, "uploads", "s_b", "note.txt"))
    && existsSync(resolve(slotDir, "meta.json")));

  // 3) 恢复 s_b：文件与索引顺序还原，会话列表出现
  const restore = await post(base, "/api/session/trash/restore", { slot: String(slotB?.["slot"] ?? "") });
  const rp = payloadOf(restore);
  check("从回收站恢复会话", restore["ok"] === true && rp.sessions.some((s) => String(s["id"]) === "s_b")
    && existsSync(resolve(dataDir, "session_store", "s_b.json"))
    && existsSync(resolve(dataDir, "uploads", "s_b", "note.txt"))
    && existsSync(resolve(dataDir, "sessions", "s_b", "events.jsonl")), JSON.stringify(restore));
  const idx1 = readIndex();
  const order1 = Array.isArray(idx1["order"]) ? (idx1["order"] as unknown[]).map(String) : [];
  const deleted1 = Array.isArray(idx1["deleted"]) ? (idx1["deleted"] as unknown[]).map(String) : [];
  check("恢复后索引顺序与墓碑", order1.includes("s_b") && !deleted1.includes("s_b")
    && order1.indexOf("s_b") === 1, JSON.stringify({ order1, deleted1 }));
  check("恢复后回收站槽位清理", !existsSync(slotDir));

  // 4) 恢复不存在的槽位报错
  const bad = await post(base, "/api/session/trash/restore", { slot: "no-such-slot" });
  check("恢复不存在条目报错", bad["__status"] === 400 && bad["ok"] === false, JSON.stringify(bad));

  // 5) 清空回收站需要确认；确认后物理清理
  const purgeGuard = await post(base, "/api/session/trash/purge", { days: 0 });
  check("清理回收站需要确认", purgeGuard["__status"] === 400 && purgeGuard["ok"] === false,
    JSON.stringify(purgeGuard));
  await new Promise((r) => setTimeout(r, 30));
  const purge = await post(base, "/api/session/trash/purge", { confirm: "purge", days: 0 });
  check("清空回收站", purge["ok"] === true && Number(purge["removed"]) === 1
    && Number(purge["remaining"]) === 0 && purge["__status"] === 200, JSON.stringify(purge));
  const list2 = await post(base, "/api/session/trash/list", {});
  check("清空后列表为空", Array.isArray(list2["items"]) && (list2["items"] as unknown[]).length === 0,
    JSON.stringify(list2));

  // 6) 删当前会话带确认可执行并切换 current
  const delCur = await post(base, "/api/session/delete", { id: "s_a", confirm_current: "yes" });
  const cp = payloadOf(delCur);
  check("带确认删除当前会话", delCur["ok"] === true && cp.current === "s_b"
    && existsSync(resolve(dataDir, "trash", "sessions")), JSON.stringify(delCur));

  if (failures.length) {
    console.log("FAIL session-trash");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   session-trash");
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
