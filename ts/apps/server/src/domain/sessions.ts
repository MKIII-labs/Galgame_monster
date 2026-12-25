/**
 * 会话读取：启动加载路径。
 *
 * 事实源是 events.jsonl；data/session_store/<sid>.json 只是物化缓存。
 * 事件比缓存新时用事件重建，不回写缓存。
 */
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve, win32 } from "node:path";
import {
  CURRENT_FILE, INDEX_FILE, SESSIONS_ROOT, STORE_DIR, cloneContainers, dropCache, newId, readJson, writeJson,
} from "@gm/shared";
import type { Message, Session, SessionsIndex } from "@gm/shared";
import { latestTs, rebuild, safeSid, seedLast, record, recordAll, recordTail, recordSuffix, dropLast } from "./events.ts";
import { loadConfig } from "./config.ts";
import { annotateBlockRoles, ROLE_RULE_VERSION } from "./chat/blockRoles.ts";
import { logStorageFailure } from "./logger.ts";
const MSG_WINDOW = 40;
const MAX_COMPRESS_MARKS = 50;
const MAX_QMARKS = 20;
const CITE_N_RE = /\[(\d{1,3})\]/g;
let AGG: { current: string; sessions: Session[] } | null = null;
const TOMBSTONES = new Set<string>();
const EVENT_WARN_BYTES = 64 * 1024 * 1024;
// 会话缓存的外部写入探测：记录载入时的 mtime 与本地版本号。
// 只告警不阻断——当前 Python 仍是主写者，先用它统计并发写频率。
const CACHE_MTIME = new Map<string, number>();
const CACHE_REV = new Map<string, number>();
const MTIME_EPS = 0.002;
/** 物化缓存大小（字节）：决定是否可以延后到空闲时写盘。 */
const CACHE_BYTES = new Map<string, number>();
const PENDING_CACHE = new Map<string, ReturnType<typeof setTimeout>>();
const DEFER_CACHE_BYTES = 2 * 1024 * 1024;
const DEFER_CACHE_MS = 80;
export function resetCache(): void {
  flushSessionCaches();
  AGG = null;
  TOMBSTONES.clear();
  CACHE_MTIME.clear();
  CACHE_REV.clear();
  CACHE_BYTES.clear();
}
function storePath(sid: string): string {
  return resolve(STORE_DIR, safeSid(sid) + ".json");
}
type Dict = Record<string, unknown>;
export function ensureSessionKbFields(s: Dict): void {
  if (!("memory" in s) || typeof s["memory"] !== "object" || s["memory"] === null || Array.isArray(s["memory"])) {
    s["memory"] = { nodes: [], edges: [] };
  }
  if (!("kb_ids" in s) || !Array.isArray(s["kb_ids"])) s["kb_ids"] = [];
  if (!("ai_write" in s)) s["ai_write"] = true;
  if (!("use_profile" in s)) s["use_profile"] = true;
  if (!("use_memory" in s)) s["use_memory"] = true;
  if (!("agent_enabled" in s)) s["agent_enabled"] = false;
  if (!("sandbox" in s)) s["sandbox"] = "";
  if (!("scene" in s)) s["scene"] = "general";
  const mem = s["memory"] as Dict;
  if (!Array.isArray(mem["nodes"])) mem["nodes"] = [];
  if (!Array.isArray(mem["edges"])) mem["edges"] = [];
  if (!Array.isArray(mem["families"])) mem["families"] = [];
  if (!("layout_mode" in mem)) mem["layout_mode"] = "stable";
  if (!("layout_version" in mem)) mem["layout_version"] = 1;
  for (const node of mem["nodes"] as unknown[]) {
    if (node && typeof node === "object" && !Array.isArray(node)) {
      const n = node as Dict;
      if (!Array.isArray(n["notes"])) n["notes"] = [];
    }
  }
}
export function normalizeSession(s: unknown): s is Session {
  if (!s || typeof s !== "object" || Array.isArray(s)) return false;
  const row = s as Dict;
  if (!row["id"]) row["id"] = newId();
  if (!("title" in row) || row["title"] == null) row["title"] = "新对话";
  if (!row["updated_at"]) row["updated_at"] = Date.now() / 1000;
  if (!Array.isArray(row["messages"])) row["messages"] = [];
  ensureSessionKbFields(row);
  return true;
}
function newSession(sid?: string): Session {
  const s: Dict = {
    id: sid || newId(), title: "新对话", updated_at: Date.now() / 1000, messages: [],
  };
  ensureSessionKbFields(s);
  return s as Session;
}
function readCache(sid: string): {
  session: Session | null; savedAt: number; mtime: number; rev: number; size: number;
} {
  const path = storePath(sid);
  let mtime = 0;
  let size = 0;
  try {
    const st = statSync(path);
    mtime = st.mtimeMs / 1000;
    size = st.size;
  } catch {
    mtime = 0;
    size = 0;
  }
  const obj = readJson<unknown>(path, null);
  dropCache(path);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { session: null, savedAt: 0, mtime, rev: 0, size };
  }
  const row = obj as Dict;
  const sess = row["session"];
  if (!sess || typeof sess !== "object" || Array.isArray(sess)) {
    return { session: null, savedAt: 0, mtime, rev: 0, size };
  }
  const savedAt = Number(row["saved_at"] ?? 0);
  const rev = Number(row["rev"] ?? 0);
  return {
    session: sess as Session, savedAt: Number.isFinite(savedAt) ? savedAt : 0, mtime, rev: Number.isFinite(rev) ? rev : 0,
    size,
  };
}
function loadOne(sid: string): Session | null {
  if (!sid) return null;
  const cached = readCache(sid);
  CACHE_MTIME.set(sid, cached.mtime);
  CACHE_REV.set(sid, cached.rev);
  if (cached.size) CACHE_BYTES.set(sid, cached.size);
  let sess = cached.session;
  const ts = latestTs(sid);
  if (ts > cached.savedAt + 1e-6) {
    const ev = rebuild(sid);
    if (ev && ev["id"]) sess = ev as Session;
  }
  if (!sess) {
    const ev = rebuild(sid);
    if (ev && ev["id"]) sess = ev as Session;
    if (!sess) return null;
  }
  if (!normalizeSession(sess)) return null;
  seedLast(sess);
  return sess;
}
function readIndex(): SessionsIndex | null {
  const obj = readJson<unknown>(INDEX_FILE, null);
  dropCache(INDEX_FILE);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const idx = obj as SessionsIndex;
  if (Array.isArray(idx.deleted)) {
    for (const x of idx.deleted) {
      if (x) TOMBSTONES.add(String(x));
    }
  }
  return idx;
}
function scanStore(): Session[] {
  const out: Session[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(STORE_DIR);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const s = loadOne(name.slice(0, -".json".length));
    if (s) out.push(s);
  }
  out.sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0));
  return out;
}
function buildAggregate(): { current: string; sessions: Session[] } {
  const idx = readIndex();
  const sessions: Session[] = [];
  const order = idx && Array.isArray(idx.order) ? idx.order.map(String) : [];
  if (idx) {
    for (const sid of order) {
      const s = loadOne(sid);
      if (s) sessions.push(s);
    }
  }
  const known = new Set(sessions.map((s) => String(s.id)));
  const stray: Session[] = [];
  if (idx) {
    let names: string[] = [];
    try {
      names = readdirSync(STORE_DIR);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const sid = name.slice(0, -".json".length);
      if (known.has(sid) || TOMBSTONES.has(sid)) continue;
      const s = loadOne(sid);
      if (s && !known.has(String(s.id))) {
        stray.push(s);
        known.add(String(s.id));
      }
    }
  }
  if (stray.length) {
    stray.sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0));
    sessions.push(...stray);
  }
  if (!sessions.length) sessions.push(...scanStore());
  if (!sessions.length) sessions.push(newSession());
  let cur = String((idx && idx.current) || "");
  if (!sessions.some((s) => String(s.id) === cur)) cur = String(sessions[0].id);
  return { current: cur, sessions };
}
function getAggregate(): { current: string; sessions: Session[] } {
  if (AGG === null) AGG = buildAggregate();
  return AGG;
}
/** current_session.json 侧车优先（只在指向仍存在的会话时生效）。 */
function applyCurrent(data: { current: string; sessions: Session[] }): void {
  const obj = readJson<unknown>(CURRENT_FILE, {});
  const id = obj && typeof obj === "object" && !Array.isArray(obj)
    ? String((obj as Dict)["id"] ?? "")
    : "";
  if (id && data.sessions.some((s) => String(s.id) === id)) data.current = id;
}
/** 旧消息的 block role 规则升级：只处理 rv 落后的消息，升级后下次直接跳过。 */
function upgradeBlockRoles(s: Session): void {
  const row = s as unknown as Dict;
  const msgs = Array.isArray(row["messages"]) ? (row["messages"] as Dict[]) : [];
  for (const m of msgs) {
    if (!m || !Array.isArray(m["blocks"]) || !m["blocks"].length) continue;
    const blocks = m["blocks"] as Dict[];
    const stale = blocks.some((b) => b && b["kind"] === "text" && !(Number(b["rv"]) >= ROLE_RULE_VERSION));
    if (!stale) continue;
    annotateBlockRoles(blocks, Array.isArray(m["tools"]) ? (m["tools"] as Dict[]) : []);
  }
}
export function loadSessions(copy = true): { current: string; sessions: Session[] } {
  const data = getAggregate();
  for (const s of data.sessions) { normalizeSession(s); upgradeBlockRoles(s); }
  if (!data.sessions.some((s) => String(s.id) === data.current)) data.current = String(data.sessions[0].id);
  applyCurrent(data);
  return copy ? (cloneContainers(data) as { current: string; sessions: Session[] }) : data;
}
export function findSession(data: { sessions: Session[] }, sid: unknown,): Session | null {
  const id = String(sid ?? "");
  return data.sessions.find((s) => String(s.id) === id) ?? null;
}
export function loadSession(sid: string, copy = true): Session | null {
  const s = findSession(getAggregate(), sid);
  if (!s) return null;
  normalizeSession(s);
  upgradeBlockRoles(s);
  return copy ? (cloneContainers(s) as Session) : s;
}
// ============================================================
// 精简（对齐 slim_sessions / slim_message_for_client）
// ============================================================
function payloadMsgWindow(defaultLimit = MSG_WINDOW): number {
  try {
    const v = loadConfig()["chat_payload_msg_window"];
    if (v == null) return defaultLimit;
    const n = Number.parseInt(String(v), 10);
    return Number.isFinite(n) ? Math.max(0, n) : defaultLimit;
  } catch {
    return defaultLimit;
  }
}
function normalizeSources(srcs: unknown): Array<Dict> {
  const out: Array<Dict> = [];
  const seen = new Set<string>();
  if (!Array.isArray(srcs)) return out;
  for (const x of srcs) {
    if (!x || typeof x !== "object" || Array.isArray(x)) continue;
    const row = x as Dict;
    const key = String(row["url"] ?? "") || String(row["title"] ?? "");
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push({ ...row });
  }
  return out;
}
function backfillSourceNumbers(srcs: Array<Dict>, content: unknown): boolean {
  if (!srcs.length || srcs.some((x) => x["n"])) return false;
  if (typeof content !== "string") return false;
  const nums = new Set<number>();
  for (const m of content.matchAll(CITE_N_RE)) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1) nums.add(n);
  }
  if (!nums.size || Math.max(...nums) > srcs.length) return false;
  srcs.forEach((x, i) => (x["n"] = i + 1));
  return true;
}
export function slimMessageForClient(m: unknown, slim = false): unknown {
  if (!m || typeof m !== "object" || Array.isArray(m)) return m;
  const out: Dict = { ...(m as Dict) };
  delete out["doc_text"];
  const docs = out["docs"];
  if (Array.isArray(docs) && docs.length) {
    out["docs"] = docs.map((d) => d && typeof d === "object" && !Array.isArray(d)
        ? Object.fromEntries(Object.entries(d as Dict).filter(([k]) => k !== "text"))
        : d,);
  }
  if (slim) {
    for (const k of ["blocks", "tools", "timing", "plan", "usage", "memory", "reasoning", "end_reason", "acceptance_reviews"]) {
      delete out[k];
    }
  }
  if (Array.isArray(out["sources"]) && out["sources"].length) {
    const norm = normalizeSources(out["sources"]);
    backfillSourceNumbers(norm, out["content"]);
    out["sources"] = norm;
    if (out["search"] && typeof out["search"] === "object" && !Array.isArray(out["search"])) {
      out["search"] = { ...(out["search"] as Dict), hits: norm.length };
    }
  }
  return out;
}
function markKey(m: Dict): string {
  const upto = Number.parseInt(String(m["upto"] ?? 0), 10) || 0;
  if (upto > 0) return `u${upto}`;
  return `a${String(m["at"] ?? "")}`;
}
function dedupeCompressMarks(marks: Dict[]): Dict[] {
  const out: Dict[] = [];
  const seen = new Map<string, number>();
  for (const m of marks) {
    const k = markKey(m);
    if (!k) {
      out.push(m);
      continue;
    }
    const pos = seen.get(k);
    if (pos === undefined) {
      seen.set(k, out.length);
      out.push(m);
    } else if ((Number(m["index"] ?? 0) || 0) > (Number(out[pos]["index"] ?? 0) || 0)) {
      out[pos] = m;
    }
  }
  return out;
}
export function compressMarksFor(s: Dict): Dict[] {
  const marks = s["compress_marks"];
  if (Array.isArray(marks) && marks.length) {
    return dedupeCompressMarks(marks.slice(-MAX_COMPRESS_MARKS).filter(
        (m): m is Dict => !!m && typeof m === "object" && !Array.isArray(m),),);
  }
  const upto = Number.parseInt(String(s["summary_upto"] ?? 0), 10) || 0;
  if (s["summary"] && upto > 0) {
    return [{
      at: Math.trunc((Number(s["summary_at"] ?? 0) || 0) * 1000), index: upto, upto, count: upto,
    }];
  }
  return [];
}
/** 作废压缩：摘要已无法与当前消息对齐（编辑 / 删除落在压缩区内）。 */
export function invalidateCompression(s: Dict): number {
  const cut = Number.parseInt(String(s["summary_upto"] ?? 0), 10) || 0;
  s["summary"] = "";
  s["summary_upto"] = 0;
  s["summary_at"] = 0;
  s["summary_mem"] = [];
  s["compress_marks"] = [];
  return cut;
}
/** 消息截断 / 撤回后裁剪压缩标记，避免分隔线指向已删除的位置。 */
export function trimCompressMarks(s: Dict, opts: { dropAfter?: number | null; shiftAfter?: number | null } = {},): void {
  const marks = s["compress_marks"];
  if (!Array.isArray(marks)) return;
  const total = ((s["messages"] as unknown[]) ?? []).length;
  const out: Dict[] = [];
  for (const m of marks) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const row = m as Dict;
    let idx = Number.parseInt(String(row["index"] ?? 0), 10);
    let upto = Number.parseInt(String(row["upto"] ?? 0), 10);
    const at = Number.parseInt(String(row["at"] ?? 0), 10);
    const count = Number.parseInt(String(row["count"] ?? 0), 10);
    if (!Number.isFinite(idx) || !Number.isFinite(upto) || !Number.isFinite(at) || !Number.isFinite(count)) continue;
    if (opts.dropAfter !== undefined && opts.dropAfter !== null && idx > opts.dropAfter) continue;
    if (opts.shiftAfter !== undefined && opts.shiftAfter !== null && idx > opts.shiftAfter) idx -= 1;
    out.push({
      at, index: Math.max(0, Math.min(idx, total)), upto: Math.max(0, Math.min(upto, total)), count: Math.max(0, count),
    });
  }
  s["compress_marks"] = dedupeCompressMarks(out).slice(-MAX_COMPRESS_MARKS);
}
/** Python os.path.normpath 的 Windows 行为（win32.normalize 会保留尾部分隔符） */
function pyNormPath(raw: string): string {
  let n = win32.normalize(raw);
  if (n.length > 1 && n.endsWith("\\") && !/^[A-Za-z]:\\$/.test(n) && !/^\\\\[^\\]+\\[^\\]+\\$/.test(n)) {
    n = n.replace(/\\+$/, "");
  }
  return n;
}
export function normPathCase(p: string): string {
  return pyNormPath(p).toLowerCase();
}
export function sandboxGroup(path: unknown): [string, string] {
  const raw = String(path ?? "").trim();
  if (!raw) return ["", ""];
  const p = pyNormPath(raw);
  const base = p.split(/[\\/]/).filter(Boolean).pop() ?? p;
  return [p.toLowerCase(), base];
}
interface SlimSession {
  id: string;
  title: string;
  updated_at: number;
  pinned: boolean;
  msg_total: number;
  messages: unknown[] | null;
  msg_start: number;
  kb_ids: unknown;
  ai_write: unknown;
  use_profile: unknown;
  use_memory: unknown;
  compress_marks: Dict[];
  qmarks: Array<{ idx: number; label: string; text: string }>;
  agent_enabled: unknown;
  sandbox: unknown;
  sandbox_key: string;
  sandbox_name: string;
  approval_mode: unknown;
  scene: unknown;
  mem_count: number;
}
export function slimSessions(data: { current: string; sessions: Session[] }, msgLimit?: number,
): { current: string; sessions: SlimSession[] } {
  if (!data) return data as unknown as { current: string; sessions: SlimSession[] };
  const limit = msgLimit === undefined ? payloadMsgWindow() : msgLimit;
  const cur = data.current;
  const rows = [...data.sessions].sort((a, b) => (a.pinned ? 0 : 1) - (b.pinned ? 0 : 1));
  const out: SlimSession[] = [];
  for (const s of rows) {
    const msgs = (s.messages ?? []) as Message[];
    const item: SlimSession = {
      id: String(s.id), title: String(s.title ?? ""), updated_at: Number(s.updated_at ?? 0), pinned: Boolean(s.pinned),
      msg_total: msgs.length, messages: null, msg_start: 0, kb_ids: s.kb_ids ?? [], ai_write: s.ai_write ?? true,
      use_profile: s.use_profile ?? true, use_memory: s.use_memory ?? true, compress_marks: compressMarksFor(s as Dict),
      qmarks: [], agent_enabled: s.agent_enabled ?? false, sandbox: s.sandbox ?? "", sandbox_key: "", sandbox_name: "",
      approval_mode: s.approval_mode ?? "ai", scene: s.scene ?? "general",
      mem_count: (((s.memory ?? {}) as Dict)["nodes"] as unknown[] | undefined)?.length ?? 0,
    };
    if (String(s.id) === cur) {
      let n = limit;
      if (!Number.isFinite(n)) n = MSG_WINDOW;
      const start = n > 0 ? Math.max(0, msgs.length - n) : 0;
      item.messages = msgs.slice(start).map((m) => slimMessageForClient(m));
      item.msg_start = start;
    }
    for (const m of (s.qmarks ?? []) as Dict[]) {
      if (!m || typeof m !== "object" || Array.isArray(m)) continue;
      const qi = Number.parseInt(String(m["idx"] ?? ""), 10);
      if (!Number.isFinite(qi)) continue;
      if (qi >= 0 && qi < msgs.length) {
        item.qmarks.push({
          idx: qi, label: String(m["label"] ?? "").slice(0, 40), text: String(m["text"] ?? "").slice(0, 120),
        });
      }
    }
    const [key, name] = sandboxGroup(s.sandbox);
    item.sandbox_key = key;
    item.sandbox_name = name;
    item.agent_enabled = s.agent_enabled ?? false;
    out.push(item);
  }
  return { current: cur, sessions: out };
}
// ============================================================
// 写入：单会话落库 / 整份落库 / 索引 / current 侧车
// ============================================================
function writeCache(s: Session, savedAt?: number): boolean {
  if (!s || !s.id) return false;
  const sid = String(s.id);
  const path = storePath(sid);
  let diskMtime = 0;
  try {
    diskMtime = statSync(path).mtimeMs / 1000;
  } catch {
    diskMtime = 0;
  }
  const known = CACHE_MTIME.get(sid) ?? 0;
  if (known > 0 && diskMtime > known + MTIME_EPS) {
    console.log(
      `[存储] 会话 ${sid} 检测到外部写入（磁盘 ${diskMtime.toFixed(3)} > 载入 ${known.toFixed(3)}），可能有并发写`,
    );
  }
  const rev = (CACHE_REV.get(sid) ?? 0) + 1;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const ok = writeJson(path, { saved_at: savedAt ?? Date.now() / 1000, rev, session: s }, null, false,);
    if (ok) {
      CACHE_REV.set(sid, rev);
      try {
        const st = statSync(path);
        CACHE_MTIME.set(sid, st.mtimeMs / 1000);
        CACHE_BYTES.set(sid, st.size);
      } catch {
        CACHE_MTIME.set(sid, Date.now() / 1000);
      }
    } else {
      logStorageFailure("session_cache", new Error("会话缓存写入失败（重试后仍未落盘）"), { sid });
    }
    return ok;
  } catch (err) {
    logStorageFailure("session_cache", err, { sid });
    return false;
  }
}
export function setCurrent(sid: unknown): void {
  const key = String(sid ?? "").trim();
  if (!key) return;
  writeJson(CURRENT_FILE, { id: key });
}
function isLargeSession(s: Session): boolean {
  const sid = String(s.id);
  const bytes = CACHE_BYTES.get(sid) || 0;
  if (bytes > DEFER_CACHE_BYTES) return true;
  if (!bytes) {
    const row = s as unknown as Dict;
    const msgs = Array.isArray(row["messages"]) ? (row["messages"] as unknown[]) : [];
    return msgs.length >= 300;
  }
  return false;
}
function flushSessionCache(sid: string): void {
  const data = AGG;
  if (!data) return;
  const s = findSession(data, sid);
  if (!s) return;
  writeCache(s);
}
/** 立即写出所有延后的物化缓存（退出 / 冷路径写整库前调用）。 */
export function flushSessionCaches(): void {
  if (!PENDING_CACHE.size) return;
  for (const [sid, timer] of [...PENDING_CACHE.entries()]) {
    clearTimeout(timer);
    PENDING_CACHE.delete(sid);
    try { flushSessionCache(sid); } catch { /* 忽略单条失败 */ }
  }
}
/** 大会话的物化缓存延后到事件循环空闲再写：事件已同步落盘（事实源），
    读时若缓存落后会由事件重建；小会话保持同步写，不改变既有落盘时序。 */
