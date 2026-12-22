/**
 * 全量数据备份 / 预检 / 恢复。
 *
 * 备份是一个 ZIP：manifest.json + payload/ 下的用户数据；不打包 config.json
 * （含 API Key）、浏览器 profile、vendor。SQLite 用 VACUUM INTO 生成一致性快照。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { Database } from "bun:sqlite";
import { Zip, ZipDeflate, zipSync, unzipSync } from "fflate";
import { DATA_DIR, dropCache } from "@gm/shared";
import { databaseFile, replaceDatabase } from "./db.ts";
import { loadSessions, resetCache, saveSessions } from "./sessions.ts";
import { clearMemoryIndexCache } from "./knowledge.ts";
import { isDir, isFile } from "@gm/shared/util";
import { compactStamp } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const APP_NAME = "Galgame_monster";
const FORMAT_VERSION = 1;
const MAX_BACKUP_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_BACKUP_RATIO = 200;
const MAX_BACKUP_RATIO_MIN = 512 * 1024 * 1024;
const MAX_BACKUP_ENTRIES = 20000;
const FILE_NAMES = ["sessions.json", "tasks.json", "user_profile.json", "chat_history.txt", "token_usage.jsonl"];
const DIR_NAMES = ["knowledge", "notes", "uploads", "saves", "session_store", "sessions"];
export const BACKUP_FILE_NAMES = FILE_NAMES;
export const BACKUP_DIR_NAMES = DIR_NAMES;
export type BackupKind = "manual" | "auto" | "pre-restore" | "pre-upgrade";
let backupLockOwner = "";
/** 手动 / 自动 / 恢复前安全备份共用的互斥锁。 */
export function acquireBackupLock(owner: string): boolean {
  if (backupLockOwner) return false;
  backupLockOwner = String(owner || "backup");
  return true;
}
export function releaseBackupLock(owner: string): void {
  if (backupLockOwner === String(owner || "")) backupLockOwner = "";
}
export function backupLockOwnerName(): string {
  return backupLockOwner;
}
export function isBackupBusy(): boolean {
  return Boolean(backupLockOwner);
}
function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
function readBytes(path: string): Uint8Array | null {
  try {
    return new Uint8Array(readFileSync(path));
  } catch {
    return null;
  }
}
function jsonCount(path: string, key: string): number {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Dict;
    const value = data?.[key];
    return Array.isArray(value) ? value.length : 0;
  } catch {
    return 0;
  }
}
function kbCount(root: string): number {
  const index = join(root, "knowledge", "index.json");
  try {
    const data = JSON.parse(readFileSync(index, "utf8")) as Dict;
    if (Array.isArray(data?.["kbs"])) return data["kbs"].length;
  } catch {
    /* 回退到数文件 */
  }
  try {
    return readdirSync(join(root, "knowledge")).filter((n) => n.endsWith(".json") && n !== "index.json").length;
  } catch {
    return 0;
  }
}
function sessionCount(root: string): number {
  const legacy = join(root, "sessions.json");
  if (isFile(legacy)) return jsonCount(legacy, "sessions");
  try {
    const data = JSON.parse(readFileSync(join(root, "sessions", "index.json"), "utf8")) as Dict;
    if (Array.isArray(data?.["order"])) return data["order"].length;
  } catch {
    /* ignore */
  }
  try {
    return readdirSync(join(root, "session_store")).filter((n) => n.endsWith(".json")).length;
  } catch {
    return 0;
  }
}
function walkCount(dir: string, pred: (rel: string, full: string) => boolean): number {
  let n = 0;
  const walk = (cur: string, base: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(cur);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(cur, name);
      const rel = base ? base + "/" + name : name;
      if (isDir(full)) walk(full, rel);
      else if (isFile(full) && pred(rel, full)) n += 1;
    }
  };
  walk(dir, "");
  return n;
}
/** 统计只包含用户数据。 */
function backupCounts(root: string): Dict {
  let saves = 0;
  try {
    for (const name of readdirSync(join(root, "saves"))) {
      const full = join(root, "saves", name);
      if (name.endsWith(".json") && isFile(full)) saves += 1;
      else if (isDir(full) && isFile(join(full, "index.json"))) saves += 1;
    }
  } catch {
    /* ignore */
  }
  return {
    sessions: sessionCount(root), tasks: jsonCount(join(root, "tasks.json"), "items"), knowledge: kbCount(root),
    notes: walkCount(join(root, "notes"), (rel) => rel.toLowerCase().endsWith(".md")),
    uploads: walkCount(join(root, "uploads"), () => true), saves,
  };
}
/** SQLite 一致性快照；数据库不存在时返回 null。 */
function sqliteSnapshot(dbFile: string): Uint8Array | null {
  if (!isFile(dbFile)) return null;
  const tmp = join(tmpdir(), `gm-backup-${randomBytes(6).toString("hex")}.db`);
  try {
    const db = new Database(dbFile, { readwrite: true });
    try {
      db.run("VACUUM INTO ?", [tmp]);
    } finally {
      db.close();
    }
    return new Uint8Array(readFileSync(tmp));
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}
interface Entry {
  name: string;
  data: Uint8Array;
}
function collectEntries(root: string, dbf: string): Entry[] {
  const out: Entry[] = [];
  for (const name of FILE_NAMES) {
    const data = readBytes(join(root, name));
    if (data !== null) out.push({ name: "payload/" + name, data });
  }
  for (const name of DIR_NAMES) {
    const srcDir = join(root, name);
    if (!isDir(srcDir)) continue;
    // 空目录也写入，恢复时才能正确清空
    out.push({ name: `payload/${name}/`, data: new Uint8Array(0) });
    const walk = (cur: string): void => {
      let names: string[] = [];
      try {
        names = readdirSync(cur);
      } catch {
        return;
      }
      const dirs: string[] = [];
      const files: string[] = [];
      for (const n of names) {
        const full = join(cur, n);
        if (isDir(full)) {
          if (n !== "__pycache__") dirs.push(n);
        } else if (isFile(full)) {
          if (!n.endsWith(".tmp")) files.push(n);
        }
      }
      for (const n of files.sort()) {
        const full = join(cur, n);
        const rel = full.slice(root.length + 1).split(sep).join("/");
        const data = readBytes(full);
        if (data !== null) out.push({ name: "payload/" + rel, data });
      }
      for (const n of dirs.sort()) walk(join(cur, n));
    };
    walk(srcDir);
  }
  const dbData = sqliteSnapshot(dbf);
  if (dbData !== null) out.push({ name: "payload/assistant.db", data: dbData });
  return out;
}
function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
export function backupName(kind: BackupKind = "manual"): string {
  const prefix = kind === "auto" ? "auto-backup"
    : kind === "pre-restore" ? "pre-restore"
    : kind === "pre-upgrade" ? "pre-upgrade" : "galgame-backup";
  return `${prefix}-${compactStamp()}.zip`;
}
/** 本地备份目录：默认 data/backups；一键备份与恢复前安全备份共用。 */
export function localBackupDir(dataDir?: string): string {
  return resolve(dataDir || DATA_DIR, "backups");
}
/** 一键备份到本地目录；先写 .tmp 再改名，避免失败时留下半截 ZIP。 */
export async function createLocalBackup(dataDir?: string, dbFile?: string, kind: BackupKind = "manual",
): Promise<{ name: string; path: string; dir: string; bytes: number; files: number; kind: BackupKind }> {
  const root = resolve(dataDir || DATA_DIR);
  const dir = localBackupDir(root);
  mkdirSync(dir, { recursive: true });
  const base = backupName(kind);
  let name = base;
  for (let i = 2; existsSync(join(dir, name)); i += 1) {
    name = base.replace(/\.zip$/i, `-${i}.zip`);
  }
  const path = join(dir, name);
  const tmp = path + ".tmp";
  try {
    const built = await buildBackupToFile(tmp, root, resolve(dbFile || databaseFile()), kind);
    renameSync(tmp, path);
    return { name, path, dir, bytes: statSync(path).size, files: built.files.length, kind };
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}
/** 打包整份备份；返回 { bytes, files }。 */
function buildBackup(dataDir?: string, dbFile?: string, kind: BackupKind = "manual"): {
  bytes: Uint8Array;
  files: Array<{ path: string; size: number; sha256: string }>;
} {
  const root = resolve(dataDir || DATA_DIR);
  const dbf = resolve(dbFile || databaseFile());
  // 备份前补一次全量落盘：热路径只写单会话缓存，事件流可能还差最后一段
  try {
    if (root === resolve(DATA_DIR)) saveSessions(loadSessions());
  } catch (err) {
    console.log(`[备份] 全量落盘失败：${(err as Error).message}`);
  }
  const entries = collectEntries(root, dbf);
  const files = entries.map((e) => ({
    path: e.name, size: e.data.length, sha256: sha256(e.data),
  }));
  const manifest = {
    app: APP_NAME, format: FORMAT_VERSION, created_at: stamp(), kind, counts: backupCounts(root), files,
  };
  const zipInput: Record<string, Uint8Array> = {};
  for (const e of entries) zipInput[e.name] = e.data;
  zipInput["manifest.json"] = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
  const bytes = zipSync(zipInput, { level: 6 });
  return { bytes, files };
}
/** 备份条目的来源：磁盘文件走流式读取，SQLite 快照 / 目录条目直接在内存里。 */
interface EntrySource {
  name: string;
  path?: string;
  data?: Uint8Array;
}
/** 收集要打包的条目（不读文件内容，交给流式压缩逐个读）。 */
function collectSources(root: string, dbf: string): EntrySource[] {
  const out: EntrySource[] = [];
  for (const name of FILE_NAMES) {
    const p = join(root, name);
    if (isFile(p)) out.push({ name: "payload/" + name, path: p });
  }
  for (const name of DIR_NAMES) {
    const srcDir = join(root, name);
    if (!isDir(srcDir)) continue;
    out.push({ name: `payload/${name}/`, data: new Uint8Array(0) });
    const walk = (cur: string): void => {
      let names: string[] = [];
      try {
        names = readdirSync(cur);
      } catch {
        return;
      }
      const dirs: string[] = [];
      const files: string[] = [];
      for (const n of names) {
        const full = join(cur, n);
        if (isDir(full)) {
          if (n !== "__pycache__") dirs.push(n);
        } else if (isFile(full)) {
          if (!n.endsWith(".tmp")) files.push(n);
        }
      }
      for (const n of files.sort()) {
        const full = join(cur, n);
        const rel = full.slice(root.length + 1).split(sep).join("/");
        out.push({ name: "payload/" + rel, path: full });
      }
      for (const n of dirs.sort()) walk(join(cur, n));
    };
    walk(srcDir);
  }
  const dbData = sqliteSnapshot(dbf);
  if (dbData !== null) out.push({ name: "payload/assistant.db", data: dbData });
  return out;
}
/**
 * 流式导出备份到指定文件：逐文件读取 → 压缩 → 写出，内存只保留当前块。
 *
 * 与 buildBackup 的产物结构一致（manifest.json 放在 ZIP 末尾，读取方按名字取，
 * 不依赖顺序），但不再把全部文件与压缩结果同时堆在内存里。
 */
export async function buildBackupToFile(outPath: string, dataDir?: string, dbFile?: string, kind: BackupKind = "manual",
): Promise<{ name: string; files: Array<{ path: string; size: number; sha256: string }> }> {
  const root = resolve(dataDir || DATA_DIR);
  const dbf = resolve(dbFile || databaseFile());
  try {
    if (root === resolve(DATA_DIR)) saveSessions(loadSessions());
  } catch (err) {
    console.log(`[备份] 全量落盘失败：${(err as Error).message}`);
  }
  const sources = collectSources(root, dbf);
  const out = createWriteStream(outPath);
  let writeErr: Error | null = null;
  out.on("error", (e) => { writeErr = e; });
  let needDrain = false;
  const zip = new Zip((err, chunk) => {
    if (err) {
      writeErr = err as Error;
      return;
    }
    if (!chunk || !chunk.length) return;
    if (!out.write(Buffer.from(chunk))) needDrain = true;
  });
  const drain = async (): Promise<void> => {
    if (writeErr) throw writeErr;
    if (!needDrain) return;
    needDrain = false;
    const ok = await Promise.race([once(out, "drain").then(() => true), once(out, "error").then(([e]) => {
        writeErr = e as Error;
        return false;
      }), ]);
    if (!ok) throw writeErr ?? new Error("备份写入失败");
    if (writeErr) throw writeErr;
  };
  const files: Array<{ path: string; size: number; sha256: string }> = [];
  try {
    for (const src of sources) {
      const entry = new ZipDeflate(src.name, { level: 6 });
      zip.add(entry);
      if (src.data !== undefined) {
        files.push({
          path: src.name, size: src.data.length, sha256: createHash("sha256").update(src.data).digest("hex"),
        });
        entry.push(src.data, true);
        await drain();
        continue;
      }
      const hash = createHash("sha256");
      let size = 0;
      const stream = createReadStream(String(src.path));
      for await (const chunk of stream) {
        const buf = chunk as Buffer;
        hash.update(buf);
        size += buf.length;
        entry.push(buf, false);
        await drain();
      }
      entry.push(new Uint8Array(0), true);
      await drain();
      files.push({ path: src.name, size, sha256: hash.digest("hex") });
    }
    const manifest = {
      app: APP_NAME, format: FORMAT_VERSION, created_at: stamp(), kind, counts: backupCounts(root), files,
    };
    const mEntry = new ZipDeflate("manifest.json", { level: 6 });
    zip.add(mEntry);
    mEntry.push(new TextEncoder().encode(JSON.stringify(manifest, null, 2)), true);
    await drain();
    zip.end();
    await drain();
    out.end();
    const finished = await Promise.race([once(out, "finish").then(() => true), once(out, "error").then(([e]) => {
        writeErr = e as Error;
        return false;
      }), ]);
    if (!finished) throw writeErr ?? new Error("备份写入失败");
    if (writeErr) throw writeErr;
    return { name: backupName(kind), files };
  } catch (err) {
    try {
      out.destroy();
    } catch {
      /* ignore */
    }
    throw err;
  }
}
/** 只读预检；校验失败抛 Error（消息可直接展示）。 */
export function inspectBackup(src: Uint8Array | string, progress?: (done: number, total: number) => void,
): { manifest: Dict; summary: Dict; files: number } {
  const bytes = typeof src === "string" ? new Uint8Array(readFileSync(src)) : src;
  const sizeIn = typeof src === "string" ? statSync(src).size : bytes.length;
  let unzipped: Record<string, Uint8Array>;
  try {
    let declared = 0;
    unzipped = unzipSync(bytes, {
      filter: (f) => {
        declared += f.size;
        if (declared > MAX_BACKUP_BYTES) throw new Error("备份解压后超过上限，已拒绝");
        return true;
      },
    }) as Record<string, Uint8Array>;
  } catch (err) {
    throw new Error(`不是有效的 ZIP 备份：${(err as Error).message}`);
  }
  let manifest: Dict;
  try {
    manifest = JSON.parse(new TextDecoder().decode(unzipped["manifest.json"])) as Dict;
  } catch (err) {
    throw new Error(`备份缺少 manifest.json：${(err as Error).message}`);
  }
  if (!manifest || typeof manifest !== "object" || manifest["app"] !== APP_NAME) throw new Error("不是本程序的备份文件");
  if (Number(manifest["format"] || 0) !== FORMAT_VERSION) throw new Error("备份格式版本不支持");
  const infos = Object.entries(unzipped);
  if (infos.length > MAX_BACKUP_ENTRIES) {
    throw new Error(`备份文件条目过多（${infos.length}），已拒绝`);
  }
  const total = infos.reduce((sum, [, data]) => sum + data.length, 0);
  if (total > MAX_BACKUP_BYTES) {
    throw new Error(
      `备份解压后 ${Math.floor(total / 1024 / 1024)} MB，超过上限 `
      + `${Math.floor(MAX_BACKUP_BYTES / 1024 / 1024)} MB，已拒绝`,
    );
  }
  if (total > MAX_BACKUP_RATIO_MIN && total > Math.max(1, sizeIn) * MAX_BACKUP_RATIO) {
    throw new Error(
      `备份压缩比异常（解压后 ${Math.floor(total / 1024 / 1024)} MB / 压缩后 `
      + `${Math.floor(sizeIn / 1024 / 1024)} MB），已拒绝`,
    );
  }
  const files = manifest["files"];
  if (!Array.isArray(files)) throw new Error("manifest.files 格式错误");
  progress?.(0, total);
  for (const item of files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("manifest.files 条目格式错误");
    const row = item as Dict;
    const path = String(row["path"] ?? "");
    if (!path.startsWith("payload/") || path.split("/").includes("..")) {
      throw new Error(`备份路径不合法：${path}`);
    }
    const data = unzipped[path];
    if (!data) throw new Error(`备份缺少文件：${path}`);
    if (data.length !== Number(row["size"] || 0) || sha256(data) !== row["sha256"]) {
      throw new Error(`文件校验失败：${path}`);
    }
  }
  progress?.(total, total);
  return {
    manifest, summary: (manifest["counts"] as Dict) ?? {}, files: files.length,
  };
}
// ---------------------------------------------------------------- 预检任务
interface PreflightJob {
  state: "running" | "done" | "error";
  done: number;
  total: number;
  created: number;
  path: string;
  result: unknown;
  error: string;
}
const PREFLIGHT_JOBS = new Map<string, PreflightJob>();
const PREFLIGHT_TTL = 600;
function removeQuiet(path: string): void {
  try {
    if (path && existsSync(path)) unlinkSync(path);
  } catch {
    /* ignore */
  }
}
function gcPreflight(now = Date.now() / 1000): void {
  for (const [jid, job] of [...PREFLIGHT_JOBS.entries()]) {
    if (now - job.created > PREFLIGHT_TTL) {
      PREFLIGHT_JOBS.delete(jid);
      removeQuiet(job.path);
    }
  }
}
/** 对已落盘的备份文件启动后台预检；返回任务 id。 */
export function startPreflightJob(path: string): string {
  gcPreflight();
  const jid = randomBytes(12).toString("base64url");
  const job: PreflightJob = {
    state: "running", done: 0, total: 0, created: Date.now() / 1000, path, result: null, error: "",
  };
  PREFLIGHT_JOBS.set(jid, job);
  try {
    const info = inspectBackup(path, (done, total) => {
      job.done = Math.trunc(done);
      job.total = Math.trunc(total);
    });
    job.state = "done";
    job.result = info;
    job.done = job.total || job.done || 0;
  } catch (err) {
    job.state = "error";
    job.error = (err as Error).message;
  } finally {
    removeQuiet(path);
  }
  return jid;
}
/** 返回任务进度；done / error 状态取一次后就从表里删掉。 */
export function preflightJobStatus(jid: string): Dict | null {
  const job = PREFLIGHT_JOBS.get(jid);
  if (!job) return null;
  const total = Math.trunc(job.total || 0);
  const done = Math.trunc(job.done || 0);
  const out: Dict = {
    state: job.state, done, total, pct: total ? Math.trunc(Math.min(100, (done * 100) / total)) : 0,
  };
  if (job.state === "done") {
    out["result"] = job.result;
    PREFLIGHT_JOBS.delete(jid);
  } else if (job.state === "error") {
    out["error"] = job.error;
    PREFLIGHT_JOBS.delete(jid);
  }
  return out;
}
// ---------------------------------------------------------------- 恢复
function safeParts(rel: string): string[] {
  return rel.split("/").filter((p) => p !== "" && p !== ".");
}
function replaceFile(src: string, dst: string): void {
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = dst + ".restore.tmp";
  cpSync(src, tmp);
  let last: unknown = null;
  for (let i = 0; i < 3; i += 1) {
    try {
      renameSync(tmp, dst);
      last = null;
      return;
    } catch (err) {
      last = err;
      Bun.sleepSync(100 * 3 ** i);
    }
  }
  if (last) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw last;
  }
}
function replaceDir(src: string, dst: string): void {
  if (!isDir(src)) return;
  const old = dst + ".old-restore";
  try {
    rmSync(old, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  let hadOld = false;
  if (existsSync(dst)) {
    // 先把旧目录挪走，而不是直接删：新目录就位失败时还能还原
    renameSync(dst, old);
    hadOld = true;
  }
  try {
    try {
      renameSync(src, dst);
    } catch {
      cpSync(src, dst, { recursive: true });
      rmSync(src, { recursive: true, force: true });
    }
  } catch (err) {
    try {
      rmSync(dst, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    if (hadOld) {
      try {
        renameSync(old, dst);
      } catch {
        /* ignore：安全备份仍在 backups/ 下 */
      }
    }
    throw err;
  }
  if (hadOld) {
    try {
      rmSync(old, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
function clearCaches(root: string): void {
  for (const name of ["sessions.json", "tasks.json", "user_profile.json"]) {
    dropCache(join(root, name));
  }
  try {
    for (const name of readdirSync(join(root, "knowledge"))) {
      if (name.endsWith(".json")) dropCache(join(root, "knowledge", name));
    }
  } catch {
    /* ignore */
  }
  resetCache();
  clearMemoryIndexCache();
  // 老备份（只有 sessions.json）没有新格式目录：删掉旧缓存，首次加载会重新迁移
  if (isFile(join(root, "sessions.json"))) {
    rmSync(join(root, "session_store"), { recursive: true, force: true });
    rmSync(join(root, "sessions"), { recursive: true, force: true });
  }
}
/** 预检后覆盖恢复；返回预检摘要与安全备份路径。 */
export function restoreBackup(data: Uint8Array | string, dataDir?: string, dbFile?: string, makeSafety = true,): Dict {
  const info = inspectBackup(data);
  const root = resolve(dataDir || DATA_DIR);
  const dbf = resolve(dbFile || databaseFile());
  let safety = "";
  if (makeSafety) {
    const blob = buildBackup(root, dbf, "pre-restore").bytes;
    mkdirSync(join(root, "backups"), { recursive: true });
    safety = join(root, "backups", `pre-restore-${compactStamp()}.zip`);
    writeFileSync(safety, blob);
  }
  const bytes = typeof data === "string" ? new Uint8Array(readFileSync(data)) : data;
  const unzipped = unzipSync(bytes) as Record<string, Uint8Array>;
  const tmp = mkdtempSync(join(root, ".restore-"));
  try {
    for (const [name, buf] of Object.entries(unzipped)) {
      if (!name.startsWith("payload/")) continue;
      const rel = name.slice("payload/".length);
      if (!rel) continue;
      const parts = safeParts(rel);
      if (!parts.length || parts.includes("..")) throw new Error(`备份路径不合法：${name}`);
      const target = join(tmp, ...parts);
      if (name.endsWith("/")) {
        mkdirSync(target, { recursive: true });
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, buf);
    }
    for (const name of FILE_NAMES) {
      const src = join(tmp, name);
      if (isFile(src)) replaceFile(src, join(root, name));
    }
    for (const name of DIR_NAMES) {
      replaceDir(join(tmp, name), join(root, name));
    }
    const dbSrc = join(tmp, "assistant.db");
    if (isFile(dbSrc)) replaceDatabase(dbSrc);
    clearCaches(root);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { ok: true, summary: info.summary, safety };
}
