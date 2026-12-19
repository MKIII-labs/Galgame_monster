/**
 * 统一知识资产检索（P3-2）：
 * 只读聚合四类知识来源，返回同一套命中结构，供统一接口、旧检索接口与 `#` 引用共用：
 * - note：笔记库 Markdown（复用 notes.search，保持原有行号 / 顺序语义）；
 * - kb_node：知识库节点（标题 / 别名 / 标签 / 分类 / 正文）；
 * - session_node：会话记忆节点（s.session.memory.nodes）；
 * - memory：memory_items（手动记忆 / 任务结果 / 镜像条目）。
 *
 * 默认四类都搜；memory 里与 kb / note / session 直接命中重复的镜像条目会被去重。
 */
import { loadKb, loadKbIndex } from "./kb.ts";
import { allNotes, noteTitle, search as searchNotes } from "./notes.ts";
import { search as searchMemory } from "./memory.ts";
import { findSession, loadSessions } from "./sessions.ts";

type Dict = Record<string, unknown>;
export type KnowledgeType = "note" | "kb_node" | "session_node" | "memory";

export interface KnowledgeHit {
  type: KnowledgeType;
  id: string;
  title: string;
  snippet: string;
  score: number;
  source: "notes" | "kb" | "session" | "memory";
  scope: string;
  kb_id?: string;
  node_id?: string;
  path?: string;
  line?: number;
  category?: string;
  origin?: string;
  updated_at?: number;
}

export interface KnowledgeSearchOptions {
  types?: unknown;
  sources?: unknown;
  scope?: unknown;
  session_id?: unknown;
  kb_ids?: unknown;
  limit?: unknown;
  list?: boolean;
}

export interface KnowledgeSearchResult {
  query: string;
  types: KnowledgeType[];
  total: number;
  truncated: boolean;
  counts: Record<KnowledgeType, number>;
  items: KnowledgeHit[];
}

const ALL_TYPES: KnowledgeType[] = ["note", "kb_node", "session_node", "memory"];
const TYPE_ALIAS: Record<string, KnowledgeType> = {
  note: "note",
  notes: "note",
  kb_node: "kb_node",
  kb: "kb_node",
  doc: "kb_node",
  docs: "kb_node",
  session_node: "session_node",
  session: "session_node",
  memory: "memory",
  mem: "memory",
};

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function clip(s: string, max: number): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

function normalizeTypes(input: unknown): KnowledgeType[] {
  let raw: unknown[] = [];
  if (Array.isArray(input)) raw = input;
  else if (typeof input === "string" && input.trim()) raw = input.split(",");
  const out: KnowledgeType[] = [];
  for (const x of raw) {
    const t = TYPE_ALIAS[str(x).trim().toLowerCase()];
    if (t && !out.includes(t)) out.push(t);
  }
  return out.length ? out : [...ALL_TYPES];
}

function clampLimit(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 20;
  return Math.min(500, Math.trunc(n));
}

function matchNode(node: Dict, ql: string): { hit: boolean; score: number } {
  if (!ql) return { hit: true, score: 0 };
  const title = str(node["title"]).toLowerCase();
  const category = str(node["category"]).toLowerCase();
  const content = str(node["content"]).toLowerCase();
  const aliases = (Array.isArray(node["aliases"]) ? node["aliases"] as unknown[] : [])
    .map((x) => str(x).toLowerCase()).join("\n");
  const tags = (Array.isArray(node["tags"]) ? node["tags"] as unknown[] : [])
    .map((x) => str(x).toLowerCase()).join("\n");
  let score = 0;
  if (title.includes(ql)) score += 5;
  if (aliases.includes(ql)) score += 3;
  if (tags.includes(ql)) score += 3;
  if (category.includes(ql)) score += 2;
  if (content.includes(ql)) score += 1;
  return { hit: score > 0, score };
}

function snippetOf(text: unknown, q: string, max = 120): string {
  const lines = str(text).split(/\r?\n/);
  if (q) {
    const ql = q.toLowerCase();
    for (const line of lines) {
      if (line.toLowerCase().includes(ql)) return clip(line, max);
    }
  }
  for (const line of lines) {
    if (line.trim()) return clip(line, max);
  }
  return "";
}

function noteHits(q: string, list: boolean, limit: number): KnowledgeHit[] {
  const out: KnowledgeHit[] = [];
  if (!q && !list) return out;
  if (q) {
    const hits = searchNotes(q, limit);
    hits.forEach((hit, i) => {
      out.push({
        type: "note",
        id: hit.path,
        title: hit.name,
        snippet: hit.snippet,
        // 保持 notes.search 原有顺序（按路径），仅加极小递减避免同分重排
        score: 3 - i * 0.0001,
        source: "notes",
        scope: "笔记库",
        path: hit.path,
        line: hit.line,
      });
    });
    return out;
  }
  for (const [rel, text] of Object.entries(allNotes())) {
    if (out.length >= limit) break;
    out.push({
      type: "note",
      id: rel,
      title: noteTitle(rel),
      snippet: snippetOf(text, ""),
      score: 0,
      source: "notes",
      scope: "笔记库",
      path: rel,
      line: 0,
    });
  }
  return out;
}

function kbNodeHits(
  q: string, list: boolean, limit: number, kbIds: string[] | null,
): KnowledgeHit[] {
  const out: KnowledgeHit[] = [];
  if (!q && !list) return out;
  const ql = q.toLowerCase();
  for (const meta of loadKbIndex().kbs ?? []) {
    const kid = str(meta["id"]);
    if (kbIds && !kbIds.includes(kid)) continue;
    const kb = loadKb(kid) as Dict | null;
    if (!kb) continue;
    for (const raw of (kb["nodes"] ?? []) as unknown[]) {
      if (out.length >= limit) break;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const node = raw as Dict;
      const title = str(node["title"]).trim();
      if (!title) continue;
      const m = matchNode(node, ql);
      if (!m.hit) continue;
      out.push({
        type: "kb_node",
        id: str(node["id"]) || title,
        title,
        snippet: snippetOf(node["content"], q),
        score: m.score,
        source: "kb",
        scope: str(kb["name"]) || "知识库",
        kb_id: kid,
        node_id: str(node["id"]),
        category: str(node["category"]),
      });
    }
  }
  return out;
}

