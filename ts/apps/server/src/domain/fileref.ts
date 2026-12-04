/**
 * 输入框引用：对齐 app/fileref.py。
 *
 * - `fromClient`：`#` 菜单 chip（file / folder / code / terminal / git / problems /
 *   rule / doc / memory / workspace），正文在发送时现取。
 * - `expand`：旧式 `@路径` / `@路径#3` 文本引用。
 * - 每个文件、每轮请求都有字符上限，防止一次引用把上下文撑爆。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { resolvePath } from "./agent/sandbox.ts";
import { diffText } from "./git.ts";
import { loadKb } from "./kb.ts";
import { extract as docExtract, pdfPageText } from "./docparse.ts";
import { noteTitle, readNote } from "./notes.ts";

type Dict = Record<string, unknown>;

export const MAX_REF_CHARS = 12000;
export const MAX_REF_TOTAL = 30000;
export const MAX_REF_FILES = 8;
export const MAX_REF_LINES = 400;
export const MAX_TERMINAL_CHARS = 8000;

const MENTION_RE = /@([^\s@，。；、！？：（）()\[\]【】「」]+)/g;
const PAGE_RE = /^(.*?)#(?:p)?(\d{1,4})$/;

const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".tex", ".csv", ".tsv", ".json", ".jsonl",
  ".yaml", ".yml", ".log", ".ini", ".conf", ".html", ".htm", ".xml",
  ".css", ".js", ".mjs", ".ts", ".tsx", ".jsx", ".py", ".java", ".c",
  ".h", ".cpp", ".hpp", ".cs", ".go", ".rs", ".rb", ".php", ".sh",
  ".bat", ".ps1", ".sql", ".lua", ".kt", ".swift",
]);

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function readUtf8(path: string, limit = 0): string {
  const raw = readFileSync(path);
  const text = raw.toString("utf8");
  return limit > 0 ? text.slice(0, limit) : text;
}

/** 从文本里取出 [路径, 页码]；页码 0 表示整份。 */
export function parseMentions(text: unknown): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const m of String(text ?? "").matchAll(MENTION_RE)) {
    let raw = String(m[1] ?? "").trim().replace(/^["']+|["']+$/g, "");
    raw = raw.replace(/[.,;:!?]+$/, "");
    if (!raw) continue;
    let page = 0;
    const pm = PAGE_RE.exec(raw);
    if (pm) {
      raw = pm[1];
      page = Number.parseInt(pm[2], 10) || 0;
    }
    out.push([raw, page]);
  }
  return out;
}

async function readOne(path: string, page: number, sandbox: unknown): Promise<Dict | null> {
  // 没有沙箱根目录时只能引用绝对路径；相对路径保持原文不动
  if (!sandbox && !(isAbsolute(path) || (path.length > 1 && path[1] === ":"))) {
    return null;
  }
  let p: string;
  try {
    p = resolvePath(sandbox, path, false, true);
  } catch (e) {
    if (path.includes("/") || path.includes("\\") || extname(path)) {
      return { path, page, text: "", warn: (e as Error).message };
    }
    return null;
  }
  let isFile = false;
  try {
    isFile = statSync(p).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    if (path.includes("/") || path.includes("\\") || extname(path)) {
      return { path, page, text: "", warn: "文件不存在" };
    }
    return null;
  }

  const ext = extname(p).toLowerCase();
  let raw: Buffer;
  try {
    raw = readFileSync(p);
  } catch (e) {
    return { path, page, text: "", warn: "读取失败：" + (e as Error).message };
  }
  const res = await docExtract(basename(p), raw);
  let text = res.text;
  let warn = res.warn;
  if (page && ext === ".pdf") {
    const ptext = await pdfPageText(raw, page);
    if (ptext) {
      text = ptext;
      warn = "";
    }
  }
  if (!text) {
    return { path, page, text: "", warn: warn || "没有可提取的文本（可能是扫描件）" };
  }
  let body = text.trim();
  const truncated = body.length > MAX_REF_CHARS;
  if (truncated) body = body.slice(0, MAX_REF_CHARS) + "\n…（已截断）";
  return {
    path, page, text: body, warn: warn || "",
    chars: body.length, truncated, ext,
  };
}

/** 按 `@路径` 抽取正文；返回可直接挂到消息上的 refs 列表。 */
export async function expand(text: unknown, sandbox: unknown): Promise<Dict[]> {
  const refs: Dict[] = [];
  if (!text) return refs;
  const seen = new Set<string>();
  let total = 0;
  for (const [path, page] of parseMentions(text)) {
    if (refs.length >= MAX_REF_FILES) break;
    const key = `${path}\u0001${page}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (total >= MAX_REF_TOTAL) break;
    const one = await readOne(path, page, sandbox);
    if (!one) continue;
    const body = String(one["text"] ?? "");
    if (body && total + body.length > MAX_REF_TOTAL) {
      const keep = Math.max(0, MAX_REF_TOTAL - total);
      one["text"] = body.slice(0, keep) + "\n…（本轮引用总量已达上限，后续内容未注入）";
      one["truncated"] = true;
    }
    total += String(one["text"] ?? "").length;
    refs.push(one);
  }
  return refs;
}

/** 把一个目录下的文本文件作为引用（最多 limit 个 / maxChars 字）。 */
export function folderRefs(
  sandbox: unknown,
  rel: unknown,
  limit = 12,
  maxChars = 20000,
): Dict[] {
  if (!sandbox) return [];
  let root: string;
  try {
    root = resolvePath(sandbox, rel, false, true);
  } catch {
    return [];
  }
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return [];
  const skip = new Set([".git", ".venv", "node_modules", "__pycache__", "data", "dist", "build"]);
  const out: Dict[] = [];
  let total = 0;
  const walk = (dir: string): boolean => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return false;
    }
    for (const name of names) {
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (skip.has(name)) continue;
        if (walk(full)) return true;
        continue;
      }
      if (!TEXT_EXT.has(extname(name).toLowerCase())) continue;
      let txt = "";
      try {
        txt = readUtf8(full, 6000);
      } catch {
        continue;
      }
      if (!txt.trim()) continue;
      const relpath = relative(root, full).replace(/\\/g, "/");
      const body = txt.trim();
      total += body.length;
      const prefix = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      out.push({ path: prefix ? `${prefix}/${relpath}` : relpath, type: "file", text: body });
      if (out.length >= limit || total >= maxChars) return true;
    }
    return false;
  };
  walk(root);
  return out;
}

/** `#code` 行区间：读文件后取 [start, end]（1 起，含两端）。 */
export function codeRef(
  sandbox: unknown,
  path: unknown,
  startIn: unknown = 0,
  endIn: unknown = 0,
  fallbackText = "",
): Dict | null {
  let s = 0;
  let e = 0;
  const si = Number(startIn ?? 0);
  const ei = Number(endIn ?? 0);
  s = Number.isFinite(si) && si ? Math.max(1, Math.trunc(si)) : 0;
  e = Number.isFinite(ei) ? Math.max(0, Math.trunc(ei)) : 0;
  const p = String(path ?? "").trim();
  let text = "";
  if (p && sandbox) {
    try {
      const full = resolvePath(sandbox, p, false, true);
      if (statSync(full).isFile()) text = readUtf8(full);
    } catch {
      text = "";
    }
  }
  const fromFile = Boolean(text);
  if (!text) {
    text = String(fallbackText ?? "");
    if (!text.trim()) return null;
  }
  if (s && fromFile) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    e = e || s;
    e = Math.min(Math.max(e, s), s + MAX_REF_LINES - 1, lines.length);
    if (s > lines.length) return null;
    text = lines.slice(s - 1, e).join("\n");
  }
  text = text.trim();
  if (!text) return null;
  if (text.length > MAX_REF_CHARS) text = text.slice(0, MAX_REF_CHARS) + "\n…（已截断）";
  const ref: Dict = { path: p || "选中代码", text };
  if (s) {
    ref["start"] = s;
    ref["end"] = e;
  }
  return ref;
}

export function problemsRef(items: unknown): Dict {
  const rows: string[] = [];
  const list = Array.isArray(items) ? items.slice(0, 40) : [];
  for (const it of list) {
    if (!isDict(it)) continue;
    rows.push(`${String(it["path"] ?? "?")}:${String(it["line"] ?? 0)} `
      + `[${String(it["severity"] ?? "warning")}] ${String(it["message"] ?? "")}`);
  }
  const text = rows.length ? rows.join("\n") : "（当前没有诊断问题）";
  return { path: "IDE 问题", virtual: true, text: text.slice(0, 12000) };
}

/** 知识库条目引用：按 id 精确取一条，取不到再按标题模糊匹配。 */
export function docRef(kbId: unknown, nodeId: unknown): Dict | null {
  const kid = String(kbId ?? "").trim();
  const nid = String(nodeId ?? "").trim();
  const kb = kid ? loadKb(kid) : null;
  if (!kb) return null;
  const nodes = (Array.isArray(kb.nodes) ? kb.nodes : []) as Dict[];
  let node = nodes.find((n) => String(n["id"] ?? "") === nid) ?? null;
  if (!node && nid) {
    node = nodes.find((n) => String(n["title"] ?? "").trim() === nid) ?? null;
  }
  if (!node) return null;
  const title = String(node["title"] ?? nid ?? "知识库条目");
  let body = String(node["content"] ?? "").trim();
  if (!body) return null;
  if (body.length > MAX_REF_CHARS) body = body.slice(0, MAX_REF_CHARS) + "\n…（已截断）";
  return { path: "知识库：" + title, virtual: true, text: body };
}

/** 会话记忆节点引用：按 id / 标题取一条。 */
export function memoryRef(nodes: unknown, key: unknown): Dict | null {
  const k = String(key ?? "").trim();
  if (!k) return null;
  const list = Array.isArray(nodes) ? nodes : [];
  for (const raw of list) {
    if (!isDict(raw)) continue;
    if (String(raw["id"] ?? "") !== k && String(raw["title"] ?? "").trim() !== k) continue;
    const title = String(raw["title"] ?? k);
    let body = String(raw["content"] ?? "").trim();
    if (!body) return null;
    if (body.length > MAX_REF_CHARS) body = body.slice(0, MAX_REF_CHARS) + "\n…（已截断）";
    return { path: "记忆：" + title, virtual: true, text: body };
  }
  return null;
}

function virtualRef(title: string, text: unknown, limit = MAX_REF_CHARS): Dict | null {
  let body = String(text ?? "").trim();
  if (!body) return null;
  if (body.length > limit) body = body.slice(0, limit) + "\n…（已截断）";
  return { path: title, virtual: true, text: body };
}

/** 笔记库整篇引用：正文在发送时现取，路径越界 / 不存在时返回 null。 */
export function noteRef(rel: unknown): Dict | null {
  const path = String(rel ?? "").trim();
  if (!path) return null;
  const text = readNote(path);
  if (text === null) return null;
  return virtualRef(`笔记《${noteTitle(path)}》`, text, 20000);
}

/** 项目规则：沙箱根目录的 AGENTS.md / CLAUDE.md。 */
export function projectRules(sandbox: unknown): string {
  const root = String(sandbox ?? "").trim();
  if (!root) return "";
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return "";
  const parts: string[] = [];
  for (const fn of ["AGENTS.md", "CLAUDE.md"]) {
    const p = join(root, fn);
    let txt = "";
    try {
      if (!statSync(p).isFile()) continue;
      txt = readUtf8(p);
    } catch {
      continue;
    }
    if (!txt.trim()) continue;
    parts.push(`## 项目规则（${fn}，必须遵守）\n${txt}`);
  }
  return parts.join("\n\n");
}

/**
 * 把前端 `#` 菜单产生的 chip 描述展开成可注入的 refs。
 * 返回 [refs, forceWorkspace]；不认识的类型直接跳过。
 */
export async function fromClient(
  refs: unknown,
  sandbox: unknown,
  problems: unknown = null,
  memoryNodes: unknown = null,
): Promise<[Dict[], boolean]> {
  const list = Array.isArray(refs) ? refs : [];
  const out: Dict[] = [];
  let forceWs = false;
  let total = 0;
  for (const raw of list) {
    if (!isDict(raw)) continue;
    if (out.length >= MAX_REF_FILES + 4) break;
    if (total >= MAX_REF_TOTAL) break;
    const kind = String(raw["type"] ?? "").trim().toLowerCase();
    let one: Dict | null = null;
    if (kind === "workspace") {
      forceWs = true;
      continue;
    }
    if (kind === "file") {
      const path = String(raw["path"] ?? "").trim();
      if (path) one = await readOne(path, Number(raw["page"] ?? 0) || 0, sandbox);
    } else if (kind === "folder") {
      const path = String(raw["path"] ?? "").trim();
      if (path) {
        out.push(...folderRefs(sandbox, path));
        total = out.reduce((n, x) => n + String(x["text"] ?? "").length, 0);
        continue;
      }
    } else if (kind === "code") {
      one = codeRef(sandbox, String(raw["path"] ?? "").trim(),
        raw["start"], raw["end"], String(raw["text"] ?? ""));
    } else if (kind === "terminal") {
      one = virtualRef("终端输出", raw["text"], MAX_TERMINAL_CHARS);
    } else if (kind === "git") {
      try {
        const d = diffText(String(sandbox ?? ""), "work");
        one = virtualRef("未提交改动（Git）", d["text"]);
      } catch (e) {
        one = { path: "未提交改动（Git）", virtual: true, text: "", warn: (e as Error).message.slice(0, 120) };
      }
    } else if (kind === "problems") {
      one = problemsRef(problems);
    } else if (kind === "rule") {
      one = virtualRef("项目规则（AGENTS.md / CLAUDE.md）", projectRules(sandbox), 20000);
    } else if (kind === "doc") {
      one = docRef(raw["kb"], raw["node"] ?? raw["title"]);
    } else if (kind === "memory") {
      one = memoryRef(memoryNodes, raw["id"] ?? raw["title"]);
    } else if (kind === "note") {
      one = noteRef(raw["path"] ?? raw["title"]);
    }
    if (!one) continue;
    one["type"] = kind;
    const body = String(one["text"] ?? "");
    if (body && total + body.length > MAX_REF_TOTAL) {
      const keep = Math.max(0, MAX_REF_TOTAL - total);
      one["text"] = body.slice(0, keep) + "\n…（本轮引用总量已达上限，后续内容未注入）";
      one["truncated"] = true;
    }
    total += String(one["text"] ?? "").length;
    out.push(one);
  }
  return [out, forceWs];
}
