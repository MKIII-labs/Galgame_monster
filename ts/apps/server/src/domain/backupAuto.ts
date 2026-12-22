/**
 * 自动备份调度（L1）：空闲窗口 + 变化指纹 + 最小间隔 + 保留策略。
 *
 * 复用 domain/backup.ts 的全量 ZIP 打包；状态写入 data/backup-state.json；
 * 调度由 index.ts 启动（setInterval 检查），与手动备份/恢复共用互斥锁。
 */
import { createHash } from "node:crypto";
import {
  existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { loadConfig, saveConfig } from "./config.ts";
import {
  BACKUP_DIR_NAMES, BACKUP_FILE_NAMES, acquireBackupLock, backupLockOwnerName, createLocalBackup, isBackupBusy,
  localBackupDir, releaseBackupLock,
} from "./backup.ts";
import { backupKindFromName, planBackupRetention } from "./backupRetention.ts";
import type { BackupFileInfo, LocalBackupKind } from "./backupRetention.ts";
import { activeStreamCount } from "./chat/runtime.ts";
import { purgeSessionTrash } from "./sessionTrash.ts";

type Dict = Record<string, unknown>;
const STATE_FILE = resolve(DATA_DIR, "backup-state.json");
const GB = 1024 * 1024 * 1024;

export interface BackupSettings {
  enabled: boolean;
  intervalHours: number;
  minIntervalMinutes: number;
  idleMinutes: number;
  keepRecent: number;
  keepDaily: number;
  keepWeekly: number;
  maxBytes: number;
  keepPreRestore: number;
  trashDays: number;
}

export interface BackupState {
  schema: number;
  last_attempt_at: number;
  last_success_at: number;
  last_success_file: string;
  last_success_bytes: number;
  last_error: string;
  last_fingerprint: string;
  last_manual_at: number;
  last_kind: string;
  last_restore_at: number;
}

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function getBackupSettings(cfg: Dict = loadConfig()): BackupSettings {
  return {
    enabled: cfg["backup_auto_enabled"] !== false,
    intervalHours: clampNum(cfg["backup_auto_interval_hours"], 6, 0, 24 * 30),
    minIntervalMinutes: clampNum(cfg["backup_auto_min_interval_minutes"], 60, 0, 7 * 24 * 60),
    idleMinutes: clampNum(cfg["backup_auto_idle_minutes"], 10, 0, 24 * 60),
    keepRecent: Math.trunc(clampNum(cfg["backup_auto_keep_recent"], 6, 1, 100)),
    keepDaily: Math.trunc(clampNum(cfg["backup_auto_keep_daily"], 7, 1, 365)),
    keepWeekly: Math.trunc(clampNum(cfg["backup_auto_keep_weekly"], 4, 1, 260)),
    maxBytes: clampNum(cfg["backup_auto_max_gb"], 8, 0.01, 1024) * GB,
    keepPreRestore: Math.trunc(clampNum(cfg["backup_pre_restore_keep"], 3, 1, 100)),
    trashDays: clampNum(cfg["backup_trash_days"], 7, 0, 365),
  };
}

const NUMERIC_CFG: Record<string, [number, number]> = {
  backup_auto_interval_hours: [0, 24 * 30],
  backup_auto_min_interval_minutes: [0, 7 * 24 * 60],
  backup_auto_idle_minutes: [0, 24 * 60],
  backup_auto_keep_recent: [1, 100],
  backup_auto_keep_daily: [1, 365],
  backup_auto_keep_weekly: [1, 260],
  backup_auto_max_gb: [0.01, 1024],
  backup_pre_restore_keep: [1, 100],
  backup_trash_days: [0, 365],
};

/** 校验并保存自动备份配置（POST /api/backup/auto/config）。 */
export function saveBackupSettings(patch: unknown): { ok: boolean; error?: string; settings?: BackupSettings } {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return { ok: false, error: "配置格式错误" };
  const cfg = loadConfig();
  for (const [key, raw] of Object.entries(patch as Dict)) {
    if (key === "backup_auto_enabled") {
      if (typeof raw !== "boolean") return { ok: false, error: "backup_auto_enabled 必须是布尔值" };
      cfg[key] = raw;
      continue;
    }
    if (key === "backup_extra_dir") {
      cfg[key] = String(raw ?? "").trim();
      continue;
    }
    const range = NUMERIC_CFG[key];
    if (!range) continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < range[0] || n > range[1]) {
      return { ok: false, error: `${key} 必须在 ${range[0]}–${range[1]} 之间` };
    }
    cfg[key] = n;
  }
  try {
    saveConfig(cfg);
  } catch (e) {
    return { ok: false, error: String((e as Error).message || e) };
  }
  return { ok: true, settings: getBackupSettings(cfg) };
}

