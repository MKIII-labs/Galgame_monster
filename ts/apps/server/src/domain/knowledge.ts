/**
 * 知识库 / 分层记忆：对齐 app/knowledge.py 的检索、索引、写入与关系处理。
 *
 * 召回：关键词 IDF 排序 + 本地向量余弦（domain/embed.ts）混合；
 * 向量模型不可用时自动回退纯关键词排序，不影响主流程。
 */
import { randomBytes, createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { KB_DIR, KB_INDEX, dropCache, writeJson } from "@gm/shared";
import { clipText } from "./textclip.ts";
import type { Session } from "@gm/shared";
import { estimateTokens, pyRoundTo } from "./tokens.ts";
import { tokens } from "./textmatch.ts";
import { loadConfig, getApiConf, lightChatIsLocal, hybridOn, isLocalUrl } from "./config.ts";
import { manualBlock, loadProfile } from "./profile.ts";
import { defaultGraph, kbPath, loadKb, loadKbIndex } from "./kb.ts";
import { findSession, loadSessions, saveSession } from "./sessions.ts";
import { quickChat } from "./llm/quick.ts";
import { cosine, embedQuery, embedTexts, modelReady } from "./embed.ts";

type Dict = Record<string, unknown>;

export const PROFILE_KB_NAME = "用户画像";
export const MAX_KB_PROMPT = 2000;
export const PICK_THRESHOLD = 40;
export const PICK_LIMIT = 12;
export const CAND_LIMIT = 60;
export const PROFILE_INJECT_LIMIT = 30;
export const NEIGHBOR_LIMIT = 4;
export const MATCH_KEEP = PICK_LIMIT - NEIGHBOR_LIMIT;
export const INJECT_NODE_CHARS = 400;
export const INJECT_MAX_TOKENS = 3000;
export const WORLD_MAX_CHARS = 9000;
export const MEMORY_INDEX_LINES = 200;
export const MEMORY_INDEX_BYTES = 25000;
export const EDGE_FACT_MAX = 200;

export const PINNED_CATEGORIES = ["规则", "能力", "力量"];

export const RELATIONS: Array<[string, string, string]> = [
  ["related", "相关", "一般关联（默认）"],
  ["isa", "上下位", "A 属于 / 是 B 的一种"],
  ["partof", "组成", "A 是 B 的组成部分"],
  ["attribute", "属性", "B 是 A 的特征 / 属性"],
  ["same", "同义", "A 与 B 等价 / 同指"],
  ["opposite", "对立", "A 与 B 相反 / 互斥"],
  ["instance", "例证", "B 是 A 的实例 / 例子"],
  ["cause", "因果", "A 导致 / 引起 B"],
  ["condition", "条件", "A 是 B 的前提条件"],
  ["means", "手段", "通过 A 达成 B"],
  ["purpose", "目的", "A 是为了 B"],
];

export const LEGACY_RELATION_LABEL: Record<string, string> = { sequence: "顺承", turn: "转折" };
export const RELATION_LABEL: Record<string, string> = Object.fromEntries(
  RELATIONS.map(([c, lb]) => [c, lb]),
);
Object.assign(RELATION_LABEL, LEGACY_RELATION_LABEL);
export const RELATION_CODES = RELATIONS.map(([c]) => c);
export const SYMMETRIC_RELATIONS = new Set(["related", "same", "opposite"]);

const REL_ALIASES: Record<string, string> = {
  相关: "related", 关联: "related", 有关: "related", related: "related",
  上下位: "isa", 属于: "isa", 是一: "isa", 包含: "isa", isa: "isa", subclass: "isa",
  组成: "partof", 部分: "partof", 组成关系: "partof", partof: "partof", part_of: "partof",
  属性: "attribute", 特征: "attribute", 具有: "attribute", attribute: "attribute",
  同义: "same", 等价: "same", 相同: "same", 同指: "same", same: "same",
  对立: "opposite", 相反: "opposite", 互斥: "opposite", 矛盾: "opposite", opposite: "opposite",
  例证: "instance", 例子: "instance", 实例: "instance", 例如: "instance", instance: "instance",
  因果: "cause", 导致: "cause", 引起: "cause", 因为: "cause", cause: "cause", causes: "cause",
  条件: "condition", 前提: "condition", condition: "condition",
  顺承: "related", 先于: "related", 然后: "related", 接着: "related", sequence: "related",
  手段: "means", 方法: "means", 方式: "means", 通过: "means", means: "means",
  目的: "purpose", 为了: "purpose", purpose: "purpose",
  转折: "related", 但是: "related", 让步: "related", turn: "related",
};

// ---------------- 节点外观 ----------------

export const NODE_SIZE_MIN = 8;
export const NODE_SIZE_MAX = 60;

const NODE_PALETTE: Record<string, string> = {
  red: "#e5484d", orange: "#e8890c", yellow: "#d9a406",
  green: "#30a46c", teal: "#12a594", blue: "#4d6bfe",
  purple: "#8e4ec6", pink: "#d6409f", gray: "#8b8d98",
};
const PALETTE_ALIASES: Record<string, string> = {
  红: "red", 橙: "orange", 黄: "yellow", 绿: "green",
  青: "teal", 蓝: "blue", 紫: "purple", 粉: "pink", 灰: "gray",
};

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function arrOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** 把颜色归一成 hex；无法识别返回 null（不设颜色 / 恢复默认）。 */
export function normalizeColor(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim().toLowerCase();
  s = s.replace(/^#+/, "");
  if (!s) return null;
  if (s in NODE_PALETTE) return NODE_PALETTE[s];
  if (s in PALETTE_ALIASES) return NODE_PALETTE[PALETTE_ALIASES[s]];
  for (const [k, v] of Object.entries(PALETTE_ALIASES)) {
    if (s.includes(k)) return NODE_PALETTE[v];
  }
  if (/^[0-9a-f]{6}$/.test(s)) return "#" + s;
  if (/^[0-9a-f]{3}$/.test(s)) return "#" + s.split("").map((ch) => ch + ch).join("");
  return null;
}

/** 把节点大小夹紧到 [8,60] 的整数；非法 / 空返回 null。 */
export function normalizeSize(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const f = Number(raw);
  if (!Number.isFinite(f)) return null;
  const n = Math.trunc(pyRoundTo(f, 0));
  return Math.max(NODE_SIZE_MIN, Math.min(NODE_SIZE_MAX, n));
}

export function isSymmetric(code: unknown): boolean {
  return SYMMETRIC_RELATIONS.has(String(code ?? ""));
}

export function normalizeRelation(raw: unknown): string {
  const text = raw ? String(raw).trim().toLowerCase().replace(/ /g, "").replace(/-/g, "_") : "";
  if (!text) return "related";
  if (RELATION_CODES.includes(text)) return text;
  if (text in REL_ALIASES) return REL_ALIASES[text];
  for (const [k, v] of Object.entries(REL_ALIASES)) {
    if (text.includes(k)) return v;
  }
  return "related";
}

export function relationLabel(code: unknown): string {
  return RELATION_LABEL[String(code ?? "")] ?? "相关";
}

export function relationsPayload(): Array<Dict> {
  return RELATIONS.map(([code, label, desc]) => ({
    code, label, desc, sym: SYMMETRIC_RELATIONS.has(code),
  }));
}

// ---------------- 知识库读写 ----------------

function newId(prefix: string): string {
  return prefix + randomBytes(5).toString("hex").slice(0, 10);
}

export function ensureKbDir(): void {
  mkdirSync(KB_DIR, { recursive: true });
}

export function saveKbIndex(index: Dict): void {
  ensureKbDir();
  writeJson(KB_INDEX, index);
}

export function isProfileKb(kbId: unknown): boolean {
  const id = String(kbId ?? "");
  const item = loadKbIndex().kbs.find((k) => String(k["id"] ?? "") === id);
  return Boolean(item && item["name"] === PROFILE_KB_NAME);
}

export function saveKb(kb: Dict): void {
  ensureKbDir();
  kb["updated_at"] = Date.now() / 1000;
  writeJson(kbPath(String(kb["id"] ?? "")), kb);
  const idx = loadKbIndex() as unknown as Dict;
  idx["kbs"] = arrOf(idx["kbs"]);
  for (const item of idx["kbs"] as Dict[]) {
    if (String(item["id"] ?? "") === String(kb["id"] ?? "")) {
      item["name"] = kb["name"] ?? item["name"];
      item["updated_at"] = kb["updated_at"];
      item["node_count"] = arrOf(kb["nodes"]).length;
      break;
    }
  }
  saveKbIndex(idx);
}

export function newKb(name: unknown): Dict {
  const now = Date.now() / 1000;
  const kb: Dict = {
    id: newId("kb_"),
    name: String(name ?? "").trim() || "未命名知识库",
    prompt: "",
    families: [],
    layout_mode: "stable",
    layout_version: 1,
    nodes: [],
    edges: [],
    graph: defaultGraph(),
    created_at: now,
    updated_at: now,
  };
  saveKb(kb);
  const idx = loadKbIndex() as unknown as Dict;
  idx["kbs"] = arrOf(idx["kbs"]);
  (idx["kbs"] as unknown[]).push({
    id: kb["id"], name: kb["name"], ai_write: true,
    created_at: now, updated_at: now, node_count: 0,
  });
  saveKbIndex(idx);
  return kb;
}

export function deleteKb(kbId: unknown): boolean {
  const id = String(kbId ?? "");
  if (isProfileKb(id)) return false;
  const idx = loadKbIndex() as unknown as Dict;
  idx["kbs"] = arrOf(idx["kbs"]).filter((k) => String((k as Dict)["id"] ?? "") !== id);
  saveKbIndex(idx);
  const path = kbPath(id);
  if (existsSync(path)) rmSync(path, { force: true });
  dropCache(path);
  const data = loadSessions(false);
  let changed = false;
  for (const s of data.sessions) {
    const ids = Array.isArray(s.kb_ids) ? s.kb_ids : [];
    if (ids.map(String).includes(id)) {
      s.kb_ids = ids.filter((k) => String(k) !== id);
      changed = true;
    }
  }
  if (changed) {
    for (const s of data.sessions) saveSession(s);
  }
  return true;
}

export function setKbWrite(kbId: unknown, enabled: unknown): Dict {
  const idx = loadKbIndex() as unknown as Dict;
  idx["kbs"] = arrOf(idx["kbs"]);
  for (const item of idx["kbs"] as Dict[]) {
    if (String(item["id"] ?? "") === String(kbId ?? "")) {
      item["ai_write"] = Boolean(enabled);
      break;
    }
  }
  saveKbIndex(idx);
  return idx;
}

/** 返回「用户画像」知识库 id（不存在则创建）。 */
export function getProfileKb(): string {
  const idx = loadKbIndex();
  for (const item of idx.kbs) {
    if (item["name"] === PROFILE_KB_NAME) return String(item["id"] ?? "");
  }
  return String(newKb(PROFILE_KB_NAME)["id"] ?? "");
}

/** 只查索引、不创建（提示词装配不该顺手新建库）。 */
export function profileKbId(): string {
  for (const item of loadKbIndex().kbs) {
    if (item["name"] === PROFILE_KB_NAME) return String(item["id"] ?? "");
  }
  return "";
}

// ---------------- 节点构造 ----------------

export function cleanAliases(v: unknown): string[] {
  let list: unknown[] = [];
  if (typeof v === "string") list = v.split(/[,，、;；\n]/);
  else if (Array.isArray(v)) list = v;
  const out: string[] = [];
  for (const x of list) {
    const s = String(x ?? "").trim().slice(0, 40);
    if (s && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 8);
}

const KINDS = ["fact", "preference", "person", "event", "task", "concept"];
const KIND_BY_CAT: Array<[string, RegExp]> = [
  ["preference", /喜好|偏好|禁忌|习惯|口味|喜欢|讨厌|雷点/],
  ["person", /人物|角色|朋友|家人|同事|客户|联系人/],
  ["event", /事件|日程|计划|经历|发生|会议|提醒|行程/],
  ["task", /任务|待办|todo/i],
  ["concept", /概念|定理|定义|原理|知识|公式|教材|学科|方法/],
];

export function inferKind(category: unknown): string {
  const cat = String(category ?? "");
  for (const [kind, pat] of KIND_BY_CAT) {
    if (pat.test(cat)) return kind;
  }
  return "fact";
}

export interface MakeNodeOpts {
  size?: unknown;
  color?: unknown;
  aliases?: unknown;
  kind?: unknown;
}

export function makeNode(
  title: unknown,
  content = "",
  category = "其他",
  tags: unknown[] = [],
  source: unknown = null,
  opts: MakeNodeOpts = {},
): Dict {
  const now = Date.now() / 1000;
  const kind = typeof opts.kind === "string" && KINDS.includes(opts.kind)
    ? opts.kind : inferKind(category);
  const node: Dict = {
    id: newId("n_"),
    title: String(title ?? "").trim().slice(0, 120),
    content: content || "",
    category: category || "其他",
    tags: tags || [],
    aliases: cleanAliases(opts.aliases),
    kind,
    locked: false,
    notes: [],
    x: null,
    y: null,
    created_at: now,
    updated_at: now,
    source,
  };
  if (opts.size !== null && opts.size !== undefined) node["size"] = opts.size;
  if (opts.color) node["color"] = opts.color;
  return node;
}

export function appendNodeNote(node: Dict, content: unknown, source = "user"): Dict | null {
  const text = String(content ?? "").trim();
  if (!node || !text || node["locked"]) return null;
  const note: Dict = {
    id: newId("note_"),
    content: text.slice(0, 4000),
    created_at: Date.now() / 1000,
    source: source || "user",
  };
  if (!Array.isArray(node["notes"])) node["notes"] = [];
  (node["notes"] as unknown[]).push(note);
  node["updated_at"] = Date.now() / 1000;
  return note;
}

function applyAppearance(node: Dict, op: Dict): void {
  if ("size" in op) {
    const sz = normalizeSize(op["size"]);
    if (sz === null) delete node["size"];
    else node["size"] = sz;
  }
  if ("color" in op) {
    const col = normalizeColor(op["color"]);
    if (col) node["color"] = col;
    else delete node["color"];
  }
}

// ---------------- 检索 ----------------

export function tokenize(text: unknown, limit = 256): Set<string> {
  return new Set(tokens(text, limit));
}

interface NodeFields {
  title: Set<string>;
  aliases: Set<string>;
  tags: Set<string>;
  category: Set<string>;
  body: Set<string>;
}

function nodeFields(node: Dict): NodeFields {
  const aliases = new Set<string>();
  for (const a of arrOf(node["aliases"])) {
    for (const t of tokenize(a)) aliases.add(t);
  }
  const tags = new Set<string>();
  for (const t of arrOf(node["tags"])) {
    for (const x of tokenize(t)) tags.add(x);
  }
  return {
    title: tokenize(node["title"] ?? ""),
    aliases,
    tags,
    category: tokenize(node["category"] ?? ""),
    body: tokenize(node["content"] ?? ""),
  };
}

function scoreFields(
  fields: NodeFields,
  qTokens: Set<string>,
  df: Map<string, number> | null = null,
  total = 0,
): number {
  let score = 0;
  for (const t of qTokens) {
    let w = 1.0;
    if (df && total) w = Math.log((total + 1.0) / ((df.get(t) ?? 0) + 1.0)) + 1.0;
    if (fields.title.has(t) || fields.aliases.has(t)) score += 3.0 * w;
    if (fields.tags.has(t)) score += 2.0 * w;
    if (fields.category.has(t)) score += 1.5 * w;
    if (fields.body.has(t)) score += 1.0 * w;
  }
  if (score <= 0) return 0;
  const size = fields.title.size + fields.body.size;
  return score / (1.0 + Math.log(1.0 + size / 200.0));
}

function clearWinner(cand: Array<[number, Item]>): boolean {
  if (cand.length <= PICK_LIMIT) return true;
  return cand[0][0] >= cand[PICK_LIMIT][0] * 2.0;
}

export interface Item {
  node: Dict;
  scope: string;
  scope_key: string;
}

/** 每轮「相关记忆」整块的 token 预算。 */
export function injectBudget(): number {
  let v = INJECT_MAX_TOKENS;
  try {
    v = Number((loadConfig() as Dict)["memory_inject_tokens"]) || INJECT_MAX_TOKENS;
  } catch {
    v = INJECT_MAX_TOKENS;
  }
  return Math.max(300, Math.min(50000, Math.trunc(v)));
}

function llmPickEnabled(): boolean {
  try {
    return Boolean((loadConfig() as Dict)["memory_llm_pick"]);
  } catch {
    return false;
  }
}

export function collectItems(
  s: Dict,
  opts: { includeKbs?: boolean; excludePinned?: boolean; includeSession?: boolean } = {},
): { items: Item[]; edgesMap: Record<string, Dict[]>; nodesMap: Record<string, Record<string, Dict>> } {
  const includeKbs = opts.includeKbs !== false;
  const excludePinned = Boolean(opts.excludePinned);
  const includeSession = opts.includeSession !== false;
  const skip = (n: Dict): boolean =>
    excludePinned && PINNED_CATEGORIES.includes(String(n["category"] ?? ""));

  const pkbId = profileKbId();
  const scopes: Array<[string, string, Dict]> = [];
  if (includeSession) scopes.push(["session", "会话记忆", s]);
  if (includeKbs) {
    for (const raw of arrOf(s["kb_ids"])) {
      const kbId = String(raw ?? "");
      if (kbId === pkbId) continue;
      const kb = loadKb(kbId);
      if (kb) scopes.push([kbId, String(kb["name"] ?? "") || "知识库", kb as Dict]);
    }
  }

  const items: Item[] = [];
  const edgesMap: Record<string, Dict[]> = {};
  const nodesMap: Record<string, Record<string, Dict>> = {};
  const seen = new Set<string>();
  for (const [key, name, obj] of scopes) {
    let nodes: unknown[];
    let edges: unknown[];
    if (key === "session") {
      const mem = isDict(obj["memory"]) ? (obj["memory"] as Dict) : {};
      nodes = arrOf(mem["nodes"]);
      edges = arrOf(mem["edges"]);
    } else {
      nodes = arrOf(obj["nodes"]);
      edges = arrOf(obj["edges"]);
    }
    const nm: Record<string, Dict> = {};
    for (const n of nodes) {
      if (isDict(n)) nm[String(n["id"] ?? "")] = n;
    }
    nodesMap[key] = nm;
    edgesMap[key] = edges.filter((e): e is Dict => isDict(e) && edgeIsValid(e));
    for (const n of nodes) {
      if (!isDict(n)) continue;
      const nid = String(n["id"] ?? "");
      if (seen.has(nid) || skip(n)) continue;
      seen.add(nid);
      items.push({ node: n, scope: name, scope_key: key });
    }
  }
  return { items, edgesMap, nodesMap };
}

export interface MemoryFact {
  title: string;
  category: string;
  content: string;
  scope: string;
}

/**
 * 给输入优化的事实包用：纯关键词排序，不调模型、不做向量。
 * 只返回真正有词面命中的前 N 条，避免把无关记忆塞进提示词。
 */
export function memoryFacts(s: Dict, query: unknown, limit = 3): MemoryFact[] {
  const q = new Set(tokens(query, 24));
  if (!q.size) return [];
  const { items } = collectItems(s, { includeSession: true, includeKbs: true, excludePinned: true });
  if (!items.length) return [];
  const rows = items.map((it) => [nodeFields(it.node), it] as [NodeFields, Item]);
  const df = new Map<string, number>();
  for (const [fields] of rows) {
    const uniq = new Set<string>();
    for (const set of Object.values(fields)) for (const t of set) uniq.add(t);
    for (const t of uniq) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const total = rows.length;
  const scored = rows
    .map(([fields, it]) => [scoreFields(fields, q, df, total), it] as [number, Item])
    .sort((a, b) => b[0] - a[0]);
  const out: MemoryFact[] = [];
  const seen = new Set<string>();
  for (const [score, it] of scored) {
    if (score <= 0) break;
    const title = String(it.node["title"] ?? "");
    if (!title || seen.has(title)) continue;
    seen.add(title);
    out.push({
      title,
      category: String(it.node["category"] ?? "其他"),
      content: String(it.node["content"] ?? "").replace(/\s+/g, " ").slice(0, 200),
      scope: it.scope || "knowledge",
    });
    if (out.length >= Math.max(1, limit)) break;
  }
  return out;
}

function pickCacheKey(nodes: Dict[], userText: string): string {
  const h = createHash("sha1");
  h.update(String(userText ?? ""), "utf8");
  for (const n of nodes) h.update(String(n["id"] ?? n["title"] ?? ""), "utf8");
  return h.digest("hex");
}

const PICK_CACHE = new Map<string, [number, number[]]>();
const PICK_CACHE_MAX = 64;
const PICK_TTL = 120.0;

async function chatJson(prompt: string, maxTokens = 800, temperature = 0.2): Promise<unknown> {
  const cfg = loadConfig();
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
  if (!apiKey) return null;
  // 记忆挑选是分类任务：先用轻量模型，失败 / 输出不可解析再回退主模型
  const lm = String(cfg["light_model"] ?? "").trim();
  const lightUsable = Boolean(lm) && (hybridOn(cfg) || !isLocalUrl(cfg["light_url"]));
  const attempts = lightUsable ? [true, false] : [false];
  for (const useLight of attempts) {
    try {
      const out = await quickChat({
        apiKey, apiUrl, apiModel,
        messages: [
          { role: "system", content: "你是记忆整理助手，只输出 JSON，不要解释。" },
          { role: "user", content: prompt },
        ],
        maxTokens,
        temperature,
        useCache: false,
        useLight,
        source: "memory_pick",
        timeoutSec: 90,
      });
      const data = extractJson(out);
      if (data !== null) return data;
    } catch (e) {
      console.log(`[记忆] 调用失败（${useLight ? "轻量" : "主"}模型）：${(e as Error).message}`);
    }
  }
  return null;
}

function extractJson(text: string): unknown {
  if (!text) return null;
  let t = text.trim();
  if (t.startsWith("```")) {
    t = t.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "");
  }
  try {
    return JSON.parse(t);
  } catch {
    /* fallthrough */
  }
  for (const [a, b] of [["{", "}"], ["[", "]"]]) {
    const i = t.indexOf(a);
    const j = t.lastIndexOf(b);
    if (0 <= i && i < j) {
      try {
        return JSON.parse(t.slice(i, j + 1));
      } catch {
        continue;
      }
    }
  }
  return null;
}

async function pickRelevant(nodes: Dict[], userText: string): Promise<number[] | null> {
  const key = pickCacheKey(nodes, userText);
  const hit = PICK_CACHE.get(key);
  if (hit && Date.now() / 1000 - hit[0] < PICK_TTL) return hit[1];
  const lines = nodes.map((n, i) =>
    `${i}. [${String(n["category"] ?? "其他")}] ${String(n["title"] ?? "")}`
    + ` —— ${String(n["content"] ?? "").slice(0, 60)}`);
  const prompt = "下面是候选记忆条目（编号. 分类 标题 —— 摘要）。\n"
    + "用户这句话是：\n" + userText + "\n\n"
    + "请挑出真正相关、有助于回答这句话的编号，只输出 JSON 整数数组（如 [0,3]）；"
    + "没有相关项就输出 []。\n\n" + lines.join("\n");
  let data = await chatJson(prompt, 300, 0);
  if (isDict(data)) data = data["ids"] ?? data["indices"] ?? [];
  if (!Array.isArray(data)) return null;
  const out: number[] = [];
  for (const x of data) {
    let i: number;
    try {
      i = Number.parseInt(String(x), 10);
    } catch {
      continue;
    }
    if (!Number.isFinite(i)) continue;
    if (0 <= i && i < nodes.length && !out.includes(i)) out.push(i);
  }
  PICK_CACHE.set(key, [Date.now() / 1000, out]);
  while (PICK_CACHE.size > PICK_CACHE_MAX) {
    const first = PICK_CACHE.keys().next();
    if (first.done) break;
    PICK_CACHE.delete(first.value);
  }
  return out;
}

async function rankItems(
  items: Item[],
  query: string,
  allowModel = true,
): Promise<{ chosen: Array<[number, Item]>; q: Set<string>; usedModel: boolean }> {
  const q = new Set(tokens(query, 24));
  if (!q.size || !items.length) return { chosen: [], q, usedModel: false };
  const rows = items.map((it) => [nodeFields(it.node), it] as [NodeFields, Item]);
  const df = new Map<string, number>();
  for (const [fields] of rows) {
    const uniq = new Set<string>();
    for (const set of Object.values(fields)) for (const t of set) uniq.add(t);
    for (const t of uniq) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const total = rows.length;
  const kw = rows.map(([fields]) => scoreFields(fields, q, df, total));
  const vec = await vecScores(items, query);
  const scored: Array<[number, Item]> = [];
  if (vec === null) {
    // 回退：原来的纯关键词排序
    rows.forEach(([, it], i) => {
      if (kw[i] > 0) scored.push([kw[i], it]);
    });
  } else {
    const top = Math.max(...kw) || 1.0;
    rows.forEach(([, it], i) => {
      const sc = kw[i];
      const v = Math.max(0, Math.min(1, vec.get(String(it.node["id"] ?? "")) ?? 0));
      if (sc <= 0 && v < VEC_MIN) return; // 关键词没命中、向量也不像 → 丢弃
      const mixed = (1 - VEC_WEIGHT) * (sc / top) + VEC_WEIGHT * v;
      scored.push([mixed * 100, it]);
    });
  }
  scored.sort((a, b) => b[0] - a[0]);
  const cand = scored.slice(0, CAND_LIMIT);
  if (!cand.length) return { chosen: [], q, usedModel: false };
  const triggered = Boolean(allowModel) && cand.length > PICK_THRESHOLD && !clearWinner(cand);
  if (triggered) {
    const idxs = await pickRelevant(cand.map((c) => c[1].node), query);
    const chosen = idxs === null ? cand.slice(0, PICK_LIMIT) : idxs.filter((i) => i < cand.length).map((i) => cand[i]);
    return { chosen, q, usedModel: true };
  }
  return { chosen: cand.slice(0, PICK_LIMIT), q, usedModel: false };
}

const VEC_MIN = 0.35;
const VEC_WEIGHT = 0.55;
const VEC_CACHE: { sig: string; mat: number[][] | null } = { sig: "", mat: null };

/** 参与向量化的文本：标题 + 别名 + 分类 + 正文前 300 字。 */
function vecText(node: Dict): string {
  const parts = [String(node["title"] ?? ""), String(node["category"] ?? "")];
  const aliases = Array.isArray(node["aliases"]) ? node["aliases"] as unknown[] : [];
  for (const a of aliases) parts.push(String(a ?? ""));
  parts.push(String(node["content"] ?? "").slice(0, 300));
  return parts.filter(Boolean).join("\n").trim();
}

/** 候选节点 → 余弦相似度；模型不可用返回 null。 */
async function vecScores(items: Item[], query: string): Promise<Map<string, number> | null> {
  if (!modelReady() || !items.length) return null;
  try {
    const h = createHash("sha1");
    for (const it of items) {
      const n = it.node;
      h.update(String(n["id"] ?? ""));
      h.update(String(n["updated_at"] ?? 0));
      h.update(String(String(n["content"] ?? "").length));
    }
    const sig = h.digest("hex");
    let mat = VEC_CACHE.sig === sig ? VEC_CACHE.mat : null;
    if (!mat) {
      mat = await embedTexts(items.map((it) => vecText(it.node)));
      if (!mat || mat.length !== items.length) return null;
      VEC_CACHE.sig = sig;
      VEC_CACHE.mat = mat;
    }
    const qv = await embedQuery(query);
    if (!qv) return null;
    const out = new Map<string, number>();
    items.forEach((it, i) => {
      const id = String(it.node["id"] ?? "");
      if (id) out.set(id, cosine(mat![i], qv));
    });
    return out;
  } catch {
    return null;
  }
}

function expandNeighbors(
  chosen: Array<[number, Item]>,
  edgesMap: Record<string, Dict[]>,
  nodesMap: Record<string, Record<string, Dict>>,
  limit = NEIGHBOR_LIMIT,
): Array<[number, Item, string]> {
  const out: Array<[number, Item, string]> = [];
  const seen = new Set(chosen.map(([, it]) => String(it.node["id"] ?? "")));
  for (const [score, it] of chosen) {
    if (out.length >= limit) break;
    const nid = String(it.node["id"] ?? "");
    const key = it.scope_key;
    for (const e of edgesMap[key] ?? []) {
      if (out.length >= limit) break;
      let oid: unknown;
      if (e["from"] === nid) oid = e["to"];
      else if (e["to"] === nid) oid = e["from"];
      else continue;
      if (!oid || seen.has(String(oid))) continue;
      const node = (nodesMap[key] ?? {})[String(oid)];
      if (!node) continue;
      seen.add(String(oid));
      let rel = String(e["label"] ?? "") || relationLabel(e["relation"]);
      const fact = normalizeEdgeFact(e["fact"]).slice(0, 80);
      if (fact) rel = rel + "：" + fact;
      out.push([score * 0.6, { node, scope: it.scope, scope_key: key }, rel]);
    }
  }
  return out;
}

function mergeRanked(
  chosen: Array<[number, Item]>,
  neighbors: Array<[number, Item, string]>,
  limit = PICK_LIMIT,
  matchKeep = MATCH_KEEP,
): Array<[number, Item, string, string]> {
  const ordered: Array<[number, Item, string, string]> =
    chosen.slice(0, matchKeep).map(([sc, it]) => [sc, it, "", "match"]);
  const rest: Array<[number, Item, string, string]> =
    chosen.slice(matchKeep).map(([sc, it]) => [sc, it, "", "match"]);
  rest.push(...neighbors.map(([sc, it, rel]) => [sc, it, rel, "neighbor"] as [number, Item, string, string]));
  rest.sort((a, b) => b[0] - a[0]);
  return ordered.concat(rest).slice(0, limit);
}

/** Python str(float) 形式：整数补 .0。 */
function pyFloatStr(x: number): string {
  return Number.isInteger(x) ? `${x}.0` : String(x);
}

function injectLine(node: Dict, score: number | null = null, relation = ""): string {
  const content = clipText(String(node["content"] ?? "").trim(), INJECT_NODE_CHARS, "…");
  const cat = String(node["category"] ?? "其他");
  const title = String(node["title"] ?? "");
  const head = relation
    ? `- （关联·${relation}·${cat}）${title}`
    : `- （${pyFloatStr(pyRoundTo(score || 0, 2))}·${cat}）${title}`;
  return head + (content ? `：${content}` : "");
}

export interface RetrieveOptions {
  excludePinned?: boolean;
  skipProfile?: boolean;
  includeKbs?: boolean;
  recentText?: string;
  budgetTokens?: number | null;
  includeSession?: boolean;
}

/** 检索记忆：用户画像固定注入 + 其余来源两段式召回。返回 [文本块, 条数]。 */
export async function retrieveMemory(
  s: Dict,
  userText: unknown,
  opts: RetrieveOptions = {},
): Promise<[string, number]> {
  const includeKbs = opts.includeKbs !== false;
  const includeSession = opts.includeSession !== false;
  let budget = opts.budgetTokens;
  if (budget === null || budget === undefined) budget = injectBudget();
  else {
    const n = Number(budget);
    budget = Number.isFinite(n) && n > 0 ? Math.trunc(n) : injectBudget();
  }
  let recentText = opts.recentText ?? "";
  if (!recentText) {
    const msgs = arrOf(s["messages"]).filter(
      (m): m is Dict => isDict(m) && m["role"] === "user" && String(m["content"] ?? "").trim() !== "",
    );
    if (msgs.length >= 2) recentText = String(msgs[msgs.length - 2]["content"] ?? "").slice(0, 500);
  }
  const parts: string[] = [];
  let count = 0;
  let used = 0;
  const profileOn = s["use_profile"] !== false;
  const pkbId = profileOn ? profileKbId() : "";
  if (pkbId) {
    const kb = loadKb(pkbId);
    const nodes = arrOf((kb as Dict | null)?.["nodes"]);
    if (kb && nodes.length) {
      if (!opts.skipProfile) {
        parts.push("【用户画像】（长期偏好，供参考）");
        for (const n of nodes.slice(0, PROFILE_INJECT_LIMIT)) {
          if (!isDict(n)) continue;
          const line = `- （${String(n["category"] ?? "其他")}）${String(n["title"] ?? "")}`;
          const t = estimateTokens(line);
          // 画像也计入本轮记忆预算：固定 30 条在小组件里会挤掉真正相关的检索结果
          if (count > 0 && used + t > (budget as number)) break;
          parts.push(line);
          used += t;
          count += 1;
        }
      }
    }
  }

  const { items, edgesMap, nodesMap } = collectItems(s, {
    includeKbs, excludePinned: opts.excludePinned, includeSession,
  });
  let query = String(userText ?? "");
  if (tokens(query, 24).length <= 2 && recentText) {
    query = (query + "\n" + recentText).trim();
  }
  const { chosen } = await rankItems(items, query, llmPickEnabled());
  const neighbors = expandNeighbors(chosen, edgesMap, nodesMap);
  const ranked = mergeRanked(chosen, neighbors);

  const lines: string[] = [];
  const nlines: string[] = [];
  for (const [score, it, rel, kind] of ranked) {
    const line = kind === "neighbor"
      ? injectLine(it.node, null, rel)
      : injectLine(it.node, score);
    const t = estimateTokens(line);
    if ((lines.length || nlines.length) && used + t > (budget as number)) break;
    (kind === "neighbor" ? nlines : lines).push(line);
    used += t;
    count += 1;
  }
  if (lines.length) {
    parts.push("【相关记忆】（来自知识库/会话记忆，供参考，不必刻意复述）");
    parts.push(...lines);
  }
  if (nlines.length) {
    parts.push("【关联记忆】（与上面条目一跳相连；「关系：陈述」中的陈述就是两者的具体依据，可直接采用）");
    parts.push(...nlines);
  }
  if (!parts.length) return ["", 0];
  return [parts.join("\n"), count];
}

/** 检索调试：返回本轮会注入的条目、分数与来源，不拼接文本。 */
export async function recallDetail(
  s: Dict,
  userText: unknown,
  opts: { recentText?: string; includeKbs?: boolean; includeSession?: boolean } = {},
): Promise<Dict> {
  const includeKbs = opts.includeKbs !== false;
  const includeSession = opts.includeSession !== false;
  let recentText = opts.recentText ?? "";
  if (!recentText) {
    const msgs = arrOf(s["messages"]).filter(
      (m): m is Dict => isDict(m) && m["role"] === "user" && String(m["content"] ?? "").trim() !== "",
    );
    if (msgs.length >= 2) recentText = String(msgs[msgs.length - 2]["content"] ?? "").slice(0, 500);
  }
  const { items, edgesMap, nodesMap } = collectItems(s, { includeKbs, includeSession });
  let query = String(userText ?? "");
  if (tokens(query, 24).length <= 2 && recentText) query = (query + "\n" + recentText).trim();
  const { chosen, q, usedModel } = await rankItems(items, query);
  const neighbors = expandNeighbors(chosen, edgesMap, nodesMap);
  const out: Dict[] = [];
  for (const [score, it, rel, kind] of mergeRanked(chosen, neighbors)) {
    const n = it.node;
    out.push({
      node_id: n["id"] ?? null,
      title: String(n["title"] ?? ""),
      category: String(n["category"] ?? "其他"),
      scope: it.scope,
      scope_key: it.scope_key,
      score: pyRoundTo(score, 2),
      kind,
      relation: rel,
    });
  }
  return {
    query,
    tokens: [...q].sort(),
    items: out,
    used_model: usedModel,
    candidates: items.length,
    budget: injectBudget(),
  };
}

// ---------------- 记忆索引（L3） ----------------

const MEM_INDEX_CACHE = new Map<string, [string, string]>();
const MEM_INDEX_CACHE_MAX = 32;

/** 长期记忆的常驻标题清单；受行数 / 字节双上限约束。 */
export function memoryIndexBlock(
  s: Dict,
  opts: { includeProfile?: boolean; includeKbs?: boolean; includeSession?: boolean;
    maxLines?: number | null; maxBytes?: number | null } = {},
): string {
  const includeProfile = opts.includeProfile !== false;
  const includeKbs = opts.includeKbs !== false;
  const includeSession = opts.includeSession !== false;
  const cfg = loadConfig() as Dict;
  if (cfg["memory_index_enabled"] === false) return "";
  try {
    if (lightChatIsLocal(cfg)) return "";
  } catch {
    /* 模式判断失败不影响索引 */
  }
  let maxLines = opts.maxLines;
  if (maxLines === null || maxLines === undefined) {
    const raw = cfg["memory_index_max_lines"];
    const n = Number(raw ?? MEMORY_INDEX_LINES);
    maxLines = Number.isFinite(n) ? Math.trunc(n) : MEMORY_INDEX_LINES;
  }
  let maxBytes = opts.maxBytes;
  if (maxBytes === null || maxBytes === undefined) {
    const raw = cfg["memory_index_max_bytes"];
    const n = Number(raw ?? MEMORY_INDEX_BYTES);
    maxBytes = Number.isFinite(n) ? Math.trunc(n) : MEMORY_INDEX_BYTES;
  }

  let pkbId = "";
  if (includeProfile && s["use_profile"] !== false) pkbId = profileKbId();
  const scopes: Array<[string, string, Dict[]]> = [];
  if (pkbId) {
    const kb = loadKb(pkbId);
    if (kb) {
      scopes.push([pkbId, String(kb["name"] ?? "") || PROFILE_KB_NAME,
        arrOf(kb["nodes"]).filter((n): n is Dict => isDict(n))]);
    }
  }
  if (includeKbs) {
    for (const raw of arrOf(s["kb_ids"])) {
      const kbId = String(raw ?? "");
      if (!kbId || kbId === pkbId) continue;
      const kb = loadKb(kbId);
      if (kb) {
        scopes.push([kbId, String(kb["name"] ?? "") || "知识库",
          arrOf(kb["nodes"]).filter((n): n is Dict => isDict(n))]);
      }
    }
  }
  if (includeSession) {
    const mem = isDict(s["memory"]) ? (s["memory"] as Dict) : {};
    scopes.push(["session", "会话记忆",
      arrOf(mem["nodes"]).filter((n): n is Dict => isDict(n))]);
  }

  const rows: Array<[string, string, Dict]> = [];
  const seen = new Set<string>();
  for (const [key, name, nodes] of scopes) {
    for (const n of nodes) {
      if (!isDict(n)) continue;
      if (key === "session" && String(n["category"] ?? "") === "历史摘要") continue;
      const nid = String(n["id"] ?? n["title"] ?? "");
      if (!nid || seen.has(nid)) continue;
      seen.add(nid);
      rows.push([key, name, n]);
    }
  }

  const h = createHash("sha1");
  h.update(`cfg|${maxLines}|${maxBytes}\n`, "utf8");
  for (const [key, _name, n] of rows) {
    h.update(
      `${key}|${String(n["id"] ?? "")}|${String(n["updated_at"] ?? 0)}|`
      + `${String(n["title"] ?? "")}|${String(n["content"] ?? "").length}\n`,
      "utf8",
    );
  }
  const sig = h.digest("hex");
  const sid = String(s["id"] ?? "");
  if (sid) {
    const hit = MEM_INDEX_CACHE.get(sid);
    if (hit && hit[0] === sig) return hit[1];
  }

  rows.sort((a, b) => {
    const av = Number(a[2]["updated_at"] || a[2]["created_at"] || 0);
    const bv = Number(b[2]["updated_at"] || b[2]["created_at"] || 0);
    return bv - av;
  });
  const total = rows.length;
  let truncated = Boolean(maxLines && total > maxLines);
  const picked = maxLines ? rows.slice(0, maxLines) : rows;
  const lines: string[] = [];
  for (const [, name, n] of picked) {
    const title = String(n["title"] ?? "").trim();
    if (!title) continue;
    const cat = String(n["category"] ?? "其他").trim() || "其他";
    let hook = "";
    for (const ln of String(n["content"] ?? "").split(/\r?\n/)) {
      if (ln.trim()) {
        hook = ln.trim();
        break;
      }
    }
    hook = clipText(hook, 80, "…");
    lines.push(`- [${name}·${cat}] ${title}${hook ? " — " + hook : ""}`);
  }

  let body = lines.join("\n");
  if (maxBytes && Buffer.byteLength(body, "utf8") > maxBytes) {
    body = Buffer.from(body, "utf8").subarray(0, maxBytes).toString("utf8");
    const pos = body.lastIndexOf("\n");
    body = pos >= 0 ? body.slice(0, pos) : "";
    truncated = true;
  }
  let out = "";
  if (body) {
    let head = `【记忆索引】（长期记忆标题清单，共 ${total} 条；正文请用 memory.search `
      + "或检索按需取，不要逐条复述）";
    if (truncated) head += "（已按行数 / 字节上限截断）";
    out = head + "\n" + body;
  }
  if (sid) {
    if (MEM_INDEX_CACHE.size >= MEM_INDEX_CACHE_MAX) {
      const first = MEM_INDEX_CACHE.keys().next();
      if (!first.done) MEM_INDEX_CACHE.delete(first.value);
    }
    MEM_INDEX_CACHE.set(sid, [sig, out]);
  }
  return out;
}

export function clearMemoryIndexCache(): void {
  MEM_INDEX_CACHE.clear();
  PICK_CACHE.clear();
}

export function profileReadBlock(limit = 30): string {
  const kb = loadKb(getProfileKb());
  const nodes = arrOf((kb as Dict | null)?.["nodes"]).filter((n): n is Dict => isDict(n));
  if (!nodes.length) return "";
  const lines = ["【用户画像（只读；供理解用户，不要修改）】"];
  for (const n of nodes.slice(0, Math.max(1, Math.trunc(limit || 30)))) {
    const title = String(n["title"] ?? "").trim();
    if (!title) continue;
    const cat = String(n["category"] ?? "其他");
    const content = clipText(String(n["content"] ?? "").replace(/\n/g, " "), 80);
    lines.push(`- （${cat}）${title}${content ? "：" + content : ""}`);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

// ---------------- 节点 / 边定位 ----------------

function normText(s: unknown): string {
  return String(s ?? "").replace(/\s+/g, "").toLowerCase();
}

function aliasMatches(node: Dict, t: string, nt: string | null = null): boolean {
  for (const a of arrOf(node["aliases"])) {
    const sa = String(a ?? "").trim();
    if (!sa) continue;
    if (sa === t) return true;
    if (nt !== null && normText(sa) === nt) return true;
  }
  return false;
}

export function findNode(
  nodes: Dict[],
  nid: unknown = null,
  title: unknown = null,
  fuzzy = false,
): Dict | null {
  if (nid) {
    for (const n of nodes) {
      if (n["id"] === nid) return n;
    }
  }
  if (!title) return null;
  const t = String(title).trim();
  for (const n of nodes) {
    if (String(n["title"] ?? "").trim() === t || aliasMatches(n, t)) return n;
  }
  if (!fuzzy) return null;
  const nt = normText(t);
  if (nt.length < 2) return null;
  for (const n of nodes) {
    if (normText(n["title"]) === nt || aliasMatches(n, "", nt)) return n;
  }
  const hit = nodes.filter((n) =>
    normText(n["title"]).includes(nt)
    || arrOf(n["aliases"]).some((a) => normText(a).includes(nt)));
  return hit.length === 1 ? hit[0] : null;
}

function truthy(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Boolean(v);
  const s = String(v ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "y", "on", "单向", "有向", "directed", "forward"].includes(s);
}

function edgeDirected(op: Dict, rel: string): boolean {
  if ("bidirectional" in op) return !truthy(op["bidirectional"]);
  if ("directed" in op) return truthy(op["directed"]);
  return !isSymmetric(rel);
}

function sameEdge(edge: Dict, aId: string, bId: string, rel: string, directed: boolean): boolean {
  if (String(edge["relation"] ?? "related") !== rel) return false;
  const ef = edge["from"];
  const et = edge["to"];
  if (ef === aId && et === bId) return true;
  if (!directed && ef === bId && et === aId) return true;
  return false;
}

export function normalizeEdgeFact(raw: unknown): string {
  return String(raw ?? "").split(/\s+/).filter(Boolean).join(" ").slice(0, EDGE_FACT_MAX);
}

export function edgeIsValid(edge: unknown): boolean {  return !(isDict(edge) && edge["invalid_at"]);
}

export function invalidateEdge(edge: Dict, at: unknown = null): boolean {
  if (!isDict(edge) || edge["invalid_at"]) return false;
  edge["invalid_at"] = Number(at || Date.now() / 1000);
  return true;
}

function findEdge(
  edges: Dict[],
  edgeId: unknown = null,
  aId: unknown = null,
  bId: unknown = null,
  rel: unknown = null,
): Dict | null {
  for (const e of edges ?? []) {
    if (!isDict(e) || !edgeIsValid(e)) continue;
    if (edgeId && e["id"] === edgeId) return e;
  }
  if (!(aId && bId)) return null;
  const directed = rel ? !isSymmetric(rel) : null;
  for (const e of edges ?? []) {
    if (!isDict(e) || !edgeIsValid(e)) continue;
    if (rel && String(e["relation"] ?? "related") !== String(rel)) continue;
    const ef = e["from"];
    const et = e["to"];
    if (ef === aId && et === bId) return e;
    if (directed === false && ef === bId && et === aId) return e;
  }
  return null;
}

// ---------------- 写入 ----------------

export interface ApplyResult {
  counts: Record<string, number>;
  problems: string[];
  changed: Record<string, Record<string, string[]>>;
}

/** 把 AI 产出的操作指令应用到会话记忆与允许的知识库。 */
export function applyMemoryOps(
  sessionId: unknown,
  allowedKbIds: unknown[],
  ops: unknown[],
): ApplyResult {
  const problems: string[] = [];
  const data = loadSessions(false);
  const s = findSession(data, sessionId);
  if (!s) return { counts: {}, problems: ["会话不存在"], changed: {} };
  const sess = s as Dict;
  // ensureSessionKbFields：loadSessions → normalizeSession 已经保证
  const kbCache: Record<string, Dict | null> = {};
  let sChanged = false;
  const touched = new Set<string>();
  const counts: Record<string, number> = {};
  const changed: Record<string, Set<string>> = {};
  const changedOut: Record<string, Record<string, Set<string>>> = {};

  const mark = (scopeKey: string, kind: string, itemId: unknown): void => {
    if (!itemId) return;
    const box = changedOut[scopeKey] ?? (changedOut[scopeKey] = {});
    (box[kind] ?? (box[kind] = new Set<string>())).add(String(itemId));
  };

  const allKeys = ["session"].concat(
    (allowedKbIds ?? []).map(String).filter((k) => k !== "session"),
  );

  const scopeStore = (scopeKey: string): [Dict[] | null, Dict[] | null] => {
    if (scopeKey === "session") {
      const mem = sess["memory"] as Dict;
      if (!Array.isArray(mem["nodes"])) mem["nodes"] = [];
      if (!Array.isArray(mem["edges"])) mem["edges"] = [];
      return [mem["nodes"] as Dict[], mem["edges"] as Dict[]];
    }
    if (!allKeys.includes(scopeKey)) return [null, null];
    if (!(scopeKey in kbCache)) kbCache[scopeKey] = loadKb(scopeKey) as Dict | null;
    const kb = kbCache[scopeKey];
    if (!kb) return [null, null];
    if (!Array.isArray(kb["nodes"])) kb["nodes"] = [];
    if (!Array.isArray(kb["edges"])) kb["edges"] = [];
    return [kb["nodes"] as Dict[], kb["edges"] as Dict[]];
  };

  let key = "session";
  const locate = (ref: unknown): [string | null, Dict | null] => {
    if (!ref) return [null, null];
    const r = String(ref);
    for (const k of [key].concat(allKeys.filter((x) => x !== key))) {
      const [nodes] = scopeStore(k);
      if (!nodes) continue;
      const n = findNode(nodes, r, r, true);
      if (n) return [k, n];
    }
    return [null, null];
  };

  for (const rawOp of ops ?? []) {
    if (!isDict(rawOp)) continue;
    const op = rawOp;
    key = String(op["scope"] ?? "session").trim();
    const low = key.toLowerCase();
    if (low.startsWith("scope=")) key = key.split("=").slice(1).join("=").trim();
    else if (low.startsWith("scope:")) key = key.split(":").slice(1).join(":").trim();
    else if (low.startsWith("scope：")) key = key.split("：").slice(1).join("：").trim();
    key = key || "session";
    const kind = String(op["op"] ?? "").toLowerCase();
    if (key !== "session" && !allKeys.includes(key)) {
      problems.push(`作用域 ${key} 不可写`);
      continue;
    }
    const [nodes, edges] = scopeStore(key);
    if (!nodes || !edges) {
      problems.push(`作用域 ${key} 不存在`);
      continue;
    }
    let did = false;
    try {
      if (kind === "add") {
        const title = String(op["title"] ?? "").trim();
        if (!title) continue;
        const exist = findNode(nodes, null, title, true);
        if (exist && !exist["locked"]) {
          if (op["content"]) exist["content"] = op["content"];
          exist["category"] = op["category"] || exist["category"] || "其他";
          if ("aliases" in op) {
            const merged = arrOf(exist["aliases"]).concat(cleanAliases(op["aliases"]));
            exist["aliases"] = cleanAliases(merged);
          }
          applyAppearance(exist, op);
          exist["updated_at"] = Date.now() / 1000;
          did = true;
          counts["update"] = (counts["update"] ?? 0) + 1;
          mark(key, "node_update", exist["id"]);
        } else if (!exist) {
          const node = makeNode(
            title,
            String(op["content"] ?? ""),
            String(op["category"] ?? "其他"),
            arrOf(op["tags"]),
            sessionId,
            {
              size: normalizeSize(op["size"]),
              color: normalizeColor(op["color"]),
              aliases: op["aliases"],
            },
          );
          nodes.push(node);
          did = true;
          counts["add"] = (counts["add"] ?? 0) + 1;
          mark(key, "node_add", node["id"]);
        }
      } else if (kind === "update") {
        const n = findNode(nodes, op["id"], op["title"], true);
        if (n && !n["locked"]) {
          for (const f of ["content", "title", "category", "tags"]) {
            if (op[f]) n[f] = op[f];
          }
          if ("aliases" in op) n["aliases"] = cleanAliases(op["aliases"]);
          applyAppearance(n, op);
          n["updated_at"] = Date.now() / 1000;
          did = true;
          counts["update"] = (counts["update"] ?? 0) + 1;
          mark(key, "node_update", n["id"]);
        } else if (!n) {
          problems.push(`找不到条目「${String(op["title"] ?? op["id"] ?? "")}」`);
        }
      } else if (kind === "delete") {
        const n = findNode(nodes, op["id"], op["title"], true);
        if (n && !n["locked"]) {
          const nid = n["id"];
          const idx = nodes.indexOf(n);
          if (idx >= 0) nodes.splice(idx, 1);
          const keep = edges.filter((e) => e["from"] !== nid && e["to"] !== nid);
          edges.splice(0, edges.length, ...keep);
          did = true;
          counts["delete"] = (counts["delete"] ?? 0) + 1;
        } else if (!n) {
          problems.push(`找不到条目「${String(op["title"] ?? op["id"] ?? "")}」`);
        }
      } else if (kind === "append_note") {
        const n = findNode(nodes, op["id"], op["title"], true);
        if (n && !n["locked"]) {
          const note = appendNodeNote(n, op["content"] ?? "", "ai");
          if (note) {
            did = true;
            counts["append_note"] = (counts["append_note"] ?? 0) + 1;
            mark(key, "node_update", n["id"]);
          } else {
            problems.push("追加内容不能为空");
          }
        } else if (!n) {
          problems.push(`找不到条目「${String(op["title"] ?? op["id"] ?? "")}」`);
        }
      } else if (kind === "link") {
        const rel = normalizeRelation(op["relation"] || op["label"]);
        const directed = edgeDirected(op, rel);
        const fact = normalizeEdgeFact(op["fact"] || op["why"] || op["reason"]);
        const [aScope, a] = locate(op["from"]);
        const [, b] = locate(op["to"]);
        if (!a || !b) {
          const miss = [[op["from"], a], [op["to"], b]]
            .filter(([, n]) => !n)
            .map(([x]) => String(x));
          problems.push(`找不到节点「${miss.join("」「")}」`);
          continue;
        }
        if (a["id"] === b["id"]) {
          problems.push(`两端是同一节点「${String(a["title"] ?? "")}」`);
          continue;
        }
        const tkey = aScope as string;
        const [, tEdges] = scopeStore(tkey);
        if (!tEdges) {
          problems.push(`作用域 ${tkey} 不存在`);
          continue;
        }
        if (!fact) {
          problems.push(`连线必须用 fact 写一句话说明依据：${String(a["title"] ?? "")} → ${String(b["title"] ?? "")}`);
          continue;
        }
        const old = tEdges.find((e) => sameEdge(e, String(a["id"]), String(b["id"]), rel, directed)) ?? null;
        let factUpdated = false;
        if (old) {
          const oldFact = normalizeEdgeFact(old["fact"]);
          if (oldFact === fact) continue;
          if (oldFact) {
            invalidateEdge(old);
            mark(tkey, "edge_update", old["id"]);
          } else {
            old["fact"] = fact;
            if (!("valid_at" in old)) old["valid_at"] = Date.now() / 1000;
            factUpdated = true;
            counts["link"] = (counts["link"] ?? 0) + 1;
            did = true;
            key = tkey;
            mark(tkey, "edge_update", old["id"]);
          }
        }
        if (!factUpdated) {
          const label = String(op["label"] ?? "").trim() || relationLabel(rel);
          const edgeId = newId("e_");
          tEdges.push({
            id: edgeId, from: a["id"], to: b["id"],
            label, relation: rel, directed,
            type: "relation", fact, valid_at: Date.now() / 1000,
          });
          counts["link"] = (counts["link"] ?? 0) + 1;
          did = true;
          key = tkey;
          mark(tkey, "edge_add", edgeId);
        }
      } else if (kind === "unlink") {
        const rawRel = op["relation"] || op["label"];
        const rel = rawRel ? normalizeRelation(rawRel) : null;
        const eid = String(op["edge_id"] ?? op["id"] ?? "").trim();
        const [aScope, a] = op["from"] ? locate(op["from"]) : [null, null];
        const [, b] = op["to"] ? locate(op["to"]) : [null, null];
        if (!eid && !(a && b)) {
          problems.push("unlink 需要 edge_id，或 from / to 两端");
          continue;
        }
        const tkey = (aScope as string | null) || key;
        const [, tEdges] = scopeStore(tkey);
        if (!tEdges) {
          problems.push(`作用域 ${tkey} 不存在`);
          continue;
        }
        const e = findEdge(
          tEdges, eid || null,
          a ? a["id"] : null, b ? b["id"] : null, rel,
        );
        if (!e) {
          problems.push("找不到要失效的关系");
          continue;
        }
        if (invalidateEdge(e)) {
          counts["unlink"] = (counts["unlink"] ?? 0) + 1;
          did = true;
          key = tkey;
          mark(tkey, "edge_update", e["id"]);
        }
      }
    } catch {
      continue;
    }
    if (!did) continue;
    if (key === "session") sChanged = true;
    else touched.add(key);
  }

  if (sChanged) {
    sess["updated_at"] = Date.now() / 1000;
    saveSession(sess as unknown as Session);
  }
  for (const k of touched) {
    const kb = kbCache[k];
    if (kb) saveKb(kb);
  }
  const changedResult: Record<string, Record<string, string[]>> = {};
  for (const [k, vv] of Object.entries(changedOut)) {
    const box: Record<string, string[]> = {};
    for (const [kind, ids] of Object.entries(vv)) {
      if (ids.size) box[kind] = [...ids].sort();
    }
    changedResult[k] = box;
  }
  void changed;
  return { counts, problems, changed: changedResult };
}

/** 给本轮写入的节点 / 边打上「原话锚点」source_msg（消息下标）。 */
export function anchorChanged(
  changed: unknown,
  session: Dict | null,
  msgIndex: unknown,
): number {
  if (!isDict(changed) || typeof msgIndex !== "number" || !Number.isInteger(msgIndex) || msgIndex < 0) {
    return 0;
  }
  const kbs: Record<string, Dict> = {};
  let n = 0;
  for (const [scope, part] of Object.entries(changed)) {
    if (!isDict(part)) continue;
    const ids = new Set<string>();
    for (const kind of ["node_add", "node_update", "edge_add", "edge_update"]) {
      for (const x of arrOf(part[kind])) ids.add(String(x));
    }
    if (!ids.size) continue;
    let targets: unknown[];
    if (scope === "session") {
      const mem = isDict(session?.["memory"]) ? (session?.["memory"] as Dict) : {};
      targets = arrOf(mem["nodes"]).concat(arrOf(mem["edges"]));
    } else {
      let kb = kbs[scope];
      if (!kb) {
        const loaded = loadKb(scope);
        if (!loaded) continue;
        kb = loaded as Dict;
        kbs[scope] = kb;
      }
      targets = arrOf(kb["nodes"]).concat(arrOf(kb["edges"]));
    }
    for (const it of targets) {
      if (isDict(it) && ids.has(String(it["id"] ?? ""))) {
        it["source_msg"] = msgIndex;
        n += 1;
      }
    }
  }
  for (const kb of Object.values(kbs)) saveKb(kb);
  return n;
}

/** 用户画像的只读提示（供 GAL 等「读画像但不写」场景）。 */
export function profileManualText(): string {
  try {
    return manualBlock(loadProfile()).trim();
  } catch {
    return "";
  }
}

// ---------------- 读取成本估算 / 导出 ----------------

/** 估算「AI 读取这些知识库」要花多少输入 token（全量 + 每轮两个口径）。 */
export function kbStats(kbIds: unknown[]): Dict {
  const items: Dict[] = [];
  for (const raw of kbIds ?? []) {
    const kid = String(raw ?? "").trim();
    if (!kid) continue;
    const kb = loadKb(kid);
    if (!kb) continue;
    let chars = 0;
    let toks = 0;
    let pinN = 0;
    let pinChars = 0;
    let pinToks = 0;
    const nodes = (kb.nodes ?? []) as Dict[];
    for (const n of nodes) {
      const text = `${String(n["title"] ?? "")}\n${String(n["content"] ?? "")}`.trim();
      const c = text.length;
      const t = estimateTokens(text);
      chars += c;
      toks += t;
      if (PINNED_CATEGORIES.includes(String(n["category"] ?? "").trim())) {
        pinN += 1;
        pinChars += c;
        pinToks += t;
      }
    }
    items.push({
      id: kid, name: kb.name || kid, nodes: nodes.length,
      chars, tokens: toks,
      pinned_nodes: pinN, pinned_chars: pinChars, pinned_tokens: pinToks,
    });
  }
  const keys = ["nodes", "chars", "tokens", "pinned_nodes", "pinned_chars", "pinned_tokens"];
  const total: Dict = {};
  for (const k of keys) {
    total[k] = items.reduce((n, it) => n + (Number(it[k]) || 0), 0);
  }
  total["libraries"] = items.length;
  const cfg = loadConfig() || {};
  const idxLines = intOrCfg(cfg["memory_index_max_lines"], MEMORY_INDEX_LINES);
  const idxBytes = intOrCfg(cfg["memory_index_max_bytes"], MEMORY_INDEX_BYTES);
  return {
    items, total,
    inject_max_tokens: injectBudget(),
    world_max_chars: WORLD_MAX_CHARS,
    memory_index_enabled: cfg["memory_index_enabled"] !== false,
    memory_index_max_lines: idxLines,
    memory_index_max_bytes: idxBytes,
  };
}

function intOrCfg(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function yamlStr(raw: unknown): string {
  return JSON.stringify(String(raw ?? ""));
}

function mdTitle(n: Dict): string {
  return String(n["title"] ?? "").trim() || "(无标题)";
}

function fmtDate(ts: unknown, withTime = false): string {
  const ms = Number(ts) || 0;
  if (!ms) return "";
  const d = new Date(ms * 1000);
  const p = (x: number): string => String(x).padStart(2, "0");
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return withTime ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` : day;
}

/** 节点 + 关系拼成 Markdown：YAML frontmatter + 节点正文 + 链接 + 事实清单。 */
export function kbMarkdown(kb: Dict): string {
  const nodes = ((kb["nodes"] ?? []) as unknown[]).filter((n): n is Dict => isDict(n));
  const byId = new Map<string, Dict>();
  for (const n of nodes) byId.set(String(n["id"] ?? ""), n);
  const adj = new Map<string, Array<[string, Dict, boolean, boolean]>>();
  const facts: Array<[Dict, string, Dict, boolean, string]> = [];
  for (const e of ((kb["edges"] ?? []) as unknown[])) {
    if (!isDict(e) || !edgeIsValid(e)) continue;
    const a = e["from"];
    const b = e["to"];
    const label = String(e["label"] || e["relation"] || "相关");
    const fact = String(e["fact"] ?? "").trim();
    const na = byId.get(String(a ?? ""));
    const nb = byId.get(String(b ?? ""));
    if (na && nb) {
      const directed = Boolean(e["directed"]);
      const la = adj.get(String(a)) ?? [];
      la.push([label, nb, directed, true]);
      adj.set(String(a), la);
      if (!directed) {
        const lb = adj.get(String(b)) ?? [];
        lb.push([label, na, directed, false]);
        adj.set(String(b), lb);
      }
      facts.push([na, label, nb, directed, fact]);
    }
  }
  const name = String(kb["name"] || "知识库");
  const lines: string[] = ["---", "title: " + yamlStr(name)];
  if (kb["id"]) lines.push("id: " + yamlStr(kb["id"]));
  lines.push(
    `nodes: ${nodes.length}`,
    `relations: ${facts.length}`,
    "exported: " + fmtDate(Date.now() / 1000, true),
    "generator: Galgame_monster",
  );
  const tags = [...new Set(
    nodes.flatMap((n) => ((n["tags"] ?? []) as unknown[]).map((t) => String(t).trim())).filter(Boolean),
  )].sort();
  if (tags.length) lines.push("tags: [" + tags.map((t) => yamlStr(t)).join(", ") + "]");
  lines.push("---", "", "# " + name, "");
  for (const n of nodes) {
    lines.push("## " + mdTitle(n));
    const meta: string[] = [];
    if (n["category"]) meta.push("分类：" + String(n["category"]));
    if (Array.isArray(n["tags"]) && (n["tags"] as unknown[]).length) {
      meta.push("标签：" + (n["tags"] as unknown[]).map((x) => String(x)).join("、"));
    }
    if (Array.isArray(n["aliases"]) && (n["aliases"] as unknown[]).length) {
      meta.push("别名：" + (n["aliases"] as unknown[]).map((x) => String(x)).join("、"));
    }
    if (n["id"]) meta.push("id：" + String(n["id"]));
    if (meta.length) lines.push("", "> " + meta.join(" · "));
    const body = String(n["content"] ?? "").trim();
    if (body) lines.push("", body);
    const notes = ((n["notes"] ?? []) as unknown[]).filter((x): x is Dict => isDict(x));
    if (notes.length) {
      lines.push("", "**补充**");
      for (const note of notes) {
        const when = fmtDate(note["created_at"]);
        const text = String(note["content"] ?? "").trim();
        if (text) lines.push("- " + (when ? `[${when}] ` : "") + text);
      }
    }
    const rels = adj.get(String(n["id"] ?? "")) ?? [];
    if (rels.length) {
      lines.push("", "**关联**");
      for (const [label, other, directed, out] of rels) {
        const arrow = directed ? (out ? "→" : "←") : "⇄";
        lines.push(`- ${label} ${arrow} [[${mdTitle(other)}]]`);
      }
    }
    lines.push("");
  }
  if (facts.length) {
    lines.push("## 事实", "");
    for (const [a, label, b, directed, fact] of facts) {
      const head = directed
        ? `[[${mdTitle(a)}]] --${label}--> [[${mdTitle(b)}]]`
        : `[[${mdTitle(a)}]] ⇄ [[${mdTitle(b)}]]（${label}）`;
      lines.push("- " + head + (fact ? "：" + fact : ""));
    }
    lines.push("");
  }
  return lines.join("\n");
}
