/**
 * 统一记忆：对齐 app/memory.py。
 *
 * 图谱是源，memory_items 是镜像：写入优先写回图谱（画像 / 会话 / 知识库），
 * 再同步索引；知识库 / 笔记 / 会话变化后，下次搜索会自动重建索引。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  KB_DIR, KB_INDEX, NOTES_DIR, SESSIONS_ROOT, STORE_DIR,
} from "@gm/shared";
import { clipText } from "./textclip.ts";
import { getDb, initDb } from "./db.ts";
import {
  applyMemoryOps, getProfileKb, profileKbId, PROFILE_INJECT_LIMIT,
  injectBudget,
} from "./knowledge.ts";
import { loadKb, loadKbIndex } from "./kb.ts";
import { allNotes, noteTitle } from "./notes.ts";
import { findSession, loadSessions } from "./sessions.ts";
import { normalizeTags, tagList } from "./tags.ts";
import { tokens as textmatchTokens } from "./textmatch.ts";
import { estimateTokens } from "./tokens.ts";

type Dict = Record<string, unknown>;

export const MAX_TEXT = 4000;
export const MAX_ITEMS = 3000;
export const MIRROR_SOURCES = ["kb", "session", "note"];

/** signature() 的短 TTL 缓存：避免每次检索都 stat 一遍所有 KB / 笔记 / 会话文件。 */
const SIG_TTL_MS = 2000;
let sigCache: { at: number; value: string } | null = null;

function invalidateSignature(): void {
  sigCache = null;
}

/**
 * 倒排索引：字符二元组 → 条目 id。
 *
 * 检索侧是子串匹配（includes），所以索引键取字符二元组而不是分词 token：
 * 任何长度 ≥2 的查询 token 只要出现在某条目的 text/tags 里，就必然命中它的首二元组，
 * 这样候选集是原过滤结果的超集，再走原有过滤/评分/排序，语义不变。
 * 键的规模与 MAX_ITEMS 对齐（只索引检索可见的最新 MAX_ITEMS 条），不会无界增长。
 */
interface MemoryIndex {
  /** 二元组 → 条目 id 集合（候选集来源）。 */
  postings: Map<string, Set<string>>;
  /** 条目 id → 它写入过的二元组（增量删除用）。 */
  keys: Map<string, string[]>;
}

let memIndex: MemoryIndex | null = null;

function indexKeysOf(row: Dict): string[] {
  const text = (String(row["text"] ?? "") + "\n" + String(row["tags"] ?? "")).toLowerCase();
  const out = new Set<string>();
  for (let i = 0; i + 1 < text.length; i += 1) out.add(text.slice(i, i + 2));
  return [...out];
}

function indexAdd(idx: MemoryIndex, id: string, keys: string[]): void {
  idx.keys.set(id, keys);
  for (const key of keys) {
    let ids = idx.postings.get(key);
    if (!ids) {
      ids = new Set<string>();
      idx.postings.set(key, ids);
    }
    ids.add(id);
  }
}

function indexRemove(idx: MemoryIndex, id: string): void {
  const keys = idx.keys.get(id);
  if (!keys) return;
  for (const key of keys) {
    const ids = idx.postings.get(key);
    if (!ids) continue;
    ids.delete(id);
    if (!ids.size) idx.postings.delete(key);
  }
  idx.keys.delete(id);
}

export function rebuildSearchIndex(): void {
  const idx: MemoryIndex = { postings: new Map(), keys: new Map() };
  const rows = getDb().query(
    `SELECT id,text,tags FROM memory_items ORDER BY updated_at DESC LIMIT ${MAX_ITEMS}`,
  ).all() as Dict[];
  for (const row of rows) indexAdd(idx, String(row["id"] ?? ""), indexKeysOf(row));
  memIndex = idx;
}

function ensureIndex(): void {
  if (!memIndex) rebuildSearchIndex();
}

function nowSec(): number {
  return Date.now() / 1000;
}

