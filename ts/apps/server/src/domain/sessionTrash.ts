/**
 * 会话回收站（L0 软删除）：删除会话先移入 data/trash/sessions/<sid>__<时间>/，
 * 保留期内在「最近删除」中可恢复；过期后才物理删除。
 *
 * 只移动会话相关产物（物化缓存、事件流、上传附件、轨迹、旧版存档），
 * 不直接改写 sessions 的内存聚合，由调用方在移动完成后调用 markSessionDeleted / resetCache。
 */
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DATA_DIR, INDEX_FILE, SESSIONS_ROOT, STORE_DIR } from "@gm/shared";
import type { SessionsIndex } from "@gm/shared";
import { uploadDir } from "./uploads.ts";

type Dict = Record<string, unknown>;
const TRASH_ROOT = resolve(DATA_DIR, "trash", "sessions");
const SAFE_RE = /[^A-Za-z0-9_-]/g;
function safeSid(sid: unknown): string {
  return String(sid ?? "").trim().replace(SAFE_RE, "_").slice(0, 80) || "_";
}
function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function movePath(src: string, dst: string): boolean {
  if (!existsSync(src)) return false;
  mkdirSync(dirname(dst), { recursive: true });
  try {
    renameSync(src, dst);
  } catch {
    cpSync(src, dst, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
  return true;
}
function dirBytes(dir: string): number {
  let total = 0;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) total += dirBytes(full);
      else total += st.size;
    } catch {
      /* ignore */
    }
  }
  return total;
}
function trajectoryNames(sid: string): string[] {
  const safe = safeSid(sid);
  return [safe + ".jsonl", safe + ".jsonl.1", safe.replace(/\.jsonl$/, "") + ".1.jsonl"];
}
function readMeta(dir: string): Dict | null {
  try {
    const obj = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as unknown;
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj as Dict : null;
  } catch {
    return null;
  }
}

export interface TrashSessionMeta {
  title?: string;
  order_index?: number | null;
  deleted_from?: string;
}

/** 把会话产物移入回收站；返回 {slot, dir, meta} 或 null（空 id）。 */
export function trashSession(sidRaw: unknown, meta: TrashSessionMeta = {}):
  { slot: string; dir: string; meta: Dict } | null {
  const sid = String(sidRaw ?? "").trim();
  if (!sid) return null;
  mkdirSync(TRASH_ROOT, { recursive: true });
  const safe = safeSid(sid);
  let slot = `${safe}__${stamp()}`;
  for (let i = 2; existsSync(join(TRASH_ROOT, slot)); i += 1) slot = `${safe}__${stamp()}-${i}`;
  const dir = join(TRASH_ROOT, slot);
  mkdirSync(dir, { recursive: true });
  const moved: Dict = {
    store: movePath(resolve(STORE_DIR, safe + ".json"), join(dir, "session_store", safe + ".json")),
    events: movePath(resolve(SESSIONS_ROOT, safe), join(dir, "sessions", safe)),
    uploads: movePath(uploadDir(sid), join(dir, "uploads", safe)),
    trajectory: false,
    saves: false,
  };
  for (const name of trajectoryNames(sid)) {
    if (movePath(resolve(DATA_DIR, "trajectory", name), join(dir, "trajectory", name))) moved["trajectory"] = true;
  }
  const savesSrc = resolve(DATA_DIR, "saves", safe);
  if (movePath(savesSrc + ".json", join(dir, "saves", safe + ".json"))) moved["saves"] = true;
  if (movePath(savesSrc, join(dir, "saves", safe))) moved["saves"] = true;
  const info: Dict = {
    schema: 1,
    sid,
    title: String(meta.title ?? ""),
    order_index: Number.isFinite(Number(meta.order_index)) ? Number(meta.order_index) : null,
    deleted_at: Date.now() / 1000,
    deleted_from: String(meta.deleted_from ?? "user"),
    moved,
  };
  try {
    writeFileSync(join(dir, "meta.json"), JSON.stringify(info, null, 2), "utf8");
  } catch {
    /* meta 写入失败时仍保留目录，list 会忽略并交由过期清理 */
  }
  return { slot, dir, meta: info };
}

export interface TrashItem {
  slot: string;
  sid: string;
  title: string;
  deleted_at: number;
  deleted_from: string;
  order_index: number | null;
  bytes: number;
}

