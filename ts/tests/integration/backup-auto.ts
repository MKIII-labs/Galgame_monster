/**
 * 自动备份（L1）集成验证：定时调度、变化检测、最小间隔、配置校验、
 * 手动备份更新基线、保留策略清理。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/backup-auto.ts
 */
import {
  mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "backup-auto-token";
const SID = "s_auto";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-backup-auto-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(dataDir, "notes"), { recursive: true });
const backupsDir = resolve(dataDir, "backups");

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

write("config.json", {
  chat_context_limit: 128000, hybrid_mode: "off",
  backup_auto_enabled: true, backup_auto_interval_hours: 0, backup_auto_min_interval_minutes: 0,
  backup_auto_idle_minutes: 0, backup_auto_keep_recent: 2, backup_auto_keep_daily: 1,
  backup_auto_keep_weekly: 1, backup_auto_max_gb: 1, backup_pre_restore_keep: 2, backup_trash_days: 1,
});
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: SID, order: [SID], deleted: [], saved_at: 1 });
write("session_store/" + SID + ".json", {
  saved_at: 1,
  session: {
    id: SID, title: "自动备份测试", updated_at: 1,
    messages: [{ role: "user", content: "hi" }], memory: { nodes: [], edges: [] },
    kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
  },
});
writeFileSync(resolve(dataDir, "notes", "auto.md"), "# auto\n", "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: {
    ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir,
    GM_BACKUP_AUTO_START_DELAY_MS: "150", GM_BACKUP_AUTO_TICK_MS: "250",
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
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}
function autoFiles(): string[] {
  try { return readdirSync(backupsDir).filter((n) => /^auto-backup-.*\.zip$/.test(n)); }
  catch { return []; }
}
async function waitFor(fn: () => boolean, ms = 15000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // 1) 定时调度自动生成第一份 auto-backup
  const autoRan = await waitFor(() => autoFiles().length >= 1);
  const st1 = await post(base, "/api/backup/auto/status", {});
  check("调度自动备份生成", autoRan && st1["ok"] === true
    && String((st1["state"] as Dict)?.["last_success_file"] ?? "").startsWith("auto-backup-"),
  JSON.stringify({ autoRan, autoFiles: autoFiles(), state: st1["state"] }));

  // 关闭定时调度，避免后续步骤与 250ms tick 竞争（/auto/run 仍可手动触发）
  const stopSched = await post(base, "/api/backup/auto/config", { backup_auto_enabled: false });
  check("关闭自动调度配置生效", stopSched["ok"] === true && stopSched["settings"] !== undefined
    && (stopSched["settings"] as Dict)["enabled"] === false, JSON.stringify(stopSched));

  // 2) 无变化时不重复备份
  const beforeCount = autoFiles().length;
  const unchanged = await post(base, "/api/backup/auto/run", {});
  check("无变化跳过自动备份", unchanged["ok"] === true && unchanged["skipped"] === "unchanged"
    && autoFiles().length === beforeCount, JSON.stringify(unchanged));

  // 3) 数据变化后可生成新 auto-backup
  writeFileSync(resolve(dataDir, "notes", "auto.md"), "# auto changed\n", "utf8");
  const forced = await post(base, "/api/backup/auto/run", {});
  const name2 = String(forced["name"] ?? "");
  check("有变化生成新自动备份", forced["ok"] === true && name2.startsWith("auto-backup-")
    && autoFiles().includes(name2) && autoFiles().length === beforeCount + 1,
  JSON.stringify(forced));

  // 4) 配置校验与保存
  const badCfg = await post(base, "/api/backup/auto/config", { backup_auto_keep_recent: 0 });
  check("非法配置被拒绝", badCfg["__status"] === 400 && badCfg["ok"] === false, JSON.stringify(badCfg));
  const goodCfg = await post(base, "/api/backup/auto/config", {
    backup_auto_keep_recent: 2, backup_auto_keep_daily: 1, backup_auto_keep_weekly: 1, backup_auto_idle_minutes: 5,
  });
  const gs = goodCfg["settings"] as Dict | undefined;
  check("配置保存生效", goodCfg["ok"] === true && Number(gs?.["keepRecent"]) === 2
    && Number(gs?.["idleMinutes"]) === 5, JSON.stringify(goodCfg));

  // 5) 手动备份更新基线（last_kind=manual），且不触发立即自动备份
  const manual = await post(base, "/api/backup/local", {});
  const st2 = await post(base, "/api/backup/auto/status", {});
  check("手动备份更新状态基线", manual["ok"] === true
    && String(manual["name"] ?? "").startsWith("galgame-backup-")
    && (st2["state"] as Dict)?.["last_kind"] === "manual"
    && (st2["state"] as Dict)?.["last_success_file"] === manual["name"], JSON.stringify({ manual, state: st2["state"] }));

  // 6) 保留策略：放入 4 个旧的伪自动备份，强制一次备份后应被清理
  mkdirSync(backupsDir, { recursive: true });
  const oldNames: string[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const n = `auto-backup-2026010${i}-010101.zip`;
    const p = resolve(backupsDir, n);
    writeFileSync(p, "PK\x03\x04fake", "utf8");
    const dt = new Date(2026, 0, i, 1, 1, 1);
    utimesSync(p, dt, dt);
    oldNames.push(n);
  }
  // 放宽 idle 以便 runAutoBackupNow 不受影响（它本身不检查 idle）
  writeFileSync(resolve(dataDir, "notes", "auto.md"), "# auto changed again\n", "utf8");
  const forced2 = await post(base, "/api/backup/auto/run", { force: true });
  const left = autoFiles();
  const oldLeft = oldNames.filter((n) => left.includes(n));
  check("旧自动备份按保留策略清理", forced2["ok"] === true && oldLeft.length === 0,
    JSON.stringify({ forced2, oldLeft, left }));

  if (failures.length) {
    console.log("FAIL backup-auto");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   backup-auto");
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
