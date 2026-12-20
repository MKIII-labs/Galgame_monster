/**
 * 仓库结构图（repo map）：按文件提取顶层函数 / 类与行号（对齐 app/repomap.py）。
 *
 * - JS / TS 用 TypeScript Compiler API（jsast.ts）解析 AST：函数 / 箭头函数 /
 *   class / interface / enum、多行签名与准确行号；依赖缺失时回退正则。
 * - Python 没有 ast 可用，仍用「正则 + 缩进」近似并标注 confidence: "low"。
 * - 其它文件只列文件名与行数。
 *
 * 用途：让模型先用一两千 token 看懂项目骨架，少读好几个文件。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { sandboxRoot } from "./codeindex.ts";
import { resolvePath } from "./agent/sandbox.ts";
import { parseJsAst } from "./jsast.ts";
export const MAX_FILES = 60;
const MAX_SYMBOLS_PER_FILE = 25;
export const MAX_CHARS = 6000;
const PY_EXT = new Set([".py", ".pyw"]);
const JS_EXT = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue"]);
const IGNORE_DIRS = new Set([".git", ".venv", "venv", "node_modules", "__pycache__",
  ".browser_profile", ".idea", ".vscode", "vendor",
  // 发布包自带的 Bun / CPython 运行时，不是用户代码（否则会遍历数千个标准库文件）
  "runtime", ]);
const JS_PATTERNS = [/^[ \t]*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm,
  /^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm,
  /^[ \t]*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/gm, ];
interface RepoSymbol {
  line: number;
  kind: string;
  name: string;
  /** low = 正则近似；high = AST 解析。 */
  confidence?: "low" | "high";
}
interface RawSymbol {
  line: number;
  kind: string;
  name: string;
}
type FileEntry = [string, string, number];
const PY_DEF_RE = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;
const PY_CLASS_RE = /^class\s+([A-Za-z_]\w*)/;
/** 从 def 行的 "(...)" 起收集参数文本（可能跨行）。 */
function collectParams(lines: string[], start: number, openOffset: number): string {
  let buf = "";
  let depth = 1;
  let lineIdx = start;
  let pos = openOffset;
  while (lineIdx < lines.length) {
    const line = lines[lineIdx];
    while (pos < line.length) {
      const ch = line[pos];
      if (ch === "(" || ch === "[" || ch === "{") {
        depth += 1;
        buf += ch;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth -= 1;
        if (depth === 0) return buf;
        buf += ch;
      } else {
        buf += ch;
      }
      pos += 1;
    }
    buf += " ";
    lineIdx += 1;
    pos = 0;
  }
  return buf;
}
/** 近似 ast 的 _py_args：去掉 self / cls，保留 *args / **kw / 仅关键字参数。 */
function pyParams(sig: string): string {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  let quote = "";
  for (const ch of sig) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  const names: string[] = [];
  for (const raw of parts) {
    let p = raw.trim();
    if (!p || p === "/") continue;
    let prefix = "";
    if (p.startsWith("**")) {
      prefix = "**";
      p = p.slice(2).trim();
    } else if (p.startsWith("*")) {
      p = p.slice(1).trim();
      if (!p) {
        names.push("*");
        continue;
      }
      prefix = "*";
    }
    const eq = p.indexOf("=");
    if (eq >= 0) p = p.slice(0, eq).trim();
    const colon = p.indexOf(":");
    if (colon >= 0) p = p.slice(0, colon).trim();
    if (!/^[A-Za-z_]\w*$/.test(p)) continue;
    if (!prefix && (p === "self" || p === "cls")) continue;
    names.push(prefix + p);
  }
  return "(" + names.join(", ") + ")";
}
/** Python 顶层 def / class（含类体第一层方法）——正则 + 缩进，未迁移 ast。 */
function pySymbols(text: string): RawSymbol[] {
  const lines = text.split(/\r?\n/);
  const out: RawSymbol[] = [];
  let inClass = false;
  let memberIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const body = line.trimStart();
    if (!body || body.startsWith("#")) continue;
    const indent = line.length - body.length;
    if (indent === 0) {
      inClass = false;
      memberIndent = -1;
      const dm = PY_DEF_RE.exec(body);
      if (dm) {
        const sig = collectParams(lines, i, indent + dm[0].length);
        out.push({ line: i + 1, kind: "def", name: dm[1] + pyParams(sig) });
        continue;
      }
      const cm = PY_CLASS_RE.exec(body);
      if (cm) {
        out.push({ line: i + 1, kind: "class", name: cm[1] });
        inClass = true;
      }
      continue;
    }
    if (!inClass) continue;
    if (memberIndent < 0) memberIndent = indent;
    if (indent !== memberIndent) continue;
    const dm = PY_DEF_RE.exec(body);
    if (dm) {
      const sig = collectParams(lines, i, indent + dm[0].length);
      out.push({ line: i + 1, kind: "  def", name: dm[1] + pyParams(sig) });
    }
  }
  return out;
}
function jsSymbols(text: string, path = ""): RawSymbol[] {
  // .vue（SFC）整文件交给 TS 解析会把模板当语法错误，继续用正则
  const ast = path.toLowerCase().endsWith(".vue")
    ? null
    : parseJsAst(text, path || "sample.js", new Set(), false);
  if (ast) {
    const out: RawSymbol[] = [];
    const seen = new Set<string>();
    for (const d of ast.defs) {
      const key = `${d.line}|${d.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ line: d.line, kind: d.kind === "class" ? "class" : "function", name: d.name });
    }
    return out;
  }
  const out: RawSymbol[] = [];
  const seen = new Set<string>();
  JS_PATTERNS.forEach((rx, idx) => {
    for (const m of text.matchAll(rx)) {
      const name = m[1];
      const line = text.slice(0, m.index).split("\n").length;
      const key = `${line}|${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ line, kind: idx < 2 ? "function" : "class", name });
    }
  });
  return out;
}
function readHead(path: string): string | null {
  try {
    return readFileSync(path).subarray(0, 256 * 1024).toString("utf8");
  } catch {
    return null;
  }
}
/**
 * 单文件的符号列表（含行号与类型）。
 * Python 文件因「未迁移 ast，精度下降」而标注 confidence: "low"。
 */