/** 列出回收站条目（按删除时间倒序）。 */
export function listSessionTrash(): TrashItem[] {
  let names: string[] = [];
  try {
    names = readdirSync(TRASH_ROOT);
  } catch {
    return [];
  }
  const items: TrashItem[] = [];
  for (const slot of names) {
    const dir = join(TRASH_ROOT, slot);
    const meta = readMeta(dir);
    if (!meta) continue;
    const sid = String(meta["sid"] ?? "");
    if (!sid) continue;
    items.push({
      slot,
      sid,
      title: String(meta["title"] ?? ""),
      deleted_at: Number(meta["deleted_at"] ?? 0) || 0,
      deleted_from: String(meta["deleted_from"] ?? ""),
      order_index: meta["order_index"] == null ? null : Number(meta["order_index"]),
      bytes: dirBytes(dir),
    });
  }
  items.sort((a, b) => b.deleted_at - a.deleted_at);
  return items;
}

function writeIndexLocked(idx: SessionsIndex): void {
  const tmp = INDEX_FILE + ".trash.tmp";
  mkdirSync(dirname(INDEX_FILE), { recursive: true });
  writeFileSync(tmp, JSON.stringify(idx), "utf8");
  try {
    renameSync(tmp, INDEX_FILE);
  } catch {
    try { rmSync(INDEX_FILE, { force: true }); } catch { /* ignore */ }
    renameSync(tmp, INDEX_FILE);
  }
}

/** 从回收站恢复会话文件与索引顺序；返回 {sid}。调用方需 resetCache()/loadSessions() 刷新内存。 */
export function restoreSessionFromTrash(slotRaw: unknown): { sid: string } {
  const slot = String(slotRaw ?? "").trim();
  if (!slot || slot === "." || slot === ".." || /[\\/]/.test(slot)) throw new Error("回收站条目名不合法");
  const dir = join(TRASH_ROOT, slot);
  if (!existsSync(dir)) throw new Error("回收站条目不存在或已清理");
  const meta = readMeta(dir);
  const sid = String(meta?.["sid"] ?? "").trim();
  if (!meta || !sid) throw new Error("回收站条目缺少元数据");
  const safe = safeSid(sid);
  const storeTarget = resolve(STORE_DIR, safe + ".json");
  if (existsSync(storeTarget)) throw new Error("同名会话已存在，无法恢复：" + sid);
  movePath(join(dir, "session_store", safe + ".json"), storeTarget);
  movePath(join(dir, "sessions", safe), resolve(SESSIONS_ROOT, safe));
  movePath(join(dir, "uploads", safe), uploadDir(sid));
  for (const name of trajectoryNames(sid)) {
    movePath(join(dir, "trajectory", name), resolve(DATA_DIR, "trajectory", name));
  }
  const savesDst = resolve(DATA_DIR, "saves", safe);
  movePath(join(dir, "saves", safe + ".json"), savesDst + ".json");
  movePath(join(dir, "saves", safe), savesDst);
  let idx: SessionsIndex = {} as SessionsIndex;
  try {
    const raw = JSON.parse(readFileSync(INDEX_FILE, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) idx = raw as SessionsIndex;
  } catch {
    /* 索引损坏时重建 */
  }
  const order = (Array.isArray(idx.order) ? idx.order : []).map(String).filter(Boolean);
  if (!order.includes(sid)) {
    const wanted = meta["order_index"] == null ? 0 : Number(meta["order_index"]);
    const at = Number.isFinite(wanted) ? Math.max(0, Math.min(order.length, Math.trunc(wanted))) : 0;
    order.splice(at, 0, sid);
  }
  idx.order = order;
  idx.deleted = (Array.isArray(idx.deleted) ? idx.deleted : []).map(String).filter((x) => x !== sid);
  idx.current = String(idx.current || order[0] || sid);
  idx.saved_at = Date.now() / 1000;
  writeIndexLocked(idx);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  return { sid };
}

/** 清理超过保留期的回收站条目；返回 {removed, bytes}。 */
export function purgeSessionTrash(daysRaw: unknown = 7, nowRaw?: number): { removed: number; bytes: number } {
  const daysNum = Number(daysRaw);
  const days = Number.isFinite(daysNum) && daysNum >= 0 ? daysNum : 7;
  const now = Number.isFinite(Number(nowRaw)) ? Number(nowRaw) : Date.now() / 1000;
  const cutoff = now - days * 86400;
  let names: string[] = [];
  try {
    names = readdirSync(TRASH_ROOT);
  } catch {
    return { removed: 0, bytes: 0 };
  }
  let removed = 0;
  let bytes = 0;
  for (const slot of names) {
    const dir = join(TRASH_ROOT, slot);
    const meta = readMeta(dir);
    const deletedAt = Number(meta?.["deleted_at"] ?? 0) || 0;
    let fallsBack = deletedAt;
    if (!fallsBack) {
      try { fallsBack = statSync(dir).mtimeMs / 1000; } catch { fallsBack = now; }
    }
    if (fallsBack >= cutoff) continue;
    bytes += dirBytes(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* ignore */
    }
  }
  return { removed, bytes };
}
