/**
 * 笔记库：读取（tree / graph / backlinks / search）与
 * 写入（增删改 / 文件夹 / 改名 / 移动 / 双链改写 / 对话来源索引）。
 * 存储是 data/notes/ 下的普通 Markdown。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DATA_DIR, NOTES_DIR, readJson, writeJson } from "@gm/shared";
import type { NoteNode } from "@gm/shared";
import {
  deleteAnnotation as annoDelete, dropNoteKeys, listAnnotations as annoList, remapNoteKeys, saveAnnotation as annoSave,
} from "./anno.ts";
import { escapeRegExp as escapeRe, isDir, pad2 } from "@gm/shared/util";
const WIKILINK_RE = /\[\[([^\[\]\n]+?)\]\]/g;
/** 正文标签：必须由空白或中文标点分隔，避免标题 # / URL 锚点 / 颜色值误判。 */
const TAG_RE = /(?:^|[\s，。；：、])#([\p{L}\p{N}_][\p{L}\p{N}_/-]*)/gu;
const INVALID_RE = /[\\/:*?"<>|\x00-\x1f]/;
const INVALID_RE_G = /[\\/:*?"<>|\x00-\x1f]/g;
const LINK_FILE = resolve(DATA_DIR, "note_links.json");
const LINK_MAX = 5000;
/** 版本快照：存放在 notes/.versions/<路径哈希>/<毫秒>.md，不进入笔记树。 */
const VERSIONS_DIR = resolve(NOTES_DIR, ".versions");
const VERSION_KEEP = 40;
const VERSION_GAP_MS = 60_000;
const VERSION_MAX_BYTES = 512 * 1024;
interface NoteMeta {
  mtimeMs: number;
  createdMs: number;
  size: number;
  text: string;
  title: string;
  stem: string;
  links: string[];
  tags: string[];
}
/** rel -> meta（只读缓存；本进程不写笔记，失效靠 mtime+size） */
const INDEX = new Map<string, NoteMeta>();
let INDEX_ROOT: string | null = null;
function safe(relpath: unknown, mustExist = false): string | null {
  if (typeof relpath !== "string") return null;
  const rel = relpath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!rel || rel.includes("\x00")) return null;
  const parts = rel.split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length || parts.some((p) => p === "..")) return null;
  if (parts.some((p) => INVALID_RE.test(p))) return null;
  // 不允许读写隐藏目录（.versions 等内部数据），避免从笔记接口触达版本快照。
  if (parts.some((p) => p.startsWith("."))) return null;
  const root = resolve(NOTES_DIR);
  const abs = resolve(root, ...parts);
  if (abs !== root && !abs.startsWith(root + sep)) return null;
  if (mustExist && !existsSync(abs)) return null;
  return abs;
}
function relOf(abs: string): string {
  return abs.slice(resolve(NOTES_DIR).length + 1).replace(/\\/g, "/");
}
export function noteTitle(rel: string): string {
  const base = rel.toLowerCase().endsWith(".md") ? rel.slice(0, -3) : rel;
  return base.split("/").pop() ?? base;
}
/** {相对路径: 全文}。 */
export function allNotes(): Record<string, string> {
  const root = resolve(NOTES_DIR);
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    const files: string[] = [];
    const dirs: string[] = [];
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const abs = join(dir, name);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) dirs.push(abs);
      else if (name.toLowerCase().endsWith(".md")) files.push(abs);
    }
    // os.walk：先当前目录的文件，再递归子目录
    for (const abs of files) {
      const rel = abs.slice(root.length + 1).replace(/\\/g, "/");
      try {
        out[rel] = readFileSync(abs, "utf8");
      } catch {
        /* 读不到就跳过 */
      }
    }
    for (const abs of dirs) walk(abs);
  };
  walk(root);
  return out;
}
function linkTargets(text: unknown): string[] {
  const out: string[] = [];
  for (const m of String(text ?? "").matchAll(WIKILINK_RE)) {
    const raw = (m[1].split("|")[0].split("#")[0] ?? "").trim();
    if (raw) out.push(raw);
  }
  return out;
}
function normalizeTag(raw: unknown): string {
  return String(raw ?? "").replace(/^#+/, "").replace(/^\/+|\/+$/g, "").trim().toLowerCase();
}
function addTag(out: Set<string>, raw: unknown): void {
  const t = normalizeTag(raw);
  if (!t || t.length > 64 || /^\d+$/.test(t)) return;
  if (!/^[\p{L}\p{N}_/-]+$/u.test(t)) return;
  out.add(t);
}
/** 提取笔记标签：YAML frontmatter（tags / tag）+ 正文 #标签；忽略标题、代码块与行内代码。 */
export function tagsOf(text: unknown): string[] {
  const src = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!src) return [];
  const out = new Set<string>();
  let body = src;
  const fm = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(src);
  if (fm) {
    body = src.slice(fm[0].length);
    const lines = fm[1].split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = /^(?:tags|tag)\s*:\s*(.*)$/i.exec(lines[i].trim());
      if (!m) continue;
      const inline = m[1].trim();
      if (inline) {
        const raw = inline.replace(/^\[|\]$/g, "").trim();
        for (const part of raw.split(/[,\s]+/)) addTag(out, part.replace(/^["']|["']$/g, ""));
      } else {
        for (let j = i + 1; j < lines.length; j++) {
          const sub = lines[j];
          if (!/^\s+/.test(sub)) break;
          const li = /^\s*-\s*(.+?)\s*$/.exec(sub);
          if (li) addTag(out, li[1].replace(/^["']|["']$/g, ""));
        }
      }
    }
  }
  const clean = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]*`/g, " ");
  for (const m of clean.matchAll(TAG_RE)) addTag(out, m[1]);
  return [...out];
}
function richNameIndex(notes: Map<string, NoteMeta>): Map<string, string> {
  const idx = nameIndex(notes);
  for (const rel of notes.keys()) {
    const lowRel = rel.toLowerCase();
    if (!idx.has(lowRel)) idx.set(lowRel, rel);
    const base = lowRel.split("/").pop() ?? lowRel;
    if (!idx.has(base)) idx.set(base, rel);
  }
  return idx;
}
interface AttachmentFile {
  rel: string;
  name: string;
  folder: string;
  createdMs: number;
  updatedMs: number;
}
/** 仅 rich 图谱使用：扫描笔记目录里的非 .md 附件（跳过隐藏文件），按完整路径与文件名建索引。 */
function attachmentFiles(): Map<string, AttachmentFile> {
  const out = new Map<string, AttachmentFile>();
  const root = resolve(NOTES_DIR);
  if (!existsSync(root)) return out;
  const walk = (dir: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const abs = join(dir, name);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(abs);
        continue;
      }
      if (name.toLowerCase().endsWith(".md")) continue;
      const rel = abs.slice(root.length + 1).replace(/\\/g, "/");
      const folder = dirname(rel).replace(/\\/g, "/");
      const info: AttachmentFile = {
        rel, name, folder: folder === "." ? "/" : folder,
        createdMs: st.birthtimeMs || st.mtimeMs, updatedMs: st.mtimeMs,
      };
      out.set(rel.toLowerCase(), info);
      const base = name.toLowerCase();
      if (!out.has(base)) out.set(base, info);
    }
  };
  walk(root);
  return out;
}
function resolveAttachment(map: Map<string, AttachmentFile>, target: string): AttachmentFile | null {
  const raw = String(target ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!raw) return null;
  const low = raw.toLowerCase();
  return map.get(low) ?? map.get(low.split("/").pop() ?? low) ?? null;
}
export function listTree(): NoteNode[] {
  const walk = (dir: string): NoteNode[] => {
    const out: NoteNode[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return out;
    }
    names.sort((a, b) => {
      const da = isDir(join(dir, a)) ? 0 : 1;
      const db = isDir(join(dir, b)) ? 0 : 1;
      if (da !== db) return da - db;
      const la = a.toLowerCase();
      const lb = b.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    });
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const p = join(dir, name);
      if (isDir(p)) {
        out.push({ type: "dir", name, path: relOf(p), children: walk(p) });
      } else if (name.toLowerCase().endsWith(".md")) {
        let st;
        try {
          st = statSync(p);
        } catch {
          continue;
        }
        out.push({
          type: "file", name: name.slice(0, -3), path: relOf(p), size: st.size, mtime: st.mtimeMs / 1000,
        });
      }
    }
    return out;
  };
  return walk(NOTES_DIR);
}
/** 对齐 Python 文本模式的 universal newlines：\r\n / \r → \n */
function readText(p: string): string {
  return readFileSync(p, "utf8").replace(/\r\n?/g, "\n");
}
function normalizeText(value: unknown): string {
  return String(value ?? "").replace(/\r\n?/g, "\n");
}
/** 内容版本号：用于多标签/多窗口保存冲突检测。 */
export function contentRev(text: unknown): string {
  return createHash("sha1").update(normalizeText(text), "utf8").digest("hex").slice(0, 16);
}
function versionDir(rel: string): string {
  const key = createHash("sha1").update(rel, "utf8").digest("hex").slice(0, 20);
  return join(VERSIONS_DIR, key);
}
interface NoteVersion {
  id: string;
  ts: number;
  size: number;
}
function versionFiles(rel: string): NoteVersion[] {
  const dir = versionDir(rel);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: NoteVersion[] = [];
  for (const name of names) {
    const m = /^(\d{13})\.md$/.exec(name);
    if (!m) continue;
    try {
      const st = statSync(join(dir, name));
      out.push({ id: m[1], ts: Number(m[1]), size: st.size });
    } catch {
      /* 跳过读不到的文件 */
    }
  }
  out.sort((a, b) => b.ts - a.ts);
  return out;
}
/** 写入一份版本快照；默认每分钟最多一份，force=true 时强制新建。 */
function snapshotVersion(rel: string, text: string, force = false): string {
  if (!text) return "";
  if (Buffer.byteLength(text, "utf8") > VERSION_MAX_BYTES) return "";
  const files = versionFiles(rel);
  const now = Date.now();
  if (!force && files[0] && now - files[0].ts < VERSION_GAP_MS) return "";
  let ts = now;
  const dir = versionDir(rel);
  mkdirSync(dir, { recursive: true });
  while (existsSync(join(dir, `${ts}.md`))) ts += 1;
  try {
    atomicWrite(join(dir, `${ts}.md`), text);
  } catch {
    return "";
  }
  const all = versionFiles(rel);
  for (const old of all.slice(VERSION_KEEP)) {
    try {
      unlinkSync(join(dir, `${old.id}.md`));
    } catch {
      /* ignore */
    }
  }
  return String(ts);
}
export function readNote(relpath: unknown): string | null {
  const p = safe(relpath, true);
  if (!p || !existsSync(p)) return null;
  try {
    return readText(p);
  } catch {
    return null;
  }
}
function refreshIndex(): Map<string, NoteMeta> {
  const root = resolve(NOTES_DIR);
  if (INDEX_ROOT !== root) {
    INDEX.clear();
    INDEX_ROOT = root;
  }
  const alive = new Set<string>();
  const walk = (dir: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    // 对齐 os.walk(topdown)：先把当前目录的文件都处理完，再按顺序递归子目录
    const subdirs: string[] = [];
    for (const name of names) {
      const p = join(dir, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!name.startsWith(".")) subdirs.push(p);
        continue;
      }
      if (name.startsWith(".") || !name.toLowerCase().endsWith(".md")) continue;
      const rel = relOf(p);
      alive.add(rel);
      const hit = INDEX.get(rel);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) continue;
      let text: string;
      try {
        text = readText(p);
      } catch {
        INDEX.delete(rel);
        alive.delete(rel);
        continue;
      }
      const stem = rel.toLowerCase().endsWith(".md") ? rel.slice(0, -3) : rel;
      INDEX.set(rel, {
        mtimeMs: st.mtimeMs, createdMs: st.birthtimeMs || st.mtimeMs, size: st.size, text,
        title: noteTitle(rel), stem, links: linkTargets(text), tags: tagsOf(text),
      });
    }
    for (const p of subdirs) walk(p);
  };
  walk(NOTES_DIR);
  for (const rel of [...INDEX.keys()]) if (!alive.has(rel)) INDEX.delete(rel);
  return INDEX;
}
function notesMeta(): Map<string, NoteMeta> {
  return new Map(refreshIndex());
}
/** 让索引条目失效（只删缓存，不读盘）。 */
function invalidateIndex(rel?: string | null, isDir = false): void {
  if (rel === undefined || rel === null) {
    INDEX.clear();
    return;
  }
  if (isDir) {
    const pre = rel + "/";
    for (const k of [...INDEX.keys()]) {
      if (k === rel || k.startsWith(pre)) INDEX.delete(k);
    }
  } else {
    INDEX.delete(rel);
  }
}
function nameIndex(notes: Map<string, NoteMeta>): Map<string, string> {
  const idx = new Map<string, string>();
  for (const [rel, meta] of notes) {
    const stem = meta.stem.toLowerCase();
    if (!idx.has(stem)) idx.set(stem, rel);
    const short = stem.split("/").pop() ?? stem;
    if (!idx.has(short)) idx.set(short, rel);
  }
  return idx;
}
interface NoteGraphNode {
  id: string;
  label: string;
  folder: string;
  missing: boolean;
  kind?: "note" | "missing" | "tag" | "attachment";
  tags?: string[];
  created?: number;
  updated?: number;
  text?: string;
}
interface NoteGraphEdge {
  id: string;
  from: string;
  to: string;
  kind?: "link" | "tag" | "attachment";
}
interface NoteGraph {
  nodes: NoteGraphNode[];
  edges: NoteGraphEdge[];
}
interface GraphOptions {
  rich?: boolean;
  text?: boolean;
}
export function graph(opts: GraphOptions = {}): NoteGraph {
  const rich = opts.rich === true;
  const notes = notesMeta();
  const byName = rich ? richNameIndex(notes) : nameIndex(notes);
  const nodes: NoteGraphNode[] = [];
  const edges: NoteGraphEdge[] = [];
  const seen = new Set<string>();
  const ghosts = new Map<string, NoteGraphNode>();
  const attachments = rich ? attachmentFiles() : null;
  const attachNodes = new Map<string, NoteGraphNode>();
  const tagNodes = new Map<string, NoteGraphNode>();
  for (const [rel, meta] of notes) {
    const folder = dirname(rel).replace(/\\/g, "/");
    const base: NoteGraphNode = {
      id: rel, label: meta.title, folder: folder === "." ? "/" : folder, missing: false,
    };
    if (rich) {
      base.kind = "note";
      base.tags = meta.tags;
      base.created = meta.createdMs;
      base.updated = meta.mtimeMs;
      if (opts.text === true) base.text = meta.text;
    }
    nodes.push(base);
  }
  const sorted = [...notes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [rel, meta] of sorted) {
    for (const t of meta.links) {
      const lowT = t.toLowerCase();
      const tgt = byName.get(lowT) ?? byName.get((t.split("/").pop() ?? lowT).toLowerCase());
      if (tgt) {
        if (tgt === rel) continue;
        const key = `${rel}\u0000${tgt}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push(rich ? { id: `e${edges.length}`, from: rel, to: tgt, kind: "link" } : { id: `e${edges.length}`, from: rel, to: tgt });
        continue;
      }
      if (rich && attachments) {
        const att = resolveAttachment(attachments, t);
        if (att) {
          let anode = attachNodes.get(att.rel);
          if (!anode) {
            anode = {
              id: att.rel, label: att.name, folder: att.folder, missing: false,
              kind: "attachment", created: att.createdMs, updated: att.updatedMs,
            };
            attachNodes.set(att.rel, anode);
            nodes.push(anode);
          }
          const key = `${rel}\u0000${att.rel}`;
          if (!seen.has(key)) {
            seen.add(key);
            edges.push({ id: `e${edges.length}`, from: rel, to: att.rel, kind: "attachment" });
          }
          continue;
        }
      }
      const gid = "missing:" + t;
      let ghost = ghosts.get(gid);
      if (!ghost) {
        ghost = rich
          ? { id: gid, label: t, folder: "", missing: true, kind: "missing", created: meta.createdMs }
          : { id: gid, label: t, folder: "", missing: true };
        ghosts.set(gid, ghost);
        nodes.push(ghost);
      } else if (rich && ghost.created != null && meta.createdMs < ghost.created) {
        ghost.created = meta.createdMs;
      }
      const key = `${rel}\u0000${gid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push(rich ? { id: `e${edges.length}`, from: rel, to: gid, kind: "link" } : { id: `e${edges.length}`, from: rel, to: gid });
    }
    if (rich) {
      for (const tag of meta.tags) {
        const gid = `tag:#${tag}`;
        let tnode = tagNodes.get(gid);
        if (!tnode) {
          tnode = {
            id: gid, label: `#${tag}`, folder: "", missing: false, kind: "tag",
            created: meta.createdMs, updated: meta.mtimeMs,
          };
          tagNodes.set(gid, tnode);
          nodes.push(tnode);
        } else if (meta.createdMs < (tnode.created ?? Infinity)) {
          tnode.created = meta.createdMs;
        }
        const key = `${rel}\u0000${gid}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ id: `e${edges.length}`, from: rel, to: gid, kind: "tag" });
      }
    }
  }
  return { nodes, edges };
}
function snippet(text: string, needle: string): string {
  for (const line of String(text ?? "").split("\n")) {
    if (line.includes(needle)) return line.trim().slice(0, 120);
  }
  return "";
}
export function backlinks(relpath: unknown,): Array<{ path: string; name: string; snippet: string }> {
  const rel = String(relpath ?? "");
  const name = noteTitle(rel).toLowerCase();
  const stem = (rel.toLowerCase().endsWith(".md") ? rel.slice(0, -3) : rel).toLowerCase();
  const out: Array<{ path: string; name: string; snippet: string }> = [];
  for (const [other, meta] of notesMeta()) {
    if (other === rel) continue;
    for (const t of meta.links) {
      const low = t.toLowerCase();
      if (low === name || low === stem) {
        out.push({ path: other, name: meta.title, snippet: snippet(meta.text, t) });
        break;
      }
    }
  }
  return out;
}
interface NoteHit {
  path: string;
  name: string;
  line: number;
  snippet: string;
}
export function search(q: unknown, limit = 60): NoteHit[] {
  const query = String(q ?? "").trim();
  if (!query) return [];
  const low = query.toLowerCase();
  const hits: NoteHit[] = [];
  const sorted = [...notesMeta().entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [rel, meta] of sorted) {
    const name = meta.title;
    if (name.toLowerCase().includes(low)) {
      hits.push({ path: rel, name, line: 0, snippet: "" });
    }
    const text = meta.text;
    if (text.toLowerCase().includes(low)) {
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(low)) {
          hits.push({ path: rel, name, line: i + 1, snippet: lines[i].trim().slice(0, 120) });
          break;
        }
      }
    }
    if (hits.length >= limit) break;
  }
  return hits.slice(0, limit);
}
// ============================================================
// 写入：增删改 / 文件夹 / 改名 / 移动
// ============================================================
type Dict = Record<string, unknown>;
function ensureNotesDir(): void {
  mkdirSync(NOTES_DIR, { recursive: true });
}
/** 清洗文件名 / 文件夹名：去掉非法字符与首尾空白、点。 */
export function cleanName(name: unknown): string {
  return String(name ?? "").replace(INVALID_RE_G, "").trim().replace(/^[. ]+|[. ]+$/g, "");
}
/** 同目录临时文件 + rename：中途崩溃不会留下半截笔记。
 *  写入时按 Python 文本模式把 \n 转成平台换行（Windows 上是 \r\n），保证与旧版字节一致。 */
function atomicWrite(p: string, text: string): void {
  const dir = dirname(p) || ".";
  const tmp = join(dir, `.gm-${randomBytes(6).toString("hex")}.tmp`);
  const body = process.platform === "win32" ? text.replace(/\n/g, "\r\n") : text;
  try {
    writeFileSync(tmp, body, "utf8");
    renameSync(tmp, p);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}
function writeRaw(p: string, text: string): boolean {
  try {
    const d = dirname(p);
    if (d) mkdirSync(d, { recursive: true });
    atomicWrite(p, text);
  } catch (err) {
    console.log(`[笔记] 写入失败 ${relOf(p)}：${(err as Error).message}`);
    return false;
  }
  invalidateIndex(relOf(p));
  return true;
}
export function writeNote(relpath: unknown, content: unknown): boolean {
  ensureNotesDir();
  const p = safe(relpath);
  if (!p || isDir(p)) return false;
  return writeRaw(p, normalizeText(content));
}
interface NoteSaveResult {
  ok: boolean;
  rev: string;
  conflict?: boolean;
  /** 冲突时返回服务器上的当前内容，供前端重新载入。 */
  content?: string;
  versioned?: boolean;
}
/**
 * 用户保存：带版本号冲突检测，并在覆盖前创建版本快照。
 * - baseRev 与服务端当前版本不一致且未 force 时返回 conflict；
 * - 内容没变化时不写盘、不产生版本。
 */
export function saveNote(relpath: unknown, content: unknown,
  opts: { baseRev?: unknown; force?: boolean; version?: boolean } = {},): NoteSaveResult {
  ensureNotesDir();
  const p = safe(relpath);
  if (!p || isDir(p)) return { ok: false, rev: "" };
  const text = normalizeText(content);
  let existing: string | null = null;
  try {
    existing = existsSync(p) ? readText(p) : null;
  } catch {
    existing = null;
  }
  const currentRev = existing == null ? "" : contentRev(existing);
  const baseRev = typeof opts.baseRev === "string" ? opts.baseRev : "";
  if (baseRev && existing != null && currentRev !== baseRev && !opts.force) {
    return { ok: false, conflict: true, rev: currentRev, content: existing };
  }
  if (existing === text) return { ok: true, rev: currentRev, versioned: false };
  let versioned = "";
  if (existing != null && existing !== "" && opts.version !== false) versioned = snapshotVersion(relOf(p), existing, false);
  if (!writeRaw(p, text)) return { ok: false, rev: "" };
  return { ok: true, rev: contentRev(text), versioned: !!versioned };
}
export function listVersions(relpath: unknown): NoteVersion[] {
  const p = safe(relpath);
  if (!p) return [];
  return versionFiles(relOf(p));
}
export function readVersion(relpath: unknown, versionId: unknown): string | null {
  const p = safe(relpath);
  if (!p) return null;
  const id = String(versionId ?? "").trim();
  if (!/^\d{13}$/.test(id)) return null;
  const file = join(versionDir(relOf(p)), `${id}.md`);
  if (!existsSync(file)) return null;
  try {
    return readText(file);
  } catch {
    return null;
  }
}
/** 手动保存当前内容为一个版本（版本对比面板的「保存当前版本」）。 */
export function createVersion(relpath: unknown): string {
  const p = safe(relpath, true);
  if (!p) return "";
  try {
    return snapshotVersion(relOf(p), readText(p), true);
  } catch {
    return "";
  }
}
/** 新建笔记；已存在则返回 [false, 已存在的路径]。 */
export function createNote(relpath: unknown, content = ""): [boolean, string] {
  ensureNotesDir();
  const p = safe(relpath);
  if (!p) return [false, "路径非法"];
  if (existsSync(p)) return [false, relOf(p)];
  try {
    const d = dirname(p);
    if (d) mkdirSync(d, { recursive: true });
    atomicWrite(p, String(content ?? ""));
  } catch (err) {
    return [false, `创建失败：${(err as Error).message}`];
  }
  invalidateIndex(relOf(p));
  return [true, relOf(p)];
}
export function deleteNote(relpath: unknown): boolean {
  const p = safe(relpath, true);
  if (!p || isDir(p)) return false;
  const rel = relOf(p);
  try {
    rmSync(p);
  } catch {
    return false;
  }
  invalidateIndex(rel);
  dropLinks(rel);
  dropNoteKeys(rel);
  return true;
}
export function createFolder(relpath: unknown): [boolean, string] {
  ensureNotesDir();
  const p = safe(relpath);
  if (!p) return [false, "路径非法"];
  if (existsSync(p)) return [false, "已存在"];
  mkdirSync(p, { recursive: true });
  return [true, relOf(p)];
}
export function deleteFolder(relpath: unknown): boolean {
  const p = safe(relpath, true);
  if (!p || !isDir(p)) return false;
  const rel = relOf(p);
  rmSync(p, { recursive: true, force: true });
  invalidateIndex(rel, true);
  dropLinks(rel, true);
  dropNoteKeys(rel, true);
  return true;
}
/** 改名后自动更新其它笔记里的 [[旧名]] / [[旧名|别名]] / [[旧名#锚点]]。 */
function rewriteLinks(oldStem: string, newStem: string): void {
  if (!oldStem || oldStem === newStem) return;
  const newBase = newStem.split("/").pop() ?? newStem;
  const pairs: Array<[string, string]> = [[oldStem, newStem]];
  const short = oldStem.split("/").pop() ?? oldStem;
  if (oldStem.includes("/") && newBase !== newStem) pairs.push([short, newBase]);
  const subs: Array<[RegExp, string]> = [];
  const used = new Set<string>();
  for (const [oldF, newF] of pairs) {
    if (!oldF || used.has(oldF.toLowerCase())) continue;
    used.add(oldF.toLowerCase());
    subs.push([
      new RegExp(`\\[\\[\\s*${escapeRe(oldF)}\\s*([|#][^\\[\\]\\n]*)?\\]\\]`, "gi"),
      newF, ]);
  }
  if (!subs.length) return;
  for (const [rel, meta] of [...notesMeta().entries()]) {
    const text = meta.text;
    let newText = text;
    for (const [pat, nf] of subs) {
      newText = newText.replace(pat, (_m, suffix: string | undefined) =>
        `[[${nf}${suffix ?? ""}]]`);
    }
    if (newText !== text) writeNote(rel, newText);
  }
}
/** 重命名文件或文件夹（同一目录内）；笔记会顺带改写其它笔记里的双链。 */
export function renamePath(relpath: unknown, newName: unknown): [boolean, string] {
  const p = safe(relpath, true);
  if (!p) return [false, "不存在"];
  let name = cleanName(newName);
  if (!name) return [false, "名称非法"];
  const file = !isDir(p);
  if (file && !name.toLowerCase().endsWith(".md")) name += ".md";
  const newPath = join(dirname(p), name);
  if (existsSync(newPath) && resolve(newPath) !== resolve(p)) return [false, "同名已存在"];
  const oldRel = relOf(p);
  const oldStem = oldRel.toLowerCase().endsWith(".md") ? oldRel.slice(0, -3) : oldRel;
  try {
    renameSync(p, newPath);
  } catch (err) {
    return [false, `重命名失败：${(err as Error).message}`];
  }
  const newRel = relOf(newPath);
  invalidateIndex(oldRel, !file);
  invalidateIndex(newRel, !file);
  remapLinkPaths(oldRel, newRel, !file);
  remapNoteKeys(oldRel, newRel, !file);
  if (file) {
    const newStem = newRel.toLowerCase().endsWith(".md") ? newRel.slice(0, -3) : newRel;
    rewriteLinks(oldStem, newStem);
  }
  return [true, newRel];
}
function normTargetDir(targetDir: unknown): string {
  return String(targetDir ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}
/** 把笔记移动到另一个目录（targetDir="" 表示根目录）。双链按名字解析，不必改写。 */
function moveNote(relpath: unknown, targetDir: unknown): [boolean, string] {
  const p = safe(relpath, true);
  if (!p || isDir(p)) return [false, "笔记不存在"];
  const tdir = normTargetDir(targetDir);
  let d: string;
  if (tdir) {
    const cand = safe(tdir);
    if (!cand || !isDir(cand)) return [false, "目标文件夹不存在"];
    d = cand;
  } else {
    d = NOTES_DIR;
  }
  const newPath = join(d, basename(p));
  if (resolve(newPath) === resolve(p)) return [true, relOf(p)];
  if (existsSync(newPath)) return [false, "目标位置已有同名笔记"];
  const oldRel = relOf(p);
  try {
    renameSync(p, newPath);
  } catch (err) {
    return [false, `移动失败：${(err as Error).message}`];
  }
  const newRel = relOf(newPath);
  invalidateIndex(oldRel);
  invalidateIndex(newRel);
  remapLinkPaths(oldRel, newRel);
  remapNoteKeys(oldRel, newRel);
  return [true, newRel];
}
/** 移动笔记或文件夹（文件树拖拽用）。 */
export function movePath(relpath: unknown, targetDir: unknown): [boolean, string] {
  const p = safe(relpath, true);
  if (!p) return [false, "不存在"];
  if (!isDir(p)) return moveNote(relpath, targetDir);
  const tdir = normTargetDir(targetDir);
  let d: string;
  if (tdir) {
    const cand = safe(tdir);
    if (!cand || !isDir(cand)) return [false, "目标文件夹不存在"];
    d = cand;
  } else {
    d = NOTES_DIR;
  }
  const src = resolve(p);
  const dst = resolve(join(d, basename(p)));
  const tdirAbs = resolve(d);
  if (src === dst) return [true, relOf(p)];
  if (tdirAbs === src || tdirAbs.startsWith(src + sep)) return [false, "不能移动到自身或子目录"];
  if (existsSync(dst)) return [false, "目标位置已有同名文件夹"];
  const oldRel = relOf(p);
  try {
    renameSync(p, dst);
  } catch (err) {
    return [false, `移动失败：${(err as Error).message}`];
  }
  const newRel = relOf(dst);
  invalidateIndex(oldRel, true);
  invalidateIndex(newRel, true);
  remapLinkPaths(oldRel, newRel, true);
  remapNoteKeys(oldRel, newRel, true);
  return [true, newRel];
}
// ---- 对话 → 笔记的来源索引（data/note_links.json） ----
function loadLinks(): Dict[] {
  const data = readJson<unknown>(LINK_FILE, []);
  return Array.isArray(data) ? data.filter((x): x is Dict => !!x && typeof x === "object" && !Array.isArray(x)) : [];
}
function saveLinks(items: Dict[]): void {
  mkdirSync(dirname(LINK_FILE), { recursive: true });
  writeJson(LINK_FILE, items.slice(-LINK_MAX), null);
}
function remapLinkPaths(oldRelIn: string, newRelIn: string, isDir = false): void {
  const oldRel = String(oldRelIn ?? "").replace(/\\/g, "/");
  const newRel = String(newRelIn ?? "").replace(/\\/g, "/");
  if (!oldRel || !newRel || oldRel === newRel) return;
  const items = loadLinks();
  let changed = false;
  for (const it of items) {
    const p = String(it["note_path"] ?? "");
    if (p === oldRel) it["note_path"] = newRel;
    else if (isDir && p.startsWith(oldRel + "/")) it["note_path"] = newRel + p.slice(oldRel.length);
    else continue;
    it["note_title"] = noteTitle(String(it["note_path"]));
    changed = true;
  }
  if (changed) saveLinks(items);
}
function dropLinks(relIn: string, isDir = false): void {
  const rel = String(relIn ?? "").replace(/\\/g, "/");
  if (!rel) return;
  const items = loadLinks();
  const kept = items.filter((it) => !(it["note_path"] === rel
      || (isDir && String(it["note_path"] ?? "").startsWith(rel + "/"))),);
  if (kept.length !== items.length) saveLinks(kept);
}
// ============================================================
// 笔记批注：统一存在 annotations 表（doc_key = notes:<相对路径>）
// ============================================================
function annoKey(rel: string): string {
  return "notes:" + rel.replace(/\\/g, "/");
}
/** 笔记批注列表。 */
export function listNoteAnnotations(relpath: unknown): Dict[] {
  if (!safe(relpath)) return [];
  const out: Dict[] = [];
  for (const it of annoList(annoKey(String(relpath)))) {
    const anchor = (it["anchor"] && typeof it["anchor"] === "object"
      ? it["anchor"] : {}) as Dict;
    const nth = Math.trunc(Number(anchor["nth"] ?? it["nth"] ?? 0)) || 0;
    out.push({
      id: it["id"], kind: it["kind"] || "note", quote: it["quote"] || "", prefix: it["prefix"] || "",
      suffix: it["suffix"] || "", nth: Math.max(0, nth), comment: it["comment"] || "", question: it["question"] || "",
      answer: it["answer"] || "", created: it["created_at"], updated: it["updated_at"],
    });
  }
  return out;
}
/** 新建或更新一条笔记批注，返回 id；参数不合法返回 null。 */
export function saveNoteAnnotation(relpath: unknown, infoIn: unknown): string | null {
  if (!safe(relpath)) return null;
  const info = infoIn && typeof infoIn === "object" && !Array.isArray(infoIn)
    ? (infoIn as Dict) : {};
  const quote = String(info["quote"] ?? "").trim().slice(0, 500);
  let comment = String(info["comment"] ?? "").trim().slice(0, 2000);
  const question = String(info["question"] ?? "").trim().slice(0, 1000);
  const answer = String(info["answer"] ?? "").trim().slice(0, 12000);
  // 划词问答也走同一张表：kind=qa + question/answer；comment 写一份给笔记抽屉用。
  if (answer && !comment) {
    comment = `问：${question || "（未填写问题）"}\n\n答：${answer}`;
  }
  if (!quote || !(comment || answer)) return null;
  const nthRaw = Number(info["nth"] ?? 0);
  const nth = Math.max(0, Number.isFinite(nthRaw) ? Math.trunc(nthRaw) : 0);
  const prefix = String(info["prefix"] ?? "").slice(0, 40);
  const suffix = String(info["suffix"] ?? "").slice(0, 40);
  const kind = answer || info["kind"] === "qa" ? "qa" : "note";
  return annoSave({
    id: info["id"], doc_key: annoKey(String(relpath)), kind, quote, prefix, suffix, comment, question, answer,
    anchor: { quote, nth, prefix, suffix },
  });
}
export function deleteNoteAnnotation(relpath: unknown, aid: unknown): boolean {
  if (!safe(relpath)) return false;
  annoDelete(String(aid ?? ""));
  return true;
}
// ---- 对话 → 笔记摘录（data/note_links.json 去重） ----
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function clock(): string {
  const d = new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
/** 对齐 Python urllib.parse.quote(s, safe="")。 */
function pyQuote(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}
function intOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}
/** 短摘录才用引用块；整段 / 多行 Markdown 原样保留。 */
const QUOTE_MAX_LINES = 3;
const QUOTE_MAX_CHARS = 240;
const MD_BLOCK_RE = /^(#{1,6}\s|```|~~~|[-*+]\s|\d+\.\s|\|)/m;
/** 整段内容里的标题降两级；代码围栏内不改，避免把代码里的 # 注释也当标题。 */
function demoteHeadings(text: string): string {
  let fence = false;
  return text.split("\n").map((ln) => {
    const t = ln.trimStart();
    if (t.startsWith("```") || t.startsWith("~~~")) {
      fence = !fence;
      return ln;
    }
    if (fence) return ln;
    return ln.replace(/^(#{1,4})(\s)/, "##$1$2");
  }).join("\n");
}
/** 一次捕获最多写入多少字；超出截断（前端会先提示，不做静默丢弃）。 */
const CAPTURE_MAX_CHARS = 30000;
/** 生成追加到笔记末尾的 Markdown 块（对齐 _capture_block）。 */
function captureBlock(text: string, info: Dict, stamp: string): string {
  const role = String(info["role"] ?? "");
  const roleLabel = role === "user" ? "我的提问" : role === "ai" ? "AI 回复" : "对话";
  const midx = intOrNull(info["msg_index"]);
  const sid = String(info["session_id"] ?? "");
  const lines: string[] = [];
  // 锚点让「同一条消息再次记入同一篇笔记」能定位到旧块并原地更新，而不是追加重复内容
  if (sid && midx !== null) lines.push(`<!-- gm-cap:${sid}:${midx} -->`);
  lines.push(`## 对话摘录 · ${stamp}`, "");
  const raw = text.split("\n");
  // 整段消息（按钮「整段记入笔记」）或带 Markdown 块结构的内容不逐行加 "> "：
  // 否则标题、列表、代码块都会变成引用块，整篇笔记看起来像被注释掉了。
  const whole = Boolean(info["whole"]);
  const short = !whole && raw.length <= QUOTE_MAX_LINES && text.length <= QUOTE_MAX_CHARS && !MD_BLOCK_RE.test(text);
  if (short) {
    for (const ln of raw) lines.push("> " + ln);
  } else {
    lines.push(demoteHeadings(text));
  }
  lines.push("");
  let source = `来源：${roleLabel}`;
  if (midx !== null) {
    source += ` · #${midx}`;
    if (info["with_question"]) source += "（含提问）";
  }
  const stitle = String(info["session_title"] ?? "").trim();
  if (stitle) source += ` · 《${stitle.slice(0, 60)}》`;
  if (sid && midx !== null) {
    source += ` · [回到对话 #${midx}](/__gm/chat?session=${pyQuote(sid)}&msg=${midx})`;
  }
  lines.push(source);
  const thought = String(info["note"] ?? "").trim();
  if (thought) lines.push("", "我的想法：" + thought);
  return lines.join("\n") + "\n";
}
/** 从摘录块内部向后找块尾：跳过块自己的标题，遇到下一条锚点或二级标题结束；代码围栏内不算。 */
function findCaptureEnd(text: string, from: number): number {
  let idx = from;
  let fence = false;
  let sawHeading = false;
  while (idx < text.length) {
    const nl = text.indexOf("\n", idx);
    const end = nl < 0 ? text.length : nl;
    const t = text.slice(idx, end).trimStart();
    if (t.startsWith("```") || t.startsWith("~~~")) fence = !fence;
    else if (!fence && (t.startsWith("## ") || t.startsWith("<!-- gm-cap:"))) {
      if (!sawHeading && t.startsWith("## ")) sawHeading = true;
      else return idx;
    }
    if (nl < 0) break;
    idx = end + 1;
  }
  return text.length;
}
/**
 * 把一段对话摘录显式写入笔记（对齐 capture_from_chat）。
 * target: current（当前笔记）/ inbox（今日学习收件箱）/ new（新建笔记）
 * 返回 [true, {path,title,deduped}] 或 [false, 错误信息]。
 */
export function captureFromChat(infoIn: unknown): [boolean, Dict | string] {
  const info0 = infoIn && typeof infoIn === "object" && !Array.isArray(infoIn)
    ? (infoIn as Dict) : {};
  let text = String(info0["text"] ?? "").trim();
  if (!text) return [false, "内容为空"];
  text = text.slice(0, CAPTURE_MAX_CHARS);
  const midx = intOrNull(info0["msg_index"]);
  let role = String(info0["role"] ?? "");
  if (role !== "user" && role !== "ai") role = "";
  const sid = String(info0["session_id"] ?? "").trim();
  const info: Dict = { ...info0, msg_index: midx, role, session_id: sid };
  const target = String(info["target"] ?? "inbox").trim();
  const dirRaw = String(info["dir"] ?? info["folder"] ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  let rel: string;
  if (target === "current") {
    const p = safe(String(info["path"] ?? "").trim(), true);
    if (!p || isDir(p)) return [false, "当前笔记不存在"];
    rel = relOf(p);
  } else if (target === "new") {
    let name = cleanName(info["title"]);
    if (!name) return [false, "请填写笔记标题"];
    if (!name.toLowerCase().endsWith(".md")) name += ".md";
    if (dirRaw) {
      const d = safe(dirRaw);
      if (!d) return [false, "目标目录不合法"];
      if (existsSync(d) && !isDir(d)) return [false, "目标目录被同名文件占用"];
      rel = dirRaw + "/" + name;
    } else {
      rel = name;
    }
    const p = safe(rel);
    if (!p) return [false, "路径非法"];
    if (existsSync(p)) return [false, "同名笔记已存在"];
    createNote(rel, "# " + noteTitle(rel) + "\n");
  } else {
    rel = `学习收件箱/${today()}.md`;
    const p = safe(rel);
    if (!p) return [false, "路径非法"];
    if (!existsSync(p)) createNote(rel, `# ${today()} 学习收件箱\n`);
  }
  const title = noteTitle(rel);
  const textHash = createHash("sha1").update(text, "utf8").digest("hex");
  const items = loadLinks();
  let existing: Dict | null = null;
  for (const it of items) {
    const itemMidx = it["msg_index"] === undefined ? null : it["msg_index"];
    if (it["session_id"] === sid && itemMidx === midx && it["note_path"] === rel) {
      if (it["text_hash"] === textHash) return [true, { path: rel, title, deduped: true }];
      existing = it;
      break;
    }
  }
  const block = captureBlock(text, info, clock());
  const old = readNote(rel) ?? "";
  const body = old.replace(/\n+$/, "");
  // 同一条消息再次记入同一篇笔记：有锚点就原地替换旧块（比如先记了半截，回答结束后补全）
  const mark = sid && midx !== null ? `<!-- gm-cap:${sid}:${midx} -->` : "";
  if (existing && mark) {
    const at = old.indexOf(mark);
    if (at >= 0) {
      const end = findCaptureEnd(old, at + mark.length);
      const before = old.slice(0, at).replace(/\n+$/, "");
      const after = old.slice(end).replace(/^\n+/, "");
      const next = [before, block.trimEnd(), after].filter(Boolean).join("\n\n") + "\n";
      if (!writeNote(rel, next)) return [false, "写入笔记失败"];
      existing["role"] = role;
      existing["note_title"] = title;
      existing["quote"] = text.slice(0, 300);
      existing["text_hash"] = textHash;
      existing["at"] = Date.now() / 1000;
      saveLinks(items);
      return [true, { path: rel, title, deduped: false, updated: true }];
    }
  }
  writeNote(rel, body ? body + "\n\n" + block : block);
  if (existing) {
    // 旧记录没有锚点（升级前写入）：沿用同一条记录，避免消息下方出现两个「已记入」标记
    existing["role"] = role;
    existing["note_title"] = title;
    existing["quote"] = text.slice(0, 300);
    existing["text_hash"] = textHash;
    existing["at"] = Date.now() / 1000;
  } else {
    items.push({
      session_id: sid, msg_index: midx, role, note_path: rel, note_title: title,
      quote: text.slice(0, 300), text_hash: textHash, at: Date.now() / 1000,
    });
  }
  saveLinks(items);
  return [true, { path: rel, title, deduped: false }];
}
/** 某条会话已经被记进笔记的消息（新→旧）。 */
export function listChatCaptures(sessionId: unknown): Dict[] {
  const sid = String(sessionId ?? "").trim();
  if (!sid) return [];
  return loadLinks().filter((it) => it["session_id"] === sid)
    .sort((a, b) => (Number(b["at"]) || 0) - (Number(a["at"]) || 0));
}