function clip(text: unknown, n = MAX_TEXT): string {
  return clipText(String(text ?? "").trim(), n);
}

function firstLine(text: unknown, n = 60): string {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (t) return clipText(t, n);
  }
  return clipText(String(text ?? "").trim(), n);
}

function intOr(v: unknown, fallback = 0): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

// ------------------------------------------------------------
// 索引保鲜
// ------------------------------------------------------------

function walkMd(dir: string, out: string[]): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const abs = resolve(dir, name);
    try {
      const st = statSync(abs);
      if (st.isDirectory()) walkMd(abs, out);
      else if (name.toLowerCase().endsWith(".md")) out.push(abs);
    } catch {
      /* ignore */
    }
  }
}

function signature(): string {
  const cachedAt = Date.now();
  if (sigCache && cachedAt - sigCache.at < SIG_TTL_MS) return sigCache.value;
  const paths: string[] = [];
  try {
    if (existsSync(KB_INDEX)) paths.push(KB_INDEX);
    try {
      for (const name of readdirSync(KB_DIR)) {
        if (name.toLowerCase().endsWith(".json")) paths.push(resolve(KB_DIR, name));
      }
    } catch {
      /* ignore */
    }
    walkMd(NOTES_DIR, paths);
    paths.push(resolve(SESSIONS_ROOT, "index.json"));
    try {
      for (const name of readdirSync(STORE_DIR)) {
        if (name.toLowerCase().endsWith(".json")) paths.push(resolve(STORE_DIR, name));
      }
    } catch {
      /* ignore */
    }
  } catch {
    /* ignore */
  }
  const parts: string[] = [];
  for (const p of [...new Set(paths)].sort()) {
    try {
      const st = statSync(p);
      parts.push(`${p}:${Math.trunc(st.mtimeMs * 1e6)}:${st.size}`);
    } catch {
      /* ignore */
    }
  }
  const value = createHash("sha1").update(parts.join("\n"), "utf8").digest("hex");
  sigCache = { at: cachedAt, value };
  return value;
}

function loadSig(): string {
  const row = getDb().query(
    "SELECT value FROM memory_meta WHERE key='index_sig'",
  ).get() as Dict | null;
  return row ? String(row["value"] ?? "") : "";
}