export function symbolsOf(path: string): RepoSymbol[] {
  const ext = extname(path).toLowerCase();
  const isPy = PY_EXT.has(ext);
  if (!isPy && !JS_EXT.has(ext)) return [];
  const text = readHead(path);
  if (text === null) return [];
  const syms = isPy ? pySymbols(text) : jsSymbols(text, path);
  syms.sort((a, b) => a.line - b.line);
  if (isPy) return syms.map((s) => ({ ...s, confidence: "low" as const }));
  return syms;
}
/**
 * 单文件的符号大纲：行号 + 类型 + 名字。非代码 / 解析失败返回空串。
 *
 * 给 read_file 的「大文件默认大纲」用：模型先看结构，再指定行区间精读，
 * 避免一上来就把整文件塞进上下文（并从此每轮重发）。
 */
export function outline(path: string, maxItems = 80): string {
  let syms: RepoSymbol[];
  try {
    syms = symbolsOf(path);
  } catch {
    return "";
  }
  if (!syms.length) return "";
  const rows = syms.slice(0, maxItems)
    .map((s) => `${String(s.line).padStart(5)}  ${s.kind.trim().padEnd(6)} ${s.name}`);
  if (syms.length > maxItems) {
    rows.push(`…（还有 ${syms.length - maxItems} 个符号，可加 start / limit 分段读）`);
  }
  return rows.join("\n");
}
const COLLECT_MAX_FILES = 2000;
const COLLECT_MAX_DIRS = 4000;
const COLLECT_BUDGET_MS = 1200;
/** 收集代码文件（相对路径）。sub 为空时遍历全仓。
    超大沙箱（模型目录 / 海量缓存等）必须有界：按层 BFS 优先浅层文件，
    到文件数 / 目录数 / 时间上限即停，避免同步遍历把服务端事件循环堵住。 */
