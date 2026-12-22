/**
 * 本地备份列表 / 校验 / 从本地恢复（L2）集成验证。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/backup-restore-local.ts
 */
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "backup-restore-local-token";
const SID = "s_local_restore";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-backup-restore-local-"));
const dataDir = resolve(tmpRoot, "data");
const backupsDir = resolve(dataDir, "backups");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "notes"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

const noteFile = resolve(dataDir, "notes", "local-restore.md");
write("config.json", {
  chat_context_limit: 128000, hybrid_mode: "off", backup_auto_enabled: false,
  backup_auto_keep_recent: 2, backup_auto_keep_daily: 2, backup_auto_keep_weekly: 1,
});
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: SID, order: [SID], deleted: [], saved_at: 1 });
write("session_store/" + SID + ".json", {
  saved_at: 1,
  session: {
    id: SID, title: "本地恢复测试", updated_at: 1,
    messages: [{ role: "user", content: "hi" }], memory: { nodes: [], edges: [] },
    kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
  },
});
writeFileSync(noteFile, "# local original\n", "utf8");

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
async function post(base: string, path: string, body: Dict, headers: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN, ...headers } as Record<string, string>,
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // 1) 创建手动本地备份并出现在列表中
  const manual = await post(base, "/api/backup/local", {});
  const name = String(manual["name"] ?? "");
  const list1 = await post(base, "/api/backup/list", {});
  const items1 = Array.isArray(list1["items"]) ? list1["items"] as Dict[] : [];
  const item = items1.find((x) => String(x["name"]) === name);
  check("本地备份列表包含手动备份", manual["ok"] === true && !!item
    && item?.["kind"] === "manual" && Number(item?.["size"]) > 0
    && Number(list1["total_bytes"]) > 0, JSON.stringify({ name, items: items1 }));

  // 2) 校验有效备份 / 损坏备份
  const verify = await post(base, "/api/backup/verify", { name });
  const summary = (verify["summary"] as Dict) ?? {};
  check("校验有效本地备份", verify["ok"] === true && Number(verify["files"]) > 0
    && Number(summary["notes"]) === 1, JSON.stringify(verify));
  mkdirSync(backupsDir, { recursive: true });
  writeFileSync(resolve(backupsDir, "bad.zip"), "not a zip", "utf8");
  const badVerify = await post(base, "/api/backup/verify", { name: "bad.zip" });
  check("校验损坏备份失败", badVerify["__status"] === 400 && badVerify["ok"] === false
    && Boolean(badVerify["error"]), JSON.stringify(badVerify));

  // 3) 修改数据后从本地备份恢复（必须先确认 + 自动生成 pre-restore 安全备份）
  writeFileSync(noteFile, "# local modified\n", "utf8");
  const noConfirm = await post(base, "/api/backup/restore-local", { name });
  check("本地恢复需要确认标记", noConfirm["__status"] === 400 && noConfirm["ok"] === false
    && String(noConfirm["error"] ?? "").includes("确认"), JSON.stringify(noConfirm));
  const restore = await post(base, "/api/backup/restore-local", { name }, { "X-Backup-Confirm": "yes" });
  const restoredText = readFileSync(noteFile, "utf8");
  const safety = String(restore["safety"] ?? "");
  check("从本地备份恢复成功", restore["ok"] === true && restoredText === "# local original\n"
    && safety.includes("pre-restore-") && existsSync(safety), JSON.stringify({ restore, restoredText, safety }));

  // 4) 恢复后列表含 pre-restore，且状态基线重置
  const list2 = await post(base, "/api/backup/list", {});
  const kinds2 = (Array.isArray(list2["items"]) ? list2["items"] as Dict[] : []).map((x) => String(x["kind"]));
  check("恢复后生成 pre-restore 备份", kinds2.includes("pre-restore") && kinds2.includes("manual"),
    JSON.stringify(kinds2));
  const st = await post(base, "/api/backup/auto/status", {});
  const state = (st["state"] as Dict) ?? {};
  check("状态接口可读", st["ok"] === true && state["last_kind"] === "restore"
    && Array.isArray(st["backups"]) && (st["backups"] as unknown[]).length >= 2,
  JSON.stringify({ settings: st["settings"], state }));

  // 5) 非法文件名被拒绝
  const badName = await post(base, "/api/backup/restore-local", { name: "../evil.zip" }, { "X-Backup-Confirm": "yes" });
  check("非法备份名被拒绝", badName["__status"] === 400 && badName["ok"] === false, JSON.stringify(badName));

  // 6) 强制自动备份进入列表（auto 类型）
  const auto = await post(base, "/api/backup/auto/run", { force: true });
  const autoName = String(auto["name"] ?? "");
  const list3 = await post(base, "/api/backup/list", {});
  const autoItem = (Array.isArray(list3["items"]) ? list3["items"] as Dict[] : [])
    .find((x) => String(x["name"]) === autoName);
  check("强制自动备份可生成并被列表识别", auto["ok"] === true && autoName.startsWith("auto-backup-")
    && autoItem?.["kind"] === "auto", JSON.stringify({ auto, autoItem }));
  const files = readdirSync(backupsDir);
  check("备份目录文件齐全", files.includes(name) && files.some((n) => n.startsWith("pre-restore-"))
    && files.includes(autoName), JSON.stringify(files));

  if (failures.length) {
    console.log("FAIL backup-restore-local");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   backup-restore-local");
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
