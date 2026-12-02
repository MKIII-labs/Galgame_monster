/**
 * 笔记库：对齐 app/notes.py 的读取（tree / graph / backlinks / search）与
 * 写入（增删改 / 文件夹 / 改名 / 移动 / 双链改写 / 对话来源索引）。
 * 存储是 data/notes/ 下的普通 Markdown。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DATA_DIR, NOTES_DIR, readJson, writeJson } from "@gm/shared";
import type { NoteNode } from "@gm/shared";
import {
  deleteAnnotation as annoDelete,
  dropNoteKeys,
  listAnnotations as annoList,
  remapNoteKeys,
  saveAnnotation as annoSave,
} from "./anno.ts";

const WIKILINK_RE = /\[\[([^\[\]\n]+?)\]\]/g;
const INVALID_RE = /[\\/:*?"<>|\x00-\x1f]/;
const INVALID_RE_G = /[\\/:*?"<>|\x00-\x1f]/g;
const LINK_FILE = resolve(DATA_DIR, "note_links.json");
const LINK_MAX = 5000;

interface NoteMeta {
  mtimeMs: number;
  size: number;
  text: string;
  title: string;
  stem: string;
  links: string[];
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

/** {相对路径: 全文}（对齐 app/notes.py 的 _all_notes / os.walk 顺序）。 */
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

export function linkTargets(text: unknown): string[] {
  const out: string[] = [];
  for (const m of String(text ?? "").matchAll(WIKILINK_RE)) {
    const raw = (m[1].split("|")[0].split("#")[0] ?? "").trim();
    if (raw) out.push(raw);
  }
  return out;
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
          type: "file",
          name: name.slice(0, -3),
          path: relOf(p),
          size: st.size,
          mtime: st.mtimeMs / 1000,
        });
      }
    }
    return out;
  };
  return walk(NOTES_DIR);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 对齐 Python 文本模式的 universal newlines：\r\n / \r → \n */