function collect(root: string, sub = ""): { files: FileEntry[]; truncated: boolean } {
  const files: FileEntry[] = [];
  const base = sub ? join(root, sub) : root;
  const queue: string[] = [base];
  const deadline = Date.now() + COLLECT_BUDGET_MS;
  let visitedDirs = 0;
  let scannedEntries = 0;
  let truncated = false;
  while (queue.length && !truncated) {
    if (visitedDirs >= COLLECT_MAX_DIRS || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const dir = queue.shift() as string;
    visitedDirs += 1;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      scannedEntries += 1;
      if (scannedEntries % 512 === 0 && Date.now() > deadline) {
        truncated = true;
        break;
      }
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        queue.push(join(dir, ent.name));
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = extname(ent.name).toLowerCase();
      if (!PY_EXT.has(ext) && !JS_EXT.has(ext)) continue;
      const full = join(dir, ent.name);
      let size = 0;
      try {
        size = statSync(full).size;
      } catch {
        continue;
      }
      if (size <= 0 || size > 256 * 1024) continue;
      const rel = relative(root, full).split(sep).join("/");
      files.push([rel, full, size]);
      if (files.length >= COLLECT_MAX_FILES) {
        truncated = true;
        break;
      }
    }
  }
  // 入口 / 根目录文件优先，然后是浅层文件
  files.sort((a, b) => a[0].split("/").length - b[0].split("/").length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { files, truncated };
}
function dirOverview(files: FileEntry[], limit = 10): string {
  const counts = new Map<string, number>();
  for (const [rel] of files) {
    const top = rel.includes("/") ? rel.split("/")[0] : "(根目录)";
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  const items = [...counts.entries()].sort((a, b) => b[1] - a[1])
    .slice(0, limit).filter(([k]) => k !== "(根目录)");
  return items.map(([k, v]) => `${k}/ (${v})`).join(" · ");
}
function countLines(path: string): number {
  try {
    const text = readFileSync(path, "utf8");
    if (!text) return 0;
    const breaks = text.match(/\n/g);
    return (breaks ? breaks.length : 0) + (text.endsWith("\n") ? 0 : 1);
  } catch {
    return 0;
  }
}
/** 生成仓库结构文本。path 可限定到某个目录 / 文件。 */
export function build(sandbox: unknown, path = "", maxFiles = MAX_FILES): string {
  let root: string;
  try {
    root = sandboxRoot(sandbox);
  } catch (e) {
    return `沙箱不可用：${(e as Error).message}`;
  }
  let sub = "";
  let singleFile = false;
  let files: FileEntry[] = [];
  let truncated = false;
  const target0 = String(path ?? "");
  if (target0) {
    let target: string;
    try {
      target = resolvePath(root, target0);
    } catch (e) {
      return `路径不可用：${(e as Error).message}`;
    }
    let isDir = false;
    let isFile = false;
    try {
      const st = statSync(target);
      isDir = st.isDirectory();
      isFile = st.isFile();
    } catch {
      isDir = false;
      isFile = false;
    }
    if (isDir) {
      sub = relative(root, target).split(sep).join("/");
      if (sub === ".") sub = "";
      const got = collect(root, sub);
      files = got.files;
      truncated = got.truncated;
    } else if (isFile) {
      singleFile = true;
      const rel = relative(root, target).split(sep).join("/");
      try {
        files = [[rel, target, statSync(target).size]];
      } catch {
        files = [];
      }
    } else {
      return "路径不存在：" + target0;
    }
  } else {
    const got = collect(root);
    files = got.files;
    truncated = got.truncated;
  }
  if (!files.length) {
    return "没有可分析的 Python / JS 文件" + (sub ? `（目录：${sub}）` : "");
  }
  const lines: string[] = [];
  if (!singleFile) {
    let head = truncated
      ? `仓库结构（目录过大，仅扫描了前 ${files.length} 个代码文件）`
      : `仓库结构（${files.length} 个代码文件）`;
    const ov = dirOverview(files);
    if (ov) head += "\n目录：" + ov;
    lines.push(head);
  }
  const maxShown = Math.max(1, Math.min(Number(maxFiles) || MAX_FILES, 200));
  let used = 0;
  let shown = 0;
  for (const [rel, full] of files) {
    if (shown >= maxShown) {
      lines.push(`…（还有 ${files.length - shown} 个文件未列出，可用 path 指定目录）`);
      break;
    }
    const syms = symbolsOf(full);
    const nlines = countLines(full);
    let block = `${rel}  (${nlines} 行)`;
    if (syms.length) {
      const body = syms.slice(0, MAX_SYMBOLS_PER_FILE)
        .map((s) => `  ${String(s.line).padStart(5)}  ${s.kind} ${s.name}`);
      if (syms.length > MAX_SYMBOLS_PER_FILE) {
        body.push(`        …（共 ${syms.length} 个符号）`);
      }
      block += "\n" + body.join("\n");
    }
    if (used + block.length > MAX_CHARS) {
      lines.push(`…（输出达到 ${MAX_CHARS} 字符上限，可用 path 缩小范围）`);
      break;
    }
    used += block.length;
    shown += 1;
    lines.push(block);
  }
  return lines.join("\n\n");
}