function emptyState(): BackupState {
  return {
    schema: 1, last_attempt_at: 0, last_success_at: 0, last_success_file: "", last_success_bytes: 0,
    last_error: "", last_fingerprint: "", last_manual_at: 0, last_kind: "", last_restore_at: 0,
  };
}
export function readBackupState(): BackupState {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyState();
    const row = raw as Dict;
    return {
      schema: Number(row["schema"]) || 1,
      last_attempt_at: Number(row["last_attempt_at"]) || 0,
      last_success_at: Number(row["last_success_at"]) || 0,
      last_success_file: String(row["last_success_file"] ?? ""),
      last_success_bytes: Number(row["last_success_bytes"]) || 0,
      last_error: String(row["last_error"] ?? ""),
      last_fingerprint: String(row["last_fingerprint"] ?? ""),
      last_manual_at: Number(row["last_manual_at"]) || 0,
      last_kind: String(row["last_kind"] ?? ""),
      last_restore_at: Number(row["last_restore_at"]) || 0,
    };
  } catch {
    return emptyState();
  }
}
function writeBackupState(state: BackupState): void {
  try {
    const tmp = STATE_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    try {
      renameSync(tmp, STATE_FILE);
    } catch {
      try { rmSync(STATE_FILE, { force: true }); } catch { /* ignore */ }
      renameSync(tmp, STATE_FILE);
    }
  } catch {
    /* 状态写失败不影响备份文件本身 */
  }
}

function walkFingerprint(dir: string, base: string, rows: string[], acc: { latest: number; bytes: number }): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "__pycache__" || name.endsWith(".tmp")) continue;
    const full = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) {
      walkFingerprint(full, base ? base + "/" + name : name, rows, acc);
    } else if (st.isFile()) {
      const rel = base ? base + "/" + name : name;
      const mtime = Math.trunc(st.mtimeMs);
      rows.push(`F\t${rel}\t${st.size}\t${mtime}`);
      if (mtime > acc.latest) acc.latest = mtime;
      acc.bytes += st.size;
    }
  }
}

/** 对备份范围内的用户数据做轻量指纹（路径 + 大小 + mtime）。 */
export function computeDataFingerprint(root: string = DATA_DIR):
  { digest: string; latest_mtime_ms: number; files: number; bytes: number } {
  const rows: string[] = [];
  const acc = { latest: 0, bytes: 0 };
  const files = [...BACKUP_FILE_NAMES, "assistant.db", "assistant.db-wal", "assistant.db-shm"];
  for (const name of files) {
    const p = join(root, name);
    try {
      const st = statSync(p);
      if (!st.isFile()) continue;
      const mtime = Math.trunc(st.mtimeMs);
      rows.push(`F\t${name}\t${st.size}\t${mtime}`);
      if (mtime > acc.latest) acc.latest = mtime;
      acc.bytes += st.size;
    } catch {
      /* ignore */
    }
  }
  for (const name of BACKUP_DIR_NAMES) {
    const dir = join(root, name);
    if (existsSync(dir)) walkFingerprint(dir, name, rows, acc);
  }
  rows.sort();
  const digest = createHash("sha256").update(rows.join("\n")).digest("hex");
  return { digest, latest_mtime_ms: acc.latest, files: rows.length, bytes: acc.bytes };
}

export interface LocalBackupItem {
  name: string;
  size: number;
  mtimeMs: number;
  kind: LocalBackupKind;
}
export function listLocalBackups(dataDir: string = DATA_DIR): LocalBackupItem[] {
  const dir = localBackupDir(dataDir);
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return []; }
  const out: LocalBackupItem[] = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".zip")) continue;
    try {
      const st = statSync(join(dir, name));
      if (!st.isFile()) continue;
      out.push({ name, size: st.size, mtimeMs: st.mtimeMs, kind: backupKindFromName(name) });
    } catch { /* ignore */ }
  }
  out.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  return out;
}