function sessionNodeHits(
  sid: string, q: string, list: boolean, limit: number,
): KnowledgeHit[] {
  const out: KnowledgeHit[] = [];
  if (!q && !list) return out;
  if (!sid) return out;
  const s = findSession(loadSessions(false), sid) as Dict | null;
  if (!s) return out;
  const mem = (s["memory"] && typeof s["memory"] === "object" && !Array.isArray(s["memory"]))
    ? s["memory"] as Dict : {};
  const nodes = Array.isArray(mem["nodes"]) ? mem["nodes"] as unknown[] : [];
  const ql = q.toLowerCase();
  for (const raw of nodes) {
    if (out.length >= limit) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const node = raw as Dict;
    const title = str(node["title"]).trim();
    if (!title) continue;
    const m = matchNode(node, ql);
    if (!m.hit) continue;
    out.push({
      type: "session_node",
      id: str(node["id"]) || title,
      title,
      snippet: snippetOf(node["content"], q),
      score: m.score,
      source: "session",
      scope: sid,
      node_id: str(node["id"]),
      category: str(node["category"]),
      updated_at: Number(node["updated_at"] || 0) || undefined,
    });
  }
  return out;
}

function memoryHits(q: string, list: boolean, limit: number, opts: KnowledgeSearchOptions): KnowledgeHit[] {
  const out: KnowledgeHit[] = [];
  if (!q && !list) return out;
  const rows = searchMemory(q, {
    scope: str(opts.scope),
    sources: Array.isArray(opts.sources) ? opts.sources : null,
    limit,
  });
  rows.forEach((row, i) => {
    const title = str(row["title"]).trim() || clip(str(row["text"]), 60);
    out.push({
      type: "memory",
      id: str(row["id"]),
      title,
      snippet: clip(str(row["text"]), 160),
      score: Math.max(1, 5 - i * 0.05),
      source: "memory",
      scope: str(row["scope"]),
      origin: str(row["source"]),
      kb_id: row["source"] === "kb" && row["kb_id"] ? str(row["kb_id"]) : undefined,
      node_id: str(row["node_id"] ?? row["source_id"]),
      path: row["note_path"] ? str(row["note_path"]) : undefined,
      updated_at: Number(row["updated_at"] || 0) || undefined,
    });
  });
  return out;
}

function memoMirrorKey(hit: KnowledgeHit): string {
  const origin = hit.origin || "";
  if (origin === "note") return "note|" + (hit.path || hit.node_id || "");
  if (origin === "kb") {
    const kid = String(hit.scope || "").replace(/^kb:/, "");
    return "kb|" + kid + "|" + (hit.node_id || "");
  }
  if (origin === "session") {
    const sid = String(hit.scope || "").replace(/^session:/, "");
    return "session|" + sid + "|" + (hit.node_id || "");
  }
  return "";
}

/** 跨来源统一检索；q 为空时仅在 list=true 下返回目录清单（供 `#` 引用选择器用，limit 为每类上限）。 */
export function searchKnowledge(
  qIn: unknown,
  opts: KnowledgeSearchOptions = {},
): KnowledgeSearchResult {
  const q = str(qIn).trim();
  const types = normalizeTypes(opts.types);
  const list = Boolean(opts.list);
  const limit = clampLimit(opts.limit);
  const kbIds = Array.isArray(opts.kb_ids) && opts.kb_ids.length
    ? opts.kb_ids.map((x) => str(x)).filter(Boolean) : null;
  const sid = str(opts.session_id).trim();

  const hits: KnowledgeHit[] = [];
  if (types.includes("note")) hits.push(...noteHits(q, list, limit));
  if (types.includes("kb_node")) hits.push(...kbNodeHits(q, list, limit, kbIds));
  if (types.includes("session_node")) hits.push(...sessionNodeHits(sid, q, list, limit));

  const directKeys = new Set<string>();
  for (const hit of hits) {
    if (hit.type === "note") directKeys.add("note|" + (hit.path || ""));
    else if (hit.type === "kb_node") directKeys.add("kb|" + (hit.kb_id || "") + "|" + (hit.node_id || ""));
    else if (hit.type === "session_node") directKeys.add("session|" + (hit.scope || "") + "|" + (hit.node_id || ""));
  }
  if (types.includes("memory")) {
    for (const hit of memoryHits(q, list, limit, opts)) {
      const mirrorKey = memoMirrorKey(hit);
      if (mirrorKey && directKeys.has(mirrorKey)) continue;
      hits.push(hit);
    }
  }

  const ordered = hits
    .map((hit, i) => ({ hit, i }))
    .sort((a, b) => (b.hit.score - a.hit.score) || (a.i - b.i))
    .map((x) => x.hit);
  const counts: Record<KnowledgeType, number> = {
    note: 0, kb_node: 0, session_node: 0, memory: 0,
  };
  for (const hit of ordered) counts[hit.type] += 1;
  // list 模式下 limit 作为每类上限，避免笔记数量多时把知识库 / 会话条目挤掉
  const items = list ? ordered : ordered.slice(0, limit);
  return {
    query: q,
    types,
    total: ordered.length,
    truncated: list ? false : ordered.length > items.length,
    counts,
    items,
  };
}