function readText(p: string): string {
  return readFileSync(p, "utf8").replace(/\r\n?/g, "\n");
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
        mtimeMs: st.mtimeMs,
        size: st.size,
        text,
        title: noteTitle(rel),
        stem,
        links: linkTargets(text),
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

export interface NoteGraph {
  nodes: Array<{ id: string; label: string; folder: string; missing: boolean }>;
  edges: Array<{ id: string; from: string; to: string }>;
}

export function graph(): NoteGraph {
  const notes = notesMeta();
  const byName = nameIndex(notes);
  const nodes: NoteGraph["nodes"] = [];
  const edges: NoteGraph["edges"] = [];
  const seen = new Set<string>();
  const ghosts = new Map<string, NoteGraph["nodes"][number]>();

  for (const [rel, meta] of notes) {
    nodes.push({
      id: rel,
      label: meta.title,
      folder: dirname(rel).replace(/\\/g, "/") === "." ? "/" : dirname(rel).replace(/\\/g, "/"),
      missing: false,
    });
  }

  const sorted = [...notes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [rel, meta] of sorted) {
    for (const t of meta.links) {
      const tgt = byName.get(t.toLowerCase()) ?? byName.get((t.split("/").pop() ?? t).toLowerCase());
      if (tgt) {
        if (tgt === rel) continue;
        const key = `${rel}\u0000${tgt}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ id: `e${edges.length}`, from: rel, to: tgt });
      } else {
        const gid = "missing:" + t;
        if (!ghosts.has(gid)) {
          const node = { id: gid, label: t, folder: "", missing: true };
          ghosts.set(gid, node);
          nodes.push(node);
        }
        const key = `${rel}\u0000${gid}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ id: `e${edges.length}`, from: rel, to: gid });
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

export function backlinks(
  relpath: unknown,
): Array<{ path: string; name: string; snippet: string }> {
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

export interface NoteHit {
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
// 写入：增删改 / 文件夹 / 改名 / 移动（对齐 app/notes.py）
// ============================================================

type Dict = Record<string, unknown>;

export function ensureNotesDir(): void {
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

export function writeNote(relpath: unknown, content: unknown): boolean {
  ensureNotesDir();
  const p = safe(relpath);
  if (!p || isDir(p)) return false;
  try {
    const d = dirname(p);
    if (d) mkdirSync(d, { recursive: true });
    atomicWrite(p, typeof content === "string" ? content : "");
  } catch (err) {
    console.log(`[笔记] 写入失败 ${String(relpath)}：${(err as Error).message}`);
    return false;
  }
  invalidateIndex(relOf(p));
  return true;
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

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
      newF,
    ]);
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
export function moveNote(relpath: unknown, targetDir: unknown): [boolean, string] {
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
  const kept = items.filter(
    (it) => !(it["note_path"] === rel
      || (isDir && String(it["note_path"] ?? "").startsWith(rel + "/"))),
  );
  if (kept.length !== items.length) saveLinks(kept);
}

// ============================================================
// 笔记批注：统一存在 annotations 表（doc_key = notes:<相对路径>）
// ============================================================

export function isValidNotePath(relpath: unknown): boolean {
  return safe(relpath) !== null;
}

function annoKey(rel: string): string {
  return "notes:" + rel.replace(/\\/g, "/");
}

/** 笔记批注列表（对齐 app/notes.py 的 list_annotations）。 */
export function listNoteAnnotations(relpath: unknown): Dict[] {
  if (!safe(relpath)) return [];
  const out: Dict[] = [];
  for (const it of annoList(annoKey(String(relpath)))) {
    const anchor = (it["anchor"] && typeof it["anchor"] === "object"
      ? it["anchor"] : {}) as Dict;
    const nth = Math.trunc(Number(anchor["nth"] ?? it["nth"] ?? 0)) || 0;
    out.push({
      id: it["id"],
      kind: it["kind"] || "note",
      quote: it["quote"] || "",
      prefix: it["prefix"] || "",
      suffix: it["suffix"] || "",
      nth: Math.max(0, nth),
      comment: it["comment"] || "",
      question: it["question"] || "",
      answer: it["answer"] || "",
      created: it["created_at"],
      updated: it["updated_at"],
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
    id: info["id"],
    doc_key: annoKey(String(relpath)),
    kind,
    quote, prefix, suffix,
    comment,
    question, answer,
    anchor: { quote, nth, prefix, suffix },
  });
}

export function deleteNoteAnnotation(relpath: unknown, aid: unknown): boolean {
  if (!safe(relpath)) return false;
  annoDelete(String(aid ?? ""));
  return true;
}

// ---- 对话 → 笔记摘录（data/note_links.json 去重） ----

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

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
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) =>
    "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function intOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}

/** 生成追加到笔记末尾的 Markdown 块（对齐 _capture_block）。 */
function captureBlock(text: string, info: Dict, stamp: string): string {
  const role = String(info["role"] ?? "");
  const roleLabel = role === "user" ? "我的提问" : role === "ai" ? "AI 回复" : "对话";
  const midx = intOrNull(info["msg_index"]);
  const sid = String(info["session_id"] ?? "");
  const lines: string[] = [`## 对话摘录 · ${stamp}`, ""];
  for (const ln of text.split("\n")) lines.push("> " + ln);
  lines.push("");
  let source = `来源：${roleLabel}`;
  if (midx !== null) source += ` · #${midx}`;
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
  text = text.slice(0, 12000);
  const midx = intOrNull(info0["msg_index"]);
  let role = String(info0["role"] ?? "");
  if (role !== "user" && role !== "ai") role = "";
  const sid = String(info0["session_id"] ?? "").trim();
  const info: Dict = { ...info0, msg_index: midx, role, session_id: sid };

  const target = String(info["target"] ?? "inbox").trim();
  let rel: string;
  if (target === "current") {
    const p = safe(String(info["path"] ?? "").trim(), true);
    if (!p || isDir(p)) return [false, "当前笔记不存在"];
    rel = relOf(p);
  } else if (target === "new") {
    let name = cleanName(info["title"]);
    if (!name) return [false, "请填写笔记标题"];
    if (!name.toLowerCase().endsWith(".md")) name += ".md";
    rel = name;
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
  for (const it of items) {
    const itemMidx = it["msg_index"] === undefined ? null : it["msg_index"];
    if (it["session_id"] === sid && itemMidx === midx
      && it["note_path"] === rel && it["text_hash"] === textHash) {
      return [true, { path: rel, title, deduped: true }];
    }
  }

  const block = captureBlock(text, info, clock());
  const old = readNote(rel) ?? "";
  const body = old.replace(/\n+$/, "");
  writeNote(rel, body ? body + "\n\n" + block : block);

  items.push({
    session_id: sid, msg_index: midx, role,
    note_path: rel, note_title: title,
    quote: text.slice(0, 300), text_hash: textHash,
    at: Date.now() / 1000,
  });
  saveLinks(items);
  return [true, { path: rel, title, deduped: false }];
}

/** 某条会话已经被记进笔记的消息（新→旧）。 */
export function listChatCaptures(sessionId: unknown): Dict[] {
  const sid = String(sessionId ?? "").trim();
  if (!sid) return [];
  return loadLinks()
    .filter((it) => it["session_id"] === sid)
    .sort((a, b) => (Number(b["at"]) || 0) - (Number(a["at"]) || 0));
}