function writeCacheDeferred(s: Session): void {
  if (!s || !s.id) return;
  if (!isLargeSession(s)) { writeCache(s); return; }
  const sid = String(s.id);
  const prev = PENDING_CACHE.get(sid);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    PENDING_CACHE.delete(sid);
    try { flushSessionCache(sid); } catch (err) { logStorageFailure("session_cache", err, { sid }); }
  }, DEFER_CACHE_MS);
  if (timer && typeof timer.unref === "function") timer.unref();
  PENDING_CACHE.set(sid, timer);
}
/** 热路径落库：先追加事件、再写物化缓存（事件是事实源）。 */
export function saveSession(s: Session, cache = true): void {
  if (!s || !s.id) return;
  record(s);
  if (cache) writeCacheDeferred(s);
}
function writeIndex(data: { current: string; sessions: Session[] }): boolean {
  const order = (data.sessions ?? []).filter((s) => s && s.id)
    .map((s) => String(s.id));
  const deleted = [...TOMBSTONES].sort().slice(-1000);
  return writeJson(INDEX_FILE, {
      current: String(data.current ?? ""), order, deleted, saved_at: Date.now() / 1000,
    }, null, false,);
}
/** 只写索引（顺序 / current / 墓碑），不重写任何会话缓存。 */
export function saveIndex(): boolean {
  return writeIndex(getAggregate());
}
export function cacheSessions(data: { current: string; sessions: Session[] }): boolean {
  if (!data || !Array.isArray(data.sessions)) return false;
  AGG = data;
  return true;
}
/** 冷路径落库：写 index + 每个会话的物化缓存（热路径用 saveSession）。 */
export function saveSessions(data: { current: string; sessions: Session[]; saved_at?: number }): boolean {
  if (!data) return false;
  flushSessionCaches();
  recordAll(data.sessions ?? []);
  data.saved_at = Date.now() / 1000;
  let ok = true;
  for (const s of data.sessions ?? []) {
    if (!s || !s.id) continue;
    if (!writeCache(s, data.saved_at)) ok = false;
  }
  if (!writeIndex(data)) {
    ok = false;
    logStorageFailure("sessions_index", new Error("会话索引写入失败（重试后仍未落盘）"));
  }
  try {
    const cur = String(data.current ?? "");
    const old = String((readJson<unknown>(CURRENT_FILE, {}) as Record<string, unknown>)?.["id"] ?? "");
    if (cur && cur !== old) setCurrent(cur);
  } catch {
    /* ignore */
  }
  AGG = data;
  return ok;
}
/** 读-改-写单个会话：只落这一条（事件 + 物化缓存）。fn 返回错误文本。 */
export function mutateSession(sid: unknown, fn: (s: Session) => string, opts: { cache?: boolean } = {},
): [Session | null, string] {
  const key = String(sid ?? "");
  if (!key) return [null, "not found"];
  const data = getAggregate();
  const s = findSession(data, key);
  if (!s) return [null, "not found"];
  const err = fn(s) || "";
  // cache=false：只追加事件（事实源），跳过整份物化缓存重写。
  // 检查点这类高频调用用它，避免每个工具轮都把几十 MB 的会话重新序列化一遍。
  if (!err) saveSession(s, opts.cache !== false);
  return [s, err];
}
/**
 * 末尾后缀型更新（对话收尾用）：fn 返回 { err, baseIndex }，只把 baseIndex 起的末尾变化增量落库；
 * 快路径不适用时自动回退 record()；物化缓存仍按原规则写。
 */