/** 清理本地过期备份（只删自动/过期的安全备份；手动备份永不动）。 */
export function pruneLocalBackups(settings: BackupSettings = getBackupSettings()): Dict {
  const dir = localBackupDir();
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return { deleted: [], bytesFreed: 0, bytesAfter: 0, capReached: false }; }
  const infos: BackupFileInfo[] = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".zip")) continue;
    try {
      const st = statSync(join(dir, name));
      if (st.isFile()) infos.push({ name, size: st.size, mtimeMs: st.mtimeMs });
    } catch { /* ignore */ }
  }
  const plan = planBackupRetention(infos, {
    keepRecent: settings.keepRecent,
    keepDaily: settings.keepDaily,
    keepWeekly: settings.keepWeekly,
    keepPreRestore: settings.keepPreRestore,
    maxBytes: settings.maxBytes,
  });
  let bytesFreed = 0;
  const deleted: string[] = [];
  for (const name of plan.delete) {
    const info = infos.find((f) => f.name === name);
    try {
      unlinkSync(join(dir, name));
      deleted.push(name);
      bytesFreed += info ? info.size : 0;
    } catch { /* ignore */ }
  }
  return { deleted, bytesFreed, bytesAfter: plan.bytesAfter, capReached: plan.capReached };
}

/** 执行一次自动备份（force 跳过 unchanged/min_interval；仍受互斥锁保护）。 */
export async function runAutoBackupNow(opts: { force?: boolean } = {}): Promise<Dict> {
  if (!acquireBackupLock("auto")) {
    return { ok: false, skipped: "busy", error: "已有备份或恢复任务进行中（" + (backupLockOwnerName() || "busy") + "）" };
  }
  const now = Date.now();
  const cfg = getBackupSettings();
  const state = readBackupState();
  try {
    const fp = computeDataFingerprint();
    if (!opts.force) {
      if (state.last_success_at > 0 && state.last_fingerprint === fp.digest) {
        return { ok: true, skipped: "unchanged", name: "", bytes: 0 };
      }
      if (state.last_success_at > 0 && now / 1000 - state.last_success_at < cfg.minIntervalMinutes * 60) {
        return { ok: true, skipped: "min_interval", name: "", bytes: 0 };
      }
    }
    const info = await createLocalBackup(undefined, undefined, "auto");
    if (!existsSync(info.path) || statSync(info.path).size !== info.bytes || info.bytes <= 0) {
      throw new Error("自动备份文件校验失败");
    }
    // createLocalBackup 会先刷一次会话缓存落盘（sessions/index.json mtime 会变），
    // 因此基线指纹必须取「备份完成后的数据状态」，否则下一轮会误判为有变化而重复备份。
    const fpAfter = computeDataFingerprint();
    const next: BackupState = {
      ...state,
      last_attempt_at: now / 1000,
      last_success_at: now / 1000,
      last_success_file: info.name,
      last_success_bytes: info.bytes,
      last_error: "",
      last_fingerprint: fpAfter.digest,
      last_kind: "auto",
    };
    writeBackupState(next);
    const pruned = pruneLocalBackups(cfg);
    try { purgeSessionTrash(cfg.trashDays); } catch { /* ignore */ }
    return {
      ok: true, skipped: "", name: info.name, path: info.path, bytes: info.bytes, files: info.files, pruned,
    };
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    writeBackupState({ ...state, last_attempt_at: now / 1000, last_error: msg });
    return { ok: false, skipped: "", error: msg };
  } finally {
    releaseBackupLock("auto");
  }
}

/** 手动备份成功后更新基线（避免紧接着再自动备份一次），顺带执行保留清理。 */
export function noteManualBackup(info: { name: string; bytes: number }): void {
  const now = Date.now() / 1000;
  const state = readBackupState();
  let fingerprint = "";
  try { fingerprint = computeDataFingerprint().digest; } catch { /* ignore */ }
  writeBackupState({
    ...state,
    last_attempt_at: now, last_success_at: now, last_success_file: info.name, last_success_bytes: info.bytes,
    last_error: "", last_manual_at: now, last_fingerprint: fingerprint || state.last_fingerprint, last_kind: "manual",
  });
  try { pruneLocalBackups(getBackupSettings()); } catch { /* ignore */ }
}

/** 恢复完成后重置基线指纹，并清理旧安全备份。 */
export function noteRestoreDone(): void {
  const now = Date.now() / 1000;
  const state = readBackupState();
  let fingerprint = "";
  try { fingerprint = computeDataFingerprint().digest; } catch { /* ignore */ }
  writeBackupState({
    ...state,
    last_attempt_at: now, last_success_at: now, last_restore_at: now, last_error: "",
    last_fingerprint: fingerprint || state.last_fingerprint, last_kind: "restore",
  });
  try { pruneLocalBackups(getBackupSettings()); } catch { /* ignore */ }
}