function saveSig(sig: string): void {
  getDb().query(
    "INSERT INTO memory_meta (key,value) VALUES ('index_sig',?) "
    + "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(sig);
}

export function ensureFresh(force = false): boolean {
  initDb();
  const sig = signature();
  if (!force && loadSig() === sig) return false;
  reindex();
  return true;
}

// ------------------------------------------------------------
// 写入
// ------------------------------------------------------------

export interface RememberOptions {
  type?: string;
  importance?: number;
  scope?: string;
  source?: string;
  sourceId?: string;
  tags?: string;
}

/** 写一条「索引级」记忆（不进入知识图谱）。 */
export function remember(text: unknown, opts: RememberOptions = {}): Dict | null {
  initDb();
  const body = clip(text);
  if (!body) return null;
  const source = ["manual", "task", "kb", "session"].includes(String(opts.source ?? ""))
    ? String(opts.source) : "manual";
  const sourceId = String(opts.sourceId ?? "") || ("m_" + randHex(10));
  const title = firstLine(body);
  const now = nowSec();
  const importance = Math.max(0.0, Math.min(1.0, Number(opts.importance ?? 0.5) || 0.5));
  const db = getDb();
  db.query(
    "INSERT INTO memory_items (id,scope,source,source_id,type,title,text,tags,"
    + "importance,created_at,updated_at,last_used_at,use_count) "
    + "VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0) "
    + "ON CONFLICT(source,source_id,text) DO UPDATE SET "
    + "title=excluded.title, importance=excluded.importance, "
    + "tags=excluded.tags, updated_at=excluded.updated_at",
  ).run(
    "m_" + randHex(12), String(opts.scope || "global"), source, sourceId,
    String(opts.type || "fact"), title, body, normalizeTags(opts.tags),
    importance, now, now,
  );
  const row = db.query(
    "SELECT * FROM memory_items WHERE source=? AND source_id=? AND text=?",
  ).get(source, sourceId, body) as Dict | null;
  invalidateSignature();
  if (row && memIndex) {
    const id = String(row["id"] ?? "");
    // 超上限时整体重建，顺便把被挤出检索窗口的旧条目清掉。
    if (memIndex.keys.size >= MAX_ITEMS) rebuildSearchIndex();
    else {
      indexRemove(memIndex, id);
      indexAdd(memIndex, id, indexKeysOf(row));
    }
  }
  return row ? { ...row } : null;
}

function randHex(n: number): string {
  return randomBytes(Math.ceil(n / 2)).toString("hex").slice(0, n);
}

function resolveTarget(target: unknown, type: unknown, kbId: unknown): string {
  const t = String(target ?? "auto").trim() || "auto";
  if (t !== "auto") return t;
  if (type === "preference") return "profile";
  if (type === "note") return kbId ? "kb:" + String(kbId) : "session";
  return "session";
}

function categoryOf(type: unknown, target: string): string {
  if (type === "preference") return target === "profile" ? "喜好" : "偏好";
  return ({ fact: "其他", event: "事件", note: "笔记", task: "任务" } as Record<string, string>)[
    String(type || "fact")
  ] ?? "其他";
}

export interface AddMemoryOptions {
  type?: string;
  target?: string;
  sessionId?: string;
  kbId?: string;
  importance?: number;
  tags?: string;
  limit?: number | string;
}

/** 把一条记忆写回图谱（画像 / 本会话 / 指定知识库），并同步索引。 */
export function addMemory(text: unknown, opts: AddMemoryOptions = {}): Dict {
  initDb();
  const body = clip(text);
  if (!body) throw new Error("内容不能为空");
  const type = opts.type ?? "fact";
  let t = resolveTarget(opts.target, type, opts.kbId);
  const lines = body.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const title = (lines[0] ?? body).slice(0, 60);
  const content = lines.length > 1 ? lines.slice(1).join("\n").trim() : "";
  const category = categoryOf(type, t);
  const tags = tagList(opts.tags);
  const sid = String(opts.sessionId ?? "");

  if (t === "global") {
    const it = remember(body, { type, importance: opts.importance, tags: opts.tags });
    return {
      target: "global", source_name: "全局记忆", item: it,
      node_id: "", kb_id: "", problems: [],
    };
  }

  let s: Dict | null = null;
  if (sid) s = findSession(loadSessions(false), sid) as unknown as Dict | null;
  if (t === "session" && !s) {
    t = "global";
    const it = remember(body, { type, importance: opts.importance, tags: opts.tags });
    return {
      target: "global", source_name: "全局记忆", item: it,
      node_id: "", kb_id: "", problems: ["没有当前会话，已写入全局记忆"],
    };
  }

  let scopeKey: string;
  let allowed: string[];
  let sourceName: string;
  let kbId = "";
  if (t === "profile") {
    scopeKey = getProfileKb();
    allowed = [scopeKey];
    sourceName = "用户画像";
    kbId = scopeKey;
  } else if (t.startsWith("kb:")) {
    scopeKey = t.slice(3);
    const kb = loadKb(scopeKey) as Dict | null;
    if (!kb) throw new Error("知识库不存在");
    allowed = [scopeKey];
    sourceName = String(kb["name"] ?? "") || "知识库";
    kbId = scopeKey;
  } else {
    scopeKey = "session";
    allowed = (Array.isArray(s?.["kb_ids"]) ? (s!["kb_ids"] as unknown[]) : [])
      .map(String).filter((k) => k !== scopeKey);
    sourceName = "本会话记忆";
  }

  const res = applyMemoryOps(sid, allowed, [{
    scope: scopeKey, op: "add", title, content, category, tags,
  }]);
  if (!res.counts["add"] && !res.counts["update"]) {
    throw new Error("写入失败：" + ((res.problems ?? []).join("；") || "未知原因"));
  }
  let nodeId = "";
  const part = (res.changed ?? {})[scopeKey] ?? {};
  for (const kind of ["node_add", "node_update"]) {
    const ids = part[kind] ?? [];
    if (ids.length) {
      nodeId = ids[0];
      break;
    }
  }
  ensureFresh(true);
  invalidateSignature();
  const it = search(title, {
    scope: scopeKey === "session" && sid ? "session:" + sid
      : (scopeKey !== "session" ? "kb:" + scopeKey : ""),
    sources: ["kb", "session"],
    limit: 1,
  });
  return {
    target: scopeKey, source_name: sourceName, node_id: nodeId,
    kb_id: kbId, item: it[0] ?? null, problems: res.problems ?? [],
  };
}

/** 找目标范围内已有的相似条目，供「是否仍然添加」提示。 */
export function similar(text: unknown, opts: AddMemoryOptions = {}): Dict[] {
  const t = resolveTarget(opts.target, opts.type ?? "fact", opts.kbId);
  const toks = new Set(textmatchTokens(text));
  if (!toks.size) return [];
  const limit = Math.max(1, intOr(opts.limit ?? 3, 3));
  if (t === "global") {
    return search(text, { sources: ["manual", "task"], limit }).map((x) => ({
      id: x["id"], title: x["title"] || firstLine(x["text"]), scope: x["scope"],
      source_name: "全局记忆",
    }));
  }
  let scopeKey: string;
  let nodes: Dict[];
  let name: string;
  if (t === "profile") {
    scopeKey = getProfileKb();
    nodes = (((loadKb(scopeKey) as Dict | null)?.["nodes"]) ?? []) as Dict[];
    name = "用户画像";
  } else if (t.startsWith("kb:")) {
    scopeKey = t.slice(3);
    const kb = (loadKb(scopeKey) as Dict | null) ?? {};
    nodes = (kb["nodes"] ?? []) as Dict[];
    name = String(kb["name"] ?? "") || "知识库";
  } else {
    const s = opts.sessionId
      ? findSession(loadSessions(false), opts.sessionId) as unknown as Dict | null
      : null;
    nodes = ((((s?.["memory"] as Dict)?.["nodes"]) ?? [])) as Dict[];
    scopeKey = "session";
    name = "本会话记忆";
  }
  const hits: Dict[] = [];
  for (const n of nodes) {
    const body = ((String(n["title"] ?? "")) + " " + String(n["content"] ?? "")).toLowerCase();
    const overlap = [...toks].filter((x) => body.includes(x)).length;
    if (overlap / Math.max(1, toks.size) >= 0.5) {
      hits.push({
        id: n["id"], title: String(n["title"] ?? ""),
        scope: scopeKey, source_name: name,
      });
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

/** 只允许删除手动/任务来源；镜像条目请回原入口。 */
export function forget(mid: unknown): boolean {
  initDb();
  const id = String(mid ?? "");
  const row = getDb().query("SELECT source FROM memory_items WHERE id=?").get(id) as Dict | null;
  if (!row) return false;
  if (MIRROR_SOURCES.includes(String(row["source"] ?? ""))) return false;
  const res = getDb().query("DELETE FROM memory_items WHERE id=?").run(id);
  const removed = Number(res.changes ?? 0) > 0;
  if (removed) {
    invalidateSignature();
    if (memIndex) indexRemove(memIndex, id);
  }
  return removed;
}

// ------------------------------------------------------------
// 检索
// ------------------------------------------------------------

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i >= 0) {
    n += 1;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

function scoreRow(row: Dict, toks: string[], now: number, scope: string): number {
  const text = String(row["text"] ?? "").toLowerCase();
  const tags = String(row["tags"] ?? "").toLowerCase();
  let score = Number(row["importance"] ?? 0) * 2.0;
  for (const t of toks) {
    score += countOccurrences(text, t) * 1.6;
    if (tags.includes(t)) score += 1.0;
  }
  if (scope && row["scope"] === scope) score += 1.5;
  const ageDays = Math.max(0, (now - Number(row["updated_at"] ?? now)) / 86400);
  score += Math.max(0, 1.0 - ageDays / 90.0);
  score += Math.min(intOr(row["use_count"]), 5) * 0.1;
  return score;
}

function sourceNames(): [Record<string, string>, Record<string, string>] {
  const kbs: Record<string, string> = {};
  for (const k of loadKbIndex().kbs) {
    kbs[String(k["id"] ?? "")] = String(k["name"] ?? "") || "知识库";
  }
  const sessions: Record<string, string> = {};
  for (const s of loadSessions().sessions) {
    sessions[String(s.id ?? "")] = String(s.title ?? "") || "会话";
  }
  return [kbs, sessions];
}

export interface SearchOptions {
  scope?: string;
  sources?: unknown[] | null;
  limit?: number | string;
}

type Db = ReturnType<typeof getDb>;

/** 检索窗口（与原来一致：最新 MAX_ITEMS 条），保持 SQL 返回顺序。 */
function windowIds(db: Db): string[] {
  const rows = db.query(
    `SELECT id FROM memory_items ORDER BY updated_at DESC LIMIT ${MAX_ITEMS}`,
  ).all() as Dict[];
  return rows.map((r) => String(r["id"] ?? ""));
}

function fetchRows(db: Db, ids: string[]): Dict[] {
  const byId = new Map<string, Dict>();
  const CHUNK = 500;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    if (!part.length) continue;
    const placeholders = part.map(() => "?").join(",");
    const rows = db.query(
      `SELECT * FROM memory_items WHERE id IN (${placeholders})`,
    ).all(...part) as Dict[];
    for (const row of rows) byId.set(String(row["id"] ?? ""), { ...row });
  }
  // IN 查询不保证顺序：按窗口顺序回填，保持与全量扫描一致的稳定排序
  return ids.map((id) => byId.get(id)).filter((x): x is Dict => Boolean(x));
}

/**
 * 用倒排索引求候选 id（按窗口顺序）。返回 null 表示索引无法安全缩小候选集，
 * 调用方退回全量逻辑；空集合时同样退回全量，保证结果语义不变。
 */
function candidateIds(toks: string[]): Set<string> | null {
  ensureIndex();
  if (!memIndex) return null;
  const out = new Set<string>();
  for (const tok of toks) {
    // 单字符 token 无法用二元组安全定位（会漏掉孤立单字），退回全量。
    if (tok.length < 2) return null;
    const ids = memIndex.postings.get(tok.slice(0, 2));
    if (ids) for (const id of ids) out.add(id);
  }
  return out;
}

export function search(query: unknown, opts: SearchOptions = {}): Dict[] {
  ensureFresh();
  const toks = textmatchTokens(query);
  const db = getDb();
  // 上限就是 MAX_ITEMS（写入侧会裁剪到 3000 条），不在检索侧再截 800：
  // 否则超过 800 条的旧记忆永远不可能被召回。
  const candidates = toks.length ? candidateIds(toks) : null;
  // 候选集为空说明没有任何 token 命中，同样走全量逻辑兜底。
  const narrowed = candidates && candidates.size
    ? windowIds(db).filter((id) => candidates.has(id))
    : null;
  let items = narrowed && narrowed.length
    ? fetchRows(db, narrowed)
    : (db.query(
      `SELECT * FROM memory_items ORDER BY updated_at DESC LIMIT ${MAX_ITEMS}`,
    ).all() as Dict[]).map((r) => ({ ...r }));
  const sources = Array.isArray(opts.sources) && opts.sources.length
    ? opts.sources.map(String) : null;
  if (sources) items = items.filter((x) => sources.includes(String(x["source"] ?? "")));
  const now = nowSec();
  if (toks.length) {
    const ql = String(query ?? "").toLowerCase();
    items = items.filter((x) => {
      const text = String(x["text"] ?? "").toLowerCase();
      const tags = String(x["tags"] ?? "").toLowerCase();
      return toks.some((t) => text.includes(t) || tags.includes(t))
        || text.includes(ql) || tags.includes(ql);
    });
  }
  const scope = String(opts.scope ?? "");
  items.sort((a, b) => scoreRow(b, toks, now, scope) - scoreRow(a, toks, now, scope));
  const limit = Math.max(1, intOr(opts.limit ?? 20, 20));
  const top = items.slice(0, limit);
  if (top.length) {
    const stmt = db.query(
      "UPDATE memory_items SET last_used_at=?, use_count=use_count+1 WHERE id=?",
    );
    for (const x of top.slice(0, 5)) stmt.run(now, String(x["id"] ?? ""));
  }

  const [kbs, sessions] = sourceNames();
  for (const x of top) {
    x["title"] = x["title"] || firstLine(x["text"]);
    const source = String(x["source"] ?? "");
    if (source === "kb") {
      const kid = String(x["scope"] ?? "").split(":").slice(1).join(":");
      x["source_name"] = kbs[kid] ?? "知识库";
      x["kb_id"] = kid;
    } else if (source === "session") {
      const sid = String(x["scope"] ?? "").split(":").slice(1).join(":");
      x["source_name"] = sessions[sid] ?? "本会话记忆";
      x["kb_id"] = "session";
    } else if (source === "note") {
      x["source_name"] = "笔记库";
      x["note_path"] = x["source_id"] || "";
    } else if (source === "task") {
      x["source_name"] = "任务结果";
    } else {
      x["source_name"] = "手动记忆";
    }
  }
  return top;
}

/** 给系统提示用的「长期记忆」：只取手动/任务来源，避免与知识库检索重复。 */
export function contextBlock(s: Dict | null, query: unknown): string {
  const sid = String((s ?? {})["id"] ?? "");
  const items = search(query, {
    scope: sid ? "session:" + sid : "",
    sources: ["manual", "task"],
    limit: 3,
  });
  if (!items.length) return "";
  const lines = ["【长期记忆】（来自你之前的记录，供参考，不必刻意复述）"];
  for (const it of items) {
    lines.push("- " + clipText(String(it["text"] ?? "").replace(/\n/g, " "), 180));
  }
  return lines.join("\n");
}

// ------------------------------------------------------------
// 重建索引
// ------------------------------------------------------------

/** 把知识库节点、笔记与会话记忆镜像进 memory_items。返回统计。 */
export function reindex(): Dict {
  invalidateSignature();
  const db = getDb();
  db.query("DELETE FROM memory_items WHERE source IN ('kb','session','note')").run();
  let count = 0;
  const now = nowSec();
  const stmt = db.query(
    "INSERT OR IGNORE INTO memory_items (id,scope,source,source_id,type,"
    + "title,text,tags,importance,created_at,updated_at,last_used_at,use_count) "
    + "VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0)",
  );

  for (const meta of loadKbIndex().kbs) {
    const kb = loadKb(meta["id"]) as Dict | null;
    if (!kb) continue;
    const scope = "kb:" + String(kb["id"] ?? "");
    for (const node of ((kb["nodes"] ?? []) as Dict[])) {
      if (count >= MAX_ITEMS) break;
      const title = String(node["title"] ?? "").trim();
      const content = String(node["content"] ?? "").trim();
      const text = clip((title + "\n" + content).trim());
      if (!text) continue;
      const tags = [String(node["category"] ?? "")]
        .concat(((node["tags"] ?? []) as unknown[]).map(String)).join(" ");
      const cat = String(node["category"] ?? "");
      const ntype = (cat === "喜好" || cat === "偏好") ? "preference"
        : (cat === "事件" ? "event" : "note");
      stmt.run(
        "m_" + randHex(12), scope, "kb", String(node["id"] ?? ""), ntype,
        title, text, tags, 0.45, Number(node["created_at"] ?? now) || now, now,
      );
      count += 1;
    }
  }

  for (const [rel, content] of Object.entries(allNotes())) {
    if (count >= MAX_ITEMS) break;
    const title = noteTitle(rel);
    const text = clip((title + "\n" + (content || "")).trim());
    if (!text) continue;
    stmt.run(
      "m_" + randHex(12), "note", "note", rel, "note",
      title, text, "笔记", 0.4, now, now,
    );
    count += 1;
  }

  for (const s of loadSessions().sessions) {
    if (count >= MAX_ITEMS) break;
    const sid = String(s.id ?? "");
    const nodes = (((s.memory ?? {}) as Dict)["nodes"] ?? []) as Dict[];
    for (const node of nodes) {
      const title = String(node["title"] ?? "").trim();
      const content = String(node["content"] ?? "").trim();
      const text = clip((title + "\n" + content).trim());
      if (!text) continue;
      const cat = String(node["category"] ?? "");
      const ntype = (cat === "喜好" || cat === "偏好") ? "preference"
        : (cat === "事件" ? "event" : "fact");
      stmt.run(
        "m_" + randHex(12), "session:" + sid, "session", String(node["id"] ?? ""),
        ntype, title, text, cat, 0.5, Number(node["created_at"] ?? now) || now, now,
      );
      count += 1;
    }
  }
  saveSig(signature());
  rebuildSearchIndex();
  return { mirrored: count, total: Number((stats()["total"] as number) || 0) };
}

export function stats(): Dict {
  initDb();
  const db = getDb();
  const totalRow = db.query("SELECT COUNT(*) AS n FROM memory_items").get() as Dict;
  const rows = db.query(
    "SELECT source, COUNT(*) AS n FROM memory_items GROUP BY source",
  ).all() as Dict[];
  const bySource: Record<string, number> = {};
  for (const r of rows) bySource[String(r["source"] ?? "")] = intOr(r["n"]);
  return { total: intOr(totalRow["n"]), by_source: bySource };
}

/** 估算「会话记忆 / 用户画像」注入时的 token 负担（只读索引，不触发重建）。 */
export function estimate(sessionId = ""): Dict {
  initDb();
  const rows = getDb().query(
    "SELECT scope, text FROM memory_items WHERE source='session'",
  ).all() as Dict[];
  const sid = String(sessionId ?? "").trim();
  const wantScope = sid ? "session:" + sid : "";
  const out: Dict = {
    session: { items: 0, chars: 0, tokens: 0 },
    profile: { items: 0, chars: 0, tokens: 0 },
  };
  for (const r of rows) {
    if (wantScope && String(r["scope"] ?? "") !== wantScope) continue;
    const text = String(r["text"] ?? "");
    (out["session"] as Dict)["items"] = intOr((out["session"] as Dict)["items"]) + 1;
    (out["session"] as Dict)["chars"] = intOr((out["session"] as Dict)["chars"]) + text.length;
    (out["session"] as Dict)["tokens"] = intOr((out["session"] as Dict)["tokens"])
      + estimateTokens(text);
  }
  try {
    const pid = profileKbId();
    const kb = pid ? loadKb(pid) as Dict | null : null;
    for (const n of (((kb ?? {})["nodes"] ?? []) as Dict[])) {
      const text = (`${String(n["title"] ?? "")}\n${String(n["content"] ?? "")}`).trim();
      (out["profile"] as Dict)["items"] = intOr((out["profile"] as Dict)["items"]) + 1;
      (out["profile"] as Dict)["chars"] = intOr((out["profile"] as Dict)["chars"]) + text.length;
      (out["profile"] as Dict)["tokens"] = intOr((out["profile"] as Dict)["tokens"])
        + estimateTokens(text);
    }
  } catch {
    /* 画像读失败不影响会话记忆的估算 */
  }
  out["profile_inject_limit"] = PROFILE_INJECT_LIMIT;
  out["inject_max_tokens"] = injectBudget();
  return out;
}