export function mutateSessionSuffix(
  sid: unknown, fn: (s: Session) => { err?: string; baseIndex?: number },
): [Session | null, string] {
  const key = String(sid ?? "");
  if (!key) return [null, "not found"];
  const s = findSession(getAggregate(), key);
  if (!s) return [null, "not found"];
  const res = fn(s) || {};
  const err = res.err || "";
  if (!err) {
    const ts = res.baseIndex !== undefined ? recordSuffix(s, res.baseIndex) : null;
    if (ts === null) record(s);
    writeCacheDeferred(s);
  }
  return [s, err];
}
/**
 * 末尾 `_progress` 检查点：替换 / 追加内存会话末尾快照，并走增量事件快速路径落库。
 * 不深拷贝整份会话、不扫描历史消息；快速路径不适用时自动退回 record()。
 */
export function mutateProgress(sid: unknown, snap: Dict): [Session | null, string] {
  const key = String(sid ?? "");
  if (!key) return [null, "not found"];
  const s = findSession(getAggregate(), key);
  if (!s) return [null, "not found"];
  const r = s as unknown as Dict;
  if (!Array.isArray(r["messages"])) r["messages"] = [];
  const msgs = r["messages"] as Dict[];
  while (msgs.length) {
    const last = msgs[msgs.length - 1];
    if (!last || typeof last !== "object" || Array.isArray(last) || !(last as Dict)["_progress"]) break;
    msgs.pop();
  }
  msgs.push(snap);
  const ts = recordTail(s, msgs.length - 1);
  if (ts === null) record(s);
  return [s, ""];
}
/** 结构型修改会话列表（新建 / 删除 / 排序）：只换内存读模型，不写盘。 */
export function mutateSessions(fn: (data: { current: string; sessions: Session[] }) => string,
): [{ current: string; sessions: Session[] }, string] {
  const data = loadSessions();
  const err = fn(data) || "";
  if (!err) cacheSessions(data);
  return [data, err];
}
/** 按 ids 的顺序重排这些会话的相对位置；返回错误文本。 */
export function reorderSessions(data: { current: string; sessions: Session[] }, ids: unknown,): string {
  const rows = data?.sessions ?? [];
  const index = new Map<string, number>();
  rows.forEach((s, i) => index.set(String(s.id ?? ""), i));
  const want: string[] = [];
  for (const x of (ids as unknown[]) ?? []) {
    const sid = String(x ?? "").trim();
    if (!sid || !index.has(sid)) return `有会话不存在：${sid || "(空)"}`;
    if (want.includes(sid)) return `会话 id 重复：${sid}`;
    want.push(sid);
  }
  if (!want.length) return "缺少要排序的会话";
  const slots = want.map((sid) => index.get(sid)!).sort((a, b) => a - b);
  const picked = want.map((sid) => rows[index.get(sid)!]);
  slots.forEach((slot, i) => {
    rows[slot] = picked[i];
  });
  return "";
}
/** 软删除：会话文件已移入回收站时，只做隐藏/墓碑/内存清理，不物理删除磁盘文件。 */
export function markSessionDeleted(sid: unknown): void {
  const key = String(sid ?? "").trim();
  if (!key) return;
  TOMBSTONES.add(key);
  dropLast(key);
  dropCache(storePath(key));
  if (AGG) {
    const rows = AGG.sessions.filter((s) => String(s.id) !== key);
    if (rows.length !== AGG.sessions.length) {
      AGG.sessions = rows;
      writeIndex(AGG);
    }
  }
}
export { MSG_WINDOW, SESSIONS_ROOT };
/** 撤回 / 删除消息后同步「提问标记」下标（对齐 trim_qmarks）。 */
export function trimQmarks(s: Dict, opts: { dropAfter?: number | null; shiftAfter?: number | null } = {},): void {
  const marks = s["qmarks"];
  if (!Array.isArray(marks)) return;
  const out: Dict[] = [];
  for (const m of marks) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const row = m as Dict;
    const raw = row["idx"];
    let idx: number;
    if (typeof raw === "number" && Number.isFinite(raw)) idx = Math.trunc(raw);
    else if (typeof raw === "string" && /^[+-]?\d+$/.test(raw.trim())) idx = parseInt(raw.trim(), 10);
    else continue;
    if (opts.dropAfter !== undefined && opts.dropAfter !== null && idx > opts.dropAfter) continue;
    if (opts.shiftAfter !== undefined && opts.shiftAfter !== null && idx > opts.shiftAfter) idx -= 1;
    if (idx < 0) continue;
    out.push({
      idx, label: String(row["label"] ?? "").slice(0, 40), text: String(row["text"] ?? "").slice(0, 120),
      at: Number(row["at"] ?? 0) || 0,
    });
  }
  const byIdx = new Map<number, Dict>();
  for (const m of out) byIdx.set(m["idx"] as number, m);
  s["qmarks"] = [...byIdx.keys()].sort((a, b) => a - b).map((k) => byIdx.get(k)!)
    .slice(-MAX_QMARKS);
}
/** 会话标题 → 安全文件名（对齐 export_md._md_name）。 */
export function mdName(name: unknown, fallback: string): string {
  const s = String(name ?? "").replace(/[\\/:*?"<>|\r\n\t]+/g, "_").trim().replace(/^[. ]+|[. ]+$/g, "");
  return (s || fallback).slice(0, 60);
}
/** 把一条会话导出成 Markdown（对齐 export_md.session_markdown）。 */
export function sessionMarkdown(s: Session | Dict): string {
  const row = s as Dict;
  const out: string[] = ["# " + String(row["title"] || "新对话"), ""];
  const msgs = (row["messages"] as unknown[]) ?? [];
  out.push("- 导出时间：" + strftimeMinute());
  out.push("- 消息数：" + msgs.length);
  out.push("");
  for (const m of msgs) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const msg = m as Dict;
    if (msg["role"] === "system") continue;
    const who = msg["role"] === "user" ? "我" : "AI";
    out.push("### " + who);
    out.push("");
    const body = String(msg["content"] ?? "").trim();
    if (body) {
      out.push(body);
      out.push("");
    }
    let docs = Array.isArray(msg["docs"]) ? (msg["docs"] as unknown[]) : null;
    if (!docs || !docs.length) docs = msg["doc"] && typeof msg["doc"] === "object" ? [msg["doc"]] : [];
    for (const doc of docs) {
      if (doc && typeof doc === "object" && !Array.isArray(doc) && (doc as Dict)["name"]) {
        out.push("> 附件：" + String((doc as Dict)["name"]));
        out.push("");
      }
    }
    const vs = msg["vision"];
    if (vs) {
      out.push("> 图片识别：" + String(vs).replace(/\n/g, " ").trim());
      out.push("");
    }
    let ims = Array.isArray(msg["images"]) ? (msg["images"] as unknown[]) : null;
    if (!ims || !ims.length) ims = msg["image"] && typeof msg["image"] === "object" ? [msg["image"]] : [];
    for (const im of ims) {
      if (im && typeof im === "object" && !Array.isArray(im) && (im as Dict)["name"]) {
        out.push("![图片](uploads/" + String((im as Dict)["name"]) + ")");
        out.push("");
      }
    }
    if (msg["interrupted"]) {
      out.push("> ⚠️ 这条回复曾被中断（可在应用里点「继续输出」）");
      out.push("");
    }
  }
  return out.join("\n");
}
function strftimeMinute(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}`;
}
// ---------------- 会话分叉 ----------------
const BRANCH_FIELDS = ["title", "messages", "summary", "summary_upto", "kb_ids",
  "ai_write", "memory", "use_profile", "use_memory"];
function pyInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}
/**
 * 按消息位置分叉：以当前会话的前 upto 条消息复制出新会话（原会话不动）。
 * 返回 [新会话 id, 错误]。
 */
export function branchAt(data: { current: string; sessions: Session[] }, s: Session | Dict, uptoIn: unknown,
): [string, string] {
  const row = s as Dict;
  const msgs = ((row["messages"] as unknown[]) ?? []) as unknown[];
  const parsed = pyInt(uptoIn);
  if (parsed === null) return ["", "消息位置无效"];
  const upto = Math.max(0, Math.min(parsed, msgs.length));
  if (upto <= 0) return ["", "消息位置无效"];
  const base = String(row["title"] || "对话") + " · 分支";
  const exist = new Set(((data.sessions as unknown[]) ?? []).map((x) => String((x as Dict)?.["title"] ?? "")),);
  let n = 1;
  while (exist.has(`${base}${n}`)) n += 1;
  const ns: Dict = {};
  for (const key of BRANCH_FIELDS) {
    if (key in row) ns[key] = cloneContainers(row[key]);
  }
  ns["messages"] = cloneContainers(msgs.slice(0, upto));
  const cut = pyInt(ns["summary_upto"]) ?? 0;
  if (cut > upto) {
    // 摘要覆盖了被切掉的消息 → 清空，避免摘要指向不存在的历史
    ns["summary"] = "";
    ns["summary_upto"] = 0;
  } else {
    ns["summary_upto"] = cut;
  }
  ns["id"] = newId();
  ns["title"] = `${base}${n}`;
  ns["updated_at"] = Date.now() / 1000;
  ensureSessionKbFields(ns);
  data.sessions.unshift(ns as unknown as Session);
  data.current = String(ns["id"]);
  return [String(ns["id"]), ""];
}
// ---------------- 存储指标 ----------------
const STATS_TTL = 30;
const STATS_CACHE: { at: number; data: Dict | null } = { at: 0, data: null };
/**
 * 只读存储指标（带短 TTL）：会话数 / 缓存体积 / 事件体积 / 孤儿目录。
 * 只 stat 不解析内容。
 */
function isRecord(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
/**
 * 进程启动时的会话恢复（对齐 Python `sessions.startup_recover`）：
 * 1) 合并「断点恢复误标」留下的重复 assistant；
 * 2) 把上次中断留下的 `_progress` 快照转成可继续任务。
 *
 * 只在启动时调用一次；liveIds 里的会话跳过，避免把正在生成的快照标成中断。
 */
export function startupRecover(liveIds: Iterable<string> = []): Dict {
  const live = new Set(Array.from(liveIds, (x) => String(x)));
  const data = loadSessions(false) as unknown as {
    current: string; sessions: Dict[];
  };
  let merged = 0;
  let marked = 0;
  for (const s of data.sessions ?? []) {
    if (!isRecord(s)) continue;
    const sid = String(s["id"] ?? "");
    if (sid && live.has(sid)) continue;
    const msgs = Array.isArray(s["messages"]) ? (s["messages"] as Dict[]) : [];
    // 合并重复：前一条是中断/resume，后一条以它为前缀且更长
    for (let i = 0; i + 1 < msgs.length;) {
      const a = msgs[i] ?? {};
      const b = msgs[i + 1] ?? {};
      const ac = String(a["content"] ?? "");
      const bc = String(b["content"] ?? "");
      const aEnd = isRecord(a["end_reason"]) ? a["end_reason"] : {};
      const resumeDup = a["role"] === "assistant" && b["role"] === "assistant"
        && (Boolean(a["interrupted"]) || aEnd["kind"] === "resume")
        && Boolean(ac) && bc.startsWith(ac) && bc.length >= ac.length;
      if (resumeDup) {
        msgs.splice(i, 1);
        merged += 1;
        continue;
      }
      i += 1;
    }
    // 标记可继续
    const last = msgs[msgs.length - 1];
    if (isRecord(last) && last["role"] === "assistant" && last["_progress"]) {
      delete last["_progress"];
      last["interrupted"] = true;
      last["end_reason"] = {
        kind: "resume", text: "上次运行中途退出，任务未完成。可以点「继续任务」从断点接着做。", action: "resume",
      };
      s["resume_pending"] = true;
      marked += 1;
    }
  }
  if (merged || marked) {
    saveSessions(data as unknown as { current: string; sessions: Session[] });
    console.log(`[会话] 断点恢复：合并 ${merged} 条重复，标记 ${marked} 个可继续`);
  }
  return { merged, marked };
}
export function storageStats(ttl = STATS_TTL): Dict {
  const now = Date.now() / 1000;
  if (STATS_CACHE.data && now - STATS_CACHE.at < ttl) return { ...STATS_CACHE.data };
  let cacheBytes = 0;
  try {
    for (const name of readdirSync(STORE_DIR)) {
      const p = resolve(STORE_DIR, name);
      try {
        const st = statSync(p);
        if (st.isFile()) cacheBytes += st.size;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  const idx = readIndex() ?? ({} as SessionsIndex);
  const order = Array.isArray(idx.order) ? idx.order.map((x) => String(x)) : [];
  const known = new Set(order);
  for (const t of TOMBSTONES) known.add(t);
  let eventBytes = 0;
  let backupBytes = 0;
  let largestEvent = 0;
  let orphans = 0;
  let names: string[] = [];
  try {
    names = readdirSync(SESSIONS_ROOT);
  } catch {
    names = [];
  }
  for (const name of names) {
    const d = resolve(SESSIONS_ROOT, name);
    try {
      if (!statSync(d).isDirectory()) continue;
    } catch {
      continue;
    }
    let cur = 0;
    for (const fn of ["events.jsonl", "events.1.jsonl"]) {
      try {
        const sz = statSync(resolve(d, fn)).size;
        cur += sz;
        if (fn === "events.1.jsonl") backupBytes += sz;
      } catch {
        /* ignore */
      }
    }
    eventBytes += cur;
    largestEvent = Math.max(largestEvent, cur);
    if (!known.has(name)) orphans += 1;
  }
  const data: Dict = {
    sessions: order.length, current: String(idx.current ?? ""), cache_bytes: cacheBytes, event_bytes: eventBytes,
    event_backup_bytes: backupBytes, largest_event_bytes: largestEvent, event_warn: largestEvent >= EVENT_WARN_BYTES,
    orphan_dirs: orphans, tombstones: TOMBSTONES.size,
  };
  STATS_CACHE.at = now;
  STATS_CACHE.data = data;
  return { ...data };
}