/** 调度 tick：满足启用/空闲/最小间隔/有变化等条件才执行一次自动备份。 */
export async function backupAutoTick(now: number = Date.now()): Promise<Dict> {
  const cfg = getBackupSettings();
  if (!cfg.enabled) return { ok: true, skipped: "disabled" };
  try { purgeSessionTrash(cfg.trashDays); } catch { /* ignore */ }
  if (isBackupBusy()) return { ok: true, skipped: "busy" };
  let fp: ReturnType<typeof computeDataFingerprint>;
  try { fp = computeDataFingerprint(); } catch (e) {
    return { ok: false, error: "计算变化指纹失败：" + String((e as Error).message || e) };
  }
  const state = readBackupState();
  if (!state.last_fingerprint || !state.last_success_at || state.last_fingerprint !== fp.digest) {
    /* 有变化或首次运行：继续检查时间条件 */
  } else {
    return { ok: true, skipped: "unchanged" };
  }
  const since = state.last_success_at ? now / 1000 - state.last_success_at : Infinity;
  if (since < cfg.minIntervalMinutes * 60) return { ok: true, skipped: "min_interval" };
  if (activeStreamCount() > 0) return { ok: true, skipped: "active_chat" };
  const lastDataMs = fp.latest_mtime_ms || 0;
  const quiet = !lastDataMs || now - lastDataMs >= cfg.idleMinutes * 60 * 1000;
  const hardDue = since >= cfg.intervalHours * 3600;
  if (!quiet && !hardDue) return { ok: true, skipped: "active_data" };
  return runAutoBackupNow({ force: false });
}

export interface BackupAutoStatus {
  ok: boolean;
  enabled: boolean;
  settings: BackupSettings;
  state: BackupState;
  busy: boolean;
  lock_owner: string;
  dirty: boolean;
  fingerprint: { digest: string; latest_mtime_ms: number; files: number; bytes: number } | null;
  backups: LocalBackupItem[];
  total_bytes: number;
  scheduler: { tick_ms: number; start_delay_ms: number };
}

export function readAutoBackupStatus(): BackupAutoStatus {
  const cfg = getBackupSettings();
  const state = readBackupState();
  let fp: BackupAutoStatus["fingerprint"] = null;
  try { fp = computeDataFingerprint(); } catch { /* ignore */ }
  const backups = listLocalBackups();
  const totalBytes = backups.reduce((s, b) => s + b.size, 0);
  return {
    ok: true,
    enabled: cfg.enabled,
    settings: cfg,
    state,
    busy: isBackupBusy(),
    lock_owner: backupLockOwnerName(),
    dirty: !state.last_fingerprint || !!(fp && fp.digest !== state.last_fingerprint),
    fingerprint: fp,
    backups,
    total_bytes: totalBytes,
    scheduler: {
      tick_ms: Number(process.env.GM_BACKUP_AUTO_TICK_MS) || 5 * 60 * 1000,
      start_delay_ms: Number(process.env.GM_BACKUP_AUTO_START_DELAY_MS) || 120000,
    },
  };
}

let schedulerStarted = false;
/** 启动自动备份定时检查（由 index.ts 调用；测试可用环境变量缩短间隔）。 */
export function startBackupAuto(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const delay = Math.max(0, Number(process.env.GM_BACKUP_AUTO_START_DELAY_MS ?? 120000) || 0);
  const tickMs = Math.max(200, Number(process.env.GM_BACKUP_AUTO_TICK_MS ?? 300000) || 300000);
  const run = (): void => {
    backupAutoTick().then((r) => {
      if (r && r.ok && !r.skipped) console.log(`[备份] 自动备份完成：${String(r.name || "")}（${String(r.bytes || 0)} 字节）`);
      else if (r && r.ok === false && !r.skipped) console.log(`[备份] 自动备份失败：${String(r.error || "")}`);
    }).catch((e) => console.log(`[备份] 自动检查异常：${(e as Error)?.message || e}`));
  };
  const timer = setTimeout(() => {
    run();
    const iv = setInterval(run, tickMs);
    if (iv && typeof (iv as unknown as { unref?: () => void }).unref === "function") {
      (iv as unknown as { unref: () => void }).unref();
    }
  }, delay);
  if (timer && typeof (timer as unknown as { unref?: () => void }).unref === "function") {
    (timer as unknown as { unref: () => void }).unref();
  }
  const settings = getBackupSettings();
  console.log(`[备份] 自动备份已启动：${settings.enabled ? "开启" : "关闭"} · 每 ${Math.round(tickMs / 1000)}s 检查 · 最长 ${settings.intervalHours}h · 保留最近 ${settings.keepRecent} / 每日 ${settings.keepDaily} / 每周 ${settings.keepWeekly} · 上限 ${(settings.maxBytes / GB).toFixed(1)}GB`);
}
