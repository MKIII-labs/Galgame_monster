/**
 * 全量备份接口验证（TS 单侧）：/api/backup/{export,preflight,preflight/job,preflight/status,restore}。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/backup-api.ts
 */
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "backup-api-token";
const SID = "s_backup";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-backup-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "notes"), { recursive: true });
mkdirSync(resolve(dataDir, "knowledge"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

write("config.json", { theme: "light", chat_context_limit: 128000 });
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: SID, order: [SID], deleted: [], saved_at: 1 });
write("session_store/" + SID + ".json", {
  saved_at: 1,
  session: {
    id: SID, title: "备份前", updated_at: 1,
    messages: [{ role: "user", content: "hi" }],
    memory: { nodes: [], edges: [] },
    kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
  },
});
write("knowledge/index.json", { kbs: [{ id: "kb_x", name: "测试库", nodes: [], edges: [] }] });
writeFileSync(resolve(dataDir, "notes", "备份笔记.md"), "内容", "utf8");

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

async function post(base: string, path: string, body: unknown, headers: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN, ...headers } as Record<string, string>,
    body: (typeof body === "string" || body instanceof Uint8Array
      ? body : JSON.stringify(body)) as unknown as string,
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- 导出 ----
  const exp = await fetch(`${base}/api/backup/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: "{}",
    signal: AbortSignal.timeout(60_000),
  });
  const zip = new Uint8Array(await exp.arrayBuffer());
  const cd = exp.headers.get("content-disposition") ?? "";
  check("导出 ZIP", exp.status === 200
    && exp.headers.get("content-type") === "application/zip"
    && /galgame-backup-\d{8}-\d{6}\.zip/.test(cd)
    && zip.length > 100 && zip[0] === 0x50 && zip[1] === 0x4b,
    JSON.stringify({ status: exp.status, cd, len: zip.length }));

  // ---- 同步预检 ----
  const pf = await post(base, "/api/backup/preflight", zip, {
    "Content-Type": "application/octet-stream",
  });
  const summary = (pf["summary"] as Dict) ?? {};
  check("预检通过", pf["ok"] === true && summary["sessions"] === 1
    && summary["knowledge"] === 1 && summary["notes"] === 1
    && summary["tasks"] === 0 && Number(pf["files"] ?? 0) > 0, JSON.stringify(pf));

  const bad = await post(base, "/api/backup/preflight", new Uint8Array([104, 105]), {
    "Content-Type": "application/octet-stream",
  });
  check("非法 ZIP 400", bad["__status"] === 400
    && String(bad["error"]).startsWith("不是有效的 ZIP 备份"), JSON.stringify(bad));

  // ---- 后台预检 ----
  const job = await post(base, "/api/backup/preflight/job", zip, {
    "Content-Type": "application/octet-stream",
  });
  check("创建预检任务", job["ok"] === true && Boolean(job["id"])
    && job["bytes"] === zip.length, JSON.stringify(job));
  const st = await post(base, "/api/backup/preflight/status", { id: job["id"] });
  const stResult = (st["result"] as Dict) ?? {};
  check("预检任务完成", st["ok"] === true && st["state"] === "done"
    && st["pct"] === 100 && ((stResult["summary"] as Dict)?.["sessions"]) === 1,
    JSON.stringify(st));
  const miss = await post(base, "/api/backup/preflight/status", { id: "nope" });
  check("预检任务不存在 404", miss["__status"] === 404, JSON.stringify(miss));

  // ---- 恢复 ----
  const noConfirm = await post(base, "/api/backup/restore", zip, {
    "Content-Type": "application/octet-stream",
  });
  check("恢复缺确认 400", noConfirm["__status"] === 400
    && noConfirm["error"] === "缺少确认标记", JSON.stringify(noConfirm));

  writeFileSync(resolve(dataDir, "notes", "备份笔记.md"), "改坏了", "utf8");
  const renamed = await post(base, "/api/session/rename", { id: SID, title: "改坏了" });
  check("会话已改名", renamed["ok"] === true, JSON.stringify(renamed));
  const themed = await post(base, "/api/config", { theme: "dark" });
  check("配置已改动", themed["ok"] === true, JSON.stringify(themed));

  const rb = await post(base, "/api/backup/restore", zip, {
    "Content-Type": "application/octet-stream",
    "X-Backup-Confirm": "yes",
  });
  const safety = String(rb["safety"] ?? "");
  check("恢复成功", rb["ok"] === true && safety.includes("backups")
    && safety.includes("pre-restore-") && existsSync(safety), JSON.stringify(rb));
  check("笔记已恢复", readFileSync(resolve(dataDir, "notes", "备份笔记.md"), "utf8") === "内容");
  const storeFile = resolve(dataDir, "session_store", SID + ".json");
  const restored = JSON.parse(readFileSync(storeFile, "utf8")) as Dict;
  check("会话已恢复", (restored["session"] as Dict)?.["title"] === "备份前",
    JSON.stringify((restored["session"] as Dict)?.["title"]));
  // 原子替换不应留下 .old-restore / .restore.tmp / .restore.bak
  const leftovers = readdirSync(dataDir).filter((n) =>
    n.includes(".old-restore") || n.includes(".restore.tmp") || n.includes(".restore.bak"));
  check("恢复无临时残留", leftovers.length === 0, JSON.stringify(leftovers));
  const cfg = JSON.parse(readFileSync(resolve(dataDir, "config.json"), "utf8")) as Dict;
  check("配置不参与备份", cfg["theme"] === "dark", String(cfg["theme"]));
  check("安全备份存在", existsSync(resolve(dataDir, "backups")), "backups/");

  if (failures.length) {
    console.log("FAIL backup-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   backup-api");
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
