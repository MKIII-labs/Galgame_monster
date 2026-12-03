/**
 * 代码符号图：定义 / 引用 / 调用 / 测试映射（对齐 app/codesym.py）。
 *
 * JS / TS 用 TypeScript Compiler API 解析 AST（jsast.ts），多行签名、装饰器、
 * 嵌套作用域、import 都能拿到准确行号；依赖缺失时退回「正则 + 缩进」近似。
 * Python 优先用本机 Python 的 ast 批量解析（confidence: "high"），
 * 没有可用解释器时退回正则近似（confidence: "low"）。
 *
 * 设计取舍（与原实现一致）：
 * - 不引入 tree-sitter：零依赖优先，误差用置信度标注，不假装精确；
 * - 按文件增量：磁盘缓存每个文件的解析结果，签名（大小 + mtime）没变就复用；
 * - 失败隔离：解析失败（语法错误 / 编码问题）只跳过该文件，绝不抛错；
 * - 只读：不写源码目录，缓存落在 data/codeindex/。
 */
import { createHash } from "node:crypto";
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { DATA_DIR, readJson, writeJson } from "@gm/shared";
import { parseJsAst } from "./jsast.ts";

type Dict = Record<string, unknown>;

export const INDEX_DIR = join(DATA_DIR, "codeindex");
export const INDEX_VERSION = 5;
export const MAX_FILES = 1500;
export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_REFS_PER_FILE = 600;
export const MAX_JS_TEXT = 256 * 1024;

const PY_EXT = new Set([".py", ".pyw"]);
const JS_EXT = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue"]);

const BLOCKED_SEGMENTS = new Set([
  ".git", ".venv", "venv", "node_modules", "__pycache__",
  ".browser_profile", ".idea", ".vscode", "dist", "build",
  // 发布包自带的 Bun / CPython 运行时（数千个 .py），既不是用户代码，
  // 还会把 MAX_FILES 额度吃光、让首次 ast 解析白等几秒。
  "runtime",
]);

// JS 里这些词出现频率极高，当引用会淹没真实结果
const JS_NOISE = new Set([
  "if", "for", "while", "switch", "catch", "return", "function", "class", "const",
  "let", "var", "new", "typeof", "instanceof", "await", "async", "yield", "throw",
  "case", "else", "do", "try", "finally", "delete", "void", "in", "of", "this",
  "true", "false", "null", "undefined", "super", "import", "export", "default",
  "from", "as", "extends", "static", "get", "set", "constructor", "require",
]);

// Python 侧同样噪：关键字 / 字面量 / 常见内置名（近似 ast.Name 的加载引用）
const PY_NOISE = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "class", "continue", "def", "del", "elif", "else", "except", "finally", "for",
  "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or",
  "pass", "raise", "return", "try", "while", "with", "yield", "self", "cls",
  "print", "len", "str", "int", "float", "bool", "list", "dict", "set", "tuple",
  "range", "enumerate", "zip", "isinstance", "getattr", "setattr", "hasattr",
  "super", "object", "Exception", "ValueError", "TypeError", "KeyError",
  "OSError", "RuntimeError", "open",
]);

const JS_DEFS = [
  /^[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm,
  /^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm,
  /^[ \t]*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
];
const JS_REF = /\b([A-Za-z_$][\w$]*)\b/g;
const JS_CALL = /\b([A-Za-z_$][\w$]*)\s*\(/g;

const PY_DEF_RE = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;
const PY_CLASS_RE = /^class\s+([A-Za-z_]\w*)/;
const PY_REF = /[A-Za-z_]\w*/g;
const PY_CALL = /([A-Za-z_]\w*)\s*\(/g;

export type Confidence = "low" | "high";

export interface SymbolDef {
  name: string;
  qual: string;
  kind: "def" | "class";
  line: number;
  end: number;
  sig: string;
  doc: string;
  /** high = Python ast / TS AST；low = 正则 + 缩进近似。 */
  confidence: Confidence;
}

export interface SymbolRef {
  name: string;
  qual: string;
  line: number;
  confidence: Confidence;
}

export interface ImportItem {
  local: string;
  target: string;
}

export interface FileData {
  lang: "py" | "js";
  defs: SymbolDef[];
  refs: SymbolRef[];
  calls: SymbolRef[];
  imports: ImportItem[];
  confidence: Confidence;
}

interface SymbolNode {
  defs: Array<[string, SymbolDef]>;
  refs: Array<[string, SymbolRef]>;
  calls: Array<[string, SymbolRef]>;
  imports: Array<[string, ImportItem]>;
}

export interface Hits {
  defs: Array<[string, SymbolDef]>;
  refs: Array<[string, SymbolRef]>;
  calls: Array<[string, SymbolRef]>;
}

export interface LookupResult extends Hits {
  total: number;
  parsed: number;
  known: boolean;
}

interface IndexState {
  sig: string;
  files: Record<string, FileData>;
  index: Record<string, SymbolNode>;
  total: number;
  parsed: number;
}

const CACHE = new Map<string, IndexState>();

// ---------------------------------------------------------------- 文件收集

function blocked(path: string): boolean {
  for (const seg of String(path).replace(/\\/g, "/").split("/")) {
    if (BLOCKED_SEGMENTS.has(seg)) return true;
  }
  return false;
}

/** 返回 [abs, rel, size, mtime]，只要 .py / .js 系（大小升序，同大小按路径）。 */
function collect(root: string): Array<[string, string, number, number]> {
  const out: Array<[string, string, number, number]> = [];
  const visit = (dir: string): void => {
    if (blocked(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (BLOCKED_SEGMENTS.has(ent.name)) continue;
        visit(join(dir, ent.name));
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = extname(ent.name).toLowerCase();
      if (!PY_EXT.has(ext) && !JS_EXT.has(ext)) continue;
      const full = join(dir, ent.name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.size <= 0 || st.size > MAX_FILE_BYTES) continue;
      const rel = full.slice(root.length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
      out.push([full, rel, st.size, Math.trunc(st.mtimeMs / 1000)]);
    }
  };
  visit(root);
  out.sort((a, b) => a[2] - b[2] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return out.slice(0, MAX_FILES);
}

function signature(files: Array<[string, string, number, number]>): string {
  const h = createHash("sha1");
  h.update(`v${INDEX_VERSION}`);
  for (const item of files) {
    h.update(`${item[1]}|${item[2]}|${item[3]}\n`);
  }
  return h.digest("hex");
}

// ---------------------------------------------------------------- 解析（Python）

function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") out.push(i + 1);
  }
  return out;
}

function lineAt(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** 从 `(` 之后收集到配对的 `)`，返回括号内文本（可跨行）。 */
function collectParens(lines: string[], startLine: number, col: number): string {
  let buf = "";
  let depth = 1;
  for (let li = startLine; li < lines.length; li += 1) {
    const line = lines[li];
    let pos = li === startLine ? col : 0;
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
  }
  return buf;
}

/** 近似 ast 的参数签名：去 self / cls、去默认值与注解，保留 * / **。 */
function pySig(raw: string): string {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  let quote = "";
  for (const ch of raw) {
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
  for (const rawPart of parts) {
    let p = rawPart.trim();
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

/** 定义块结束行（1-based）：遇到下一个缩进 <= 当前的非空行即结束。 */
function blockEnd(lines: string[], startLine: number, indent: number): number {
  let end = startLine;
  for (let i = startLine + 1; i < lines.length; i += 1) {
    const body = lines[i].trimStart();
    if (!body || body.startsWith("#")) continue;
    const ind = lines[i].length - body.length;
    if (ind <= indent) break;
    end = i;
  }
  return end + 1;
}

/** 文档首行：定义块内第一个非空字符串字面量。 */
function pyDoc(lines: string[], startLine: number, endLine: number): string {
  for (let i = startLine + 1; i < endLine && i < lines.length; i += 1) {
    const body = lines[i].trim();
    if (!body) continue;
    if (body.startsWith("#") || body.startsWith('"""') || body.startsWith("'''")) {
      if (!body.startsWith('"""') && !body.startsWith("'''")) return "";
      const quote = body.slice(0, 3);
      let text = body.slice(3);
      const close = text.indexOf(quote);
      if (close >= 0) text = text.slice(0, close);
      const first = text.trim().split(/\r?\n/)[0].trim();
      return first.slice(0, 90);
    }
    return "";
  }
  return "";
}

function stripPyLine(line: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") break;
    out += ch;
  }
  return out;
}

function pushRef(list: SymbolRef[], name: string, qual: string, line: number): void {
  if (list.length >= MAX_REFS_PER_FILE) return;
  list.push({ name, qual, line, confidence: "low" });
}

const PY_AST_HELPER = String.raw`
import ast, json, keyword, sys

NOISE = set(keyword.kwlist) | {
    "False", "None", "True", "self", "cls", "print", "len", "str", "int",
    "float", "bool", "list", "dict", "set", "tuple", "range", "enumerate",
    "zip", "isinstance", "getattr", "setattr", "hasattr", "super", "object",
    "Exception", "ValueError", "TypeError", "KeyError", "OSError",
    "RuntimeError", "open",
}
MAX_REFS = 600

def sig_of(node):
    parts = []
    a = node.args
    pos = list(getattr(a, "posonlyargs", [])) + list(a.args)
    for i, arg in enumerate(pos):
        if i == 0 and arg.arg in ("self", "cls"):
            continue
        parts.append(arg.arg)
    if a.vararg:
        parts.append("*" + a.vararg.arg)
    if a.kwonlyargs:
        if not a.vararg:
            parts.append("*")
        for arg in a.kwonlyargs:
            parts.append(arg.arg)
    if a.kwarg:
        parts.append("**" + a.kwarg.arg)
    return "(" + ", ".join(parts) + ")"

class V(ast.NodeVisitor):
    def __init__(self):
        self.stack = []
        self.defs = []
        self.refs = []
        self.calls = []
        self.imports = []

    def qual(self):
        return ".".join(self.stack)

    def add_def(self, node, name, kind):
        q = ".".join([x for x in [self.qual(), name] if x])
        doc = (ast.get_docstring(node, clean=True) or "").splitlines()
        self.defs.append({
            "name": name, "qual": q, "kind": kind,
            "line": node.lineno, "end": getattr(node, "end_lineno", None) or node.lineno,
            "sig": sig_of(node) if kind == "def" else "",
            "doc": (doc[0].strip() if doc else "")[:90],
            "confidence": "high",
        })

    def visit_FunctionDef(self, node):
        self.add_def(node, node.name, "def")
        self.stack.append(node.name)
        self.generic_visit(node)
        self.stack.pop()

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, node):
        self.add_def(node, node.name, "class")
        self.stack.append(node.name)
        self.generic_visit(node)
        self.stack.pop()

    def visit_Name(self, node):
        if isinstance(node.ctx, ast.Load) and node.id not in NOISE:
            if len(self.refs) < MAX_REFS:
                self.refs.append({
                    "name": node.id, "qual": self.qual(),
                    "line": node.lineno, "confidence": "high",
                })

    def visit_Call(self, node):
        name = ""
        if isinstance(node.func, ast.Name):
            name = node.func.id
        elif isinstance(node.func, ast.Attribute):
            name = node.func.attr
        if name and name not in NOISE and len(self.calls) < MAX_REFS:
            self.calls.append({
                "name": name, "qual": self.qual(),
                "line": node.lineno, "confidence": "high",
            })
        self.generic_visit(node)

    def visit_Import(self, node):
        for a in node.names:
            self.imports.append({
                "local": a.asname or a.name.split(".")[0], "target": a.name,
            })

    def visit_ImportFrom(self, node):
        mod = "." * getattr(node, "level", 0) + (node.module or "")
        for a in node.names:
            if a.name == "*":
                continue
            self.imports.append({
                "local": a.asname or a.name,
                "target": (mod + "." + a.name).strip("."),
            })

def main():
    items = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    out = {}
    for rel, path in items:
        try:
            src = open(path, "r", encoding="utf-8", errors="replace").read()
            tree = ast.parse(src)
            v = V()
            v.visit(tree)
            out[rel] = {
                "lang": "py", "defs": v.defs, "refs": v.refs[:MAX_REFS],
                "calls": v.calls[:MAX_REFS], "imports": v.imports,
                "confidence": "high",
            }
        except Exception:
            continue
    json.dump(out, open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False)

main()
`;

/** 一次 Python 进程批量解析 AST；解释器缺失 / 超时 / 坏输出时返回空表，由调用方回退正则。 */
function parsePyBatch(items: Array<[string, string]>): Record<string, FileData> {
  if (!items.length) return {};
  let py = "";
  try {
    py = Bun.which("python") || Bun.which("python3") || "";
  } catch {
    py = "";
  }
  if (!py) return {};
  const work = mkdtempSync(join(tmpdir(), "gm-pyast-"));
  try {
    const inp = join(work, "in.json");
    const out = join(work, "out.json");
    writeFileSync(inp, JSON.stringify(items), "utf8");
    const proc = Bun.spawnSync([py, "-c", PY_AST_HELPER, inp, out], {
      stdout: "pipe", stderr: "pipe", timeout: 60_000,
    });
    if ((proc.exitCode ?? 1) !== 0) return {};
    const raw = JSON.parse(readFileSync(out, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return raw as Record<string, FileData>;
  } catch {
    return {};
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function parsePy(text: string): FileData {
  const lines = text.split(/\r?\n/);
  const defs: SymbolDef[] = [];
  const refs: SymbolRef[] = [];
  const calls: SymbolRef[] = [];
  const imports: ImportItem[] = [];
  const scope: Array<{ name: string; indent: number }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const body = lines[i].trimStart();
    if (!body || body.startsWith("#")) continue;
    const indent = lines[i].length - body.length;

    const im = /^import\s+(.+)$/.exec(body);
    if (im) {
      for (const part of im[1].split(",")) {
        const item = part.trim();
        if (!item) continue;
        const m = /^([\w.]+)(?:\s+as\s+([\w.]+))?$/.exec(item);
        if (!m) continue;
        imports.push({ local: m[2] || m[1].split(".")[0], target: m[1] });
      }
      continue;
    }
    const fm = /^from\s+([\w.]+)\s+import\s+(.+)$/.exec(body);
    if (fm) {
      const mod = fm[1] || "";
      for (const part of fm[2].replace(/[()]/g, "").split(",")) {
        const item = part.trim();
        if (!item || item === "*") continue;
        const m = /^([\w.]+)(?:\s+as\s+([\w.]+))?$/.exec(item);
        if (!m) continue;
        imports.push({
          local: m[2] || m[1],
          target: `${mod}.${m[1]}`.replace(/^\.+|\.+$/g, ""),
        });
      }
      continue;
    }

    while (scope.length && indent <= scope[scope.length - 1].indent) scope.pop();
    const qual = scope.map((s) => s.name).join(".");

    const dm = PY_DEF_RE.exec(body);
    if (dm) {
      const name = dm[1];
      const fullQual = [qual, name].filter(Boolean).join(".");
      const sigRaw = collectParens(lines, i, indent + dm[0].length);
      const end = blockEnd(lines, i, indent);
      defs.push({
        name, qual: fullQual, kind: "def", line: i + 1, end,
        sig: pySig(sigRaw), doc: pyDoc(lines, i, end), confidence: "low",
      });
      scope.push({ name, indent });
      continue;
    }
    const cm = PY_CLASS_RE.exec(body);
    if (cm) {
      const name = cm[1];
      const fullQual = [qual, name].filter(Boolean).join(".");
      const end = blockEnd(lines, i, indent);
      defs.push({
        name, qual: fullQual, kind: "class", line: i + 1, end,
        sig: "", doc: pyDoc(lines, i, end), confidence: "low",
      });
      scope.push({ name, indent });
      continue;
    }

    const code = stripPyLine(lines[i]);
    if (!code.trim()) continue;
    for (const m of code.matchAll(PY_REF)) {
      const name = m[0];
      if (PY_NOISE.has(name)) continue;
      pushRef(refs, name, qual, i + 1);
    }
    for (const m of code.matchAll(PY_CALL)) {
      const name = m[1];
      if (PY_NOISE.has(name)) continue;
      pushRef(calls, name, qual, i + 1);
    }
  }
  return { lang: "py", defs, refs, calls, imports, confidence: "low" };
}

// ---------------------------------------------------------------- 解析（JS / TS）

function parseJs(text: string, fileName = ""): FileData {
  // .vue 是 SFC（<template> + <script>），整文件交给 TS 解析会把模板当语法错误，继续用正则
  const ast = fileName.toLowerCase().endsWith(".vue")
    ? null
    : parseJsAst(text, fileName || "sample.js", JS_NOISE);
  if (ast) {
    return {
      lang: "js",
      defs: ast.defs.map((d) => ({ ...d, confidence: "low" as const })),
      refs: ast.refs.map((r) => ({ ...r, confidence: "low" as const })),
      calls: ast.calls.map((r) => ({ ...r, confidence: "low" as const })),
      imports: ast.imports,
      confidence: "low",
    };
  }
  const starts = lineStarts(text);
  const defs: SymbolDef[] = [];
  const refs: SymbolRef[] = [];
  const calls: SymbolRef[] = [];
  const seen = new Set<string>();
  const defLines = new Set<number>();

  for (const rx of JS_DEFS) {
    for (const m of text.matchAll(rx)) {
      const name = m[1];
      if (seen.has(name)) continue;
      seen.add(name);
      const line = lineAt(starts, m.index ?? 0);
      defLines.add(line);
      let sig = "";
      const at = (m.index ?? 0) + m[0].indexOf(name) + name.length;
      const mm = /^\s*\(([^)]*)\)/.exec(text.slice(at, at + 200));
      if (mm) sig = "(" + mm[1].trim() + ")";
      defs.push({
        name, qual: name, kind: "def", line, end: line, sig, doc: "",
        confidence: "low",
      });
    }
  }

  for (const m of text.matchAll(JS_REF)) {
    const name = m[1];
    if (JS_NOISE.has(name) || name.length < 3) continue;
    const line = lineAt(starts, m.index ?? 0);
    if (defLines.has(line)) continue;
    pushRef(refs, name, "", line);
  }
  for (const m of text.matchAll(JS_CALL)) {
    const name = m[1];
    if (JS_NOISE.has(name)) continue;
    const line = lineAt(starts, m.index ?? 0);
    if (defLines.has(line)) continue;
    pushRef(calls, name, "", line);
  }
  return { lang: "js", defs, refs, calls, imports: [], confidence: "low" };
}

function parseFile(full: string): FileData | null {
  let text: string;
  try {
    text = readFileSync(full, "utf8");
  } catch {
    return null;
  }
  if (text.slice(0, 4096).includes("\u0000")) return null;
  const ext = extname(full).toLowerCase();
  try {
    if (PY_EXT.has(ext)) return parsePy(text);
    if (JS_EXT.has(ext) && text.length <= MAX_JS_TEXT) return parseJs(text, full);
  } catch {
    return null;
  }
  return null;
}

// ---------------------------------------------------------------- 缓存

function cachePath(root: string): string {
  const key = createHash("sha1").update(root.toLowerCase()).digest("hex").slice(0, 16);
  return join(INDEX_DIR, "sym_" + key + ".json");
}

function loadDisk(root: string): Record<string, { sig: string; data: FileData }> {
  const data = readJson<Dict>(cachePath(root), {});
  if (Number(data["version"] ?? 0) !== INDEX_VERSION) return {};
  return (data["files"] ?? {}) as Record<string, { sig: string; data: FileData }>;
}

function saveDisk(root: string, files: Record<string, { sig: string; data: FileData }>): void {
  try {
    mkdirSync(INDEX_DIR, { recursive: true });
    writeJson(cachePath(root), { version: INDEX_VERSION, files });
  } catch {
    /* 缓存失败不影响本次结果 */
  }
}

/** 把「按文件」的数据翻成「按符号」的反向索引。 */
function derive(files: Record<string, FileData>): Record<string, SymbolNode> {
  // 用无原型对象：源码里出现 `__proto__` / `constructor` 这类名字时，
  // 普通对象会命中原型链上的同名属性，导致 node() 返回错误结果。
  const idx: Record<string, SymbolNode> = Object.create(null) as Record<string, SymbolNode>;
  const node = (name: string): SymbolNode => {
    if (!idx[name]) idx[name] = { defs: [], refs: [], calls: [], imports: [] };
    return idx[name];
  };
  for (const [rel, fd] of Object.entries(files)) {
    for (const d of fd.defs ?? []) node(d.name).defs.push([rel, d]);
    for (const r of fd.refs ?? []) node(r.name).refs.push([rel, r]);
    for (const c of fd.calls ?? []) node(c.name).calls.push([rel, c]);
    for (const im of fd.imports ?? []) {
      const tgt = String(im.target ?? "").split(".").pop() ?? "";
      if (tgt) node(tgt).imports.push([rel, im]);
    }
  }
  return idx;
}

/** 取（必要时增量重建）索引。 */
function ensure(root: string): IndexState {
  const filesNow = collect(root);
  const sig = signature(filesNow);
  const hit = CACHE.get(root);
  if (hit && hit.sig === sig) return hit;

  const old = loadDisk(root);
  const files: Record<string, FileData> = {};
  const sigs: Record<string, { sig: string; data: FileData }> = {};
  let parsed = 0;

  // Python 先批量走一次 ast（比逐文件正则准，也比逐文件起解释器快）。
  const pendingPy: Array<[string, string]> = [];
  for (const [full, rel, size, mtime] of filesNow) {
    const fsig = `${size}:${mtime}`;
    const prev = old[rel];
    if (prev && prev.sig === fsig && prev.data) continue;
    if (PY_EXT.has(extname(full).toLowerCase())) pendingPy.push([rel, full]);
  }
  const pyAst = parsePyBatch(pendingPy);

  for (const [full, rel, size, mtime] of filesNow) {
    const fsig = `${size}:${mtime}`;
    const prev = old[rel];
    if (prev && prev.sig === fsig && prev.data) {
      files[rel] = prev.data;
      sigs[rel] = prev;
      continue;
    }
    const data = pyAst[rel] ?? parseFile(full);
    if (!data) continue;
    files[rel] = data;
    sigs[rel] = { sig: fsig, data };
    parsed += 1;
  }
  saveDisk(root, sigs);
  const out: IndexState = {
    sig, files, index: derive(files), total: filesNow.length, parsed,
  };
  CACHE.set(root, out);
  return out;
}

// ---------------------------------------------------------------- 查询

function emptyHits(): Hits {
  return { defs: [], refs: [], calls: [] };
}

/** 按符号名取定义 / 引用 / 调用（可选限定路径前缀）。 */
function hits(
  root: string, name: string, sub = "", st?: IndexState,
): Hits {
  const state = st ?? ensure(root);
  const node = state.index[name];
  const got = emptyHits();
  if (!node) return got;
  const prefix = String(sub || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const keep = (rel: string): boolean => rel === prefix || rel.startsWith(prefix + "/");
  const pick = <T>(items: Array<[string, T]>): Array<[string, T]> =>
    prefix ? items.filter(([rel]) => keep(rel)) : [...items];
  return {
    defs: pick(node.defs ?? []),
    refs: pick(node.refs ?? []),
    calls: pick(node.calls ?? []),
  };
}

/** 符号查询结果（结构化）。 */
export function lookup(root: string, name: string, sub = ""): LookupResult {
  const st = ensure(root);
  const got = hits(root, name, sub, st);
  return {
    ...got,
    total: st.total,
    parsed: st.parsed,
    known: Boolean(got.defs.length || got.refs.length || got.calls.length),
  };
}

/**
 * 符号命中 → 文件加权，喂给 codeindex 的融合排序。
 *
 * Python 的跨模块使用是 `agent.run_tool(...)`，落在 calls 而不是 refs，
 * 所以两类都要算，否则「只给定义文件加权」会漏掉真正的使用方。
 */
export function boostMap(
  root: string, names: string[], defW = 0.1, refW = 0.03,
): Record<string, number> {
  const st = ensure(root);
  const out: Record<string, number> = {};
  for (const name of names ?? []) {
    const got = hits(root, name, "", st);
    for (const [rel] of got.defs) out[rel] = Math.max(out[rel] ?? 0, defW);
    for (const [rel] of [...got.refs, ...got.calls]) {
      out[rel] = Math.max(out[rel] ?? 0, refW);
    }
  }
  return out;
}

/** 给一个符号名或文件路径，返回可能覆盖它的测试文件。 */
export function testsFor(root: string, target: string, limit = 8): string[] {
  const st = ensure(root);
  const files = st.files;
  const out: string[] = [];
  const add = (rel: string): void => {
    if (out.includes(rel)) return;
    const base = rel.split("/").pop() ?? rel;
    if (rel.startsWith("tests/") || base.startsWith("test_") || base.endsWith("_test.py")) {
      out.push(rel);
    }
  };

  if (target.includes("/") || target.includes("\\") || /\.(py|js|ts)$/.test(target)) {
    const rel = target.replace(/\\/g, "/").replace(/^[./]+/, "");
    const base = rel.split("/").pop() ?? rel;
    const stem = base.replace(/\.[^.]*$/, "");
    for (const cand of Object.keys(files)) {
      const candBase = cand.split("/").pop() ?? cand;
      if (cand === rel) continue;
      if (candBase === `test_${stem}.py` || candBase === `${stem}_test.py`) add(cand);
    }
    // 没有同名测试时，按「引用了该文件里多少个符号」排序——比目录顺序更相关
    const scored: Record<string, number> = {};
    const defs = (files[rel]?.defs ?? []).slice(0, 40);
    for (const d of defs) {
      const node = st.index[d.name];
      if (!node) continue;
      for (const [rel2] of [...(node.refs ?? []), ...(node.calls ?? [])]) {
        const b = rel2.split("/").pop() ?? rel2;
        if (rel2 !== rel && (rel2.startsWith("tests/") || b.startsWith("test_"))) {
          scored[rel2] = (scored[rel2] ?? 0) + 1;
        }
      }
    }
    for (const cand of Object.keys(scored).sort((a, b) => scored[b] - scored[a])) {
      add(cand);
    }
  } else {
    const got = hits(root, target, "", st);
    // 符号被谁用到：定义 / 引用 / 调用都算（Python 跨模块用 `mod.fn()` 只会进 calls）
    for (const [rel] of [...got.defs, ...got.refs, ...got.calls]) add(rel);
  }
  return out.slice(0, limit);
}

/** 改这个符号 / 文件会影响什么：定义、引用、调用者、相关测试。 */
export function impact(root: string, target: string, sub = ""): string {
  const st = ensure(root);
  const isPath = target.includes("/") || target.includes("\\")
    || /\.(py|js|ts|tsx|vue)$/.test(target);
  const lines: string[] = [];
  if (isPath) {
    const rel = target.replace(/\\/g, "/").replace(/^[./]+/, "");
    const fd = st.files[rel];
    lines.push(`影响面（文件）：${rel}`);
    if (!fd) {
      return `没有索引到 ${rel}（可能是被排除的目录 / 二进制 / 超过 `
        + `${Math.trunc(MAX_FILE_BYTES / 1024)}KB）。`;
    }
    const capped = (fd.refs ?? []).length >= MAX_REFS_PER_FILE;
    lines.push(`定义 ${(fd.defs ?? []).length} 个，引用 ${(fd.refs ?? []).length} 处，`
      + `调用 ${(fd.calls ?? []).length} 处`
      + (capped ? `（引用 / 调用已达单文件上限 ${MAX_REFS_PER_FILE}，实际更多）` : ""));
    const names = (fd.defs ?? []).slice(0, 40).map((d) => d.name);
    const users: Record<string, number> = {};
    for (const n of names) {
      const node = st.index[n];
      if (!node) continue;
      for (const [r] of node.defs ?? []) {
        if (r !== rel) users[r] = (users[r] ?? 0) + 1;
      }
      for (const [r] of [...(node.refs ?? []), ...(node.calls ?? [])]) {
        if (r === rel) continue; // 同文件内部的使用不算「依赖它的文件」
        users[r] = (users[r] ?? 0) + 1;
      }
    }
    const sorted = Object.keys(users).sort((a, b) => users[b] - users[a]);
    if (sorted.length) {
      lines.push("\n【直接依赖它的文件】");
      for (const r of sorted.slice(0, 12)) lines.push(`  ${r}  (${users[r]} 处)`);
    }
  } else {
    const got = hits(root, target, sub, st);
    lines.push(`影响面（符号）：${target}`);
    if (!(got.defs.length || got.refs.length || got.calls.length)) {
      return `符号图里没有「${target}」。可能是拼写不同、动态定义，或文件不在索引范围`
        + `（${st.total} 个文件已解析）——不要据此断定它不存在，可用 search_files 再确认。`;
    }
    lines.push(`定义 ${got.defs.length} 处，引用 ${got.refs.length} 处，调用 ${got.calls.length} 处`);
    if (got.defs.length) {
      lines.push("\n【定义】");
      for (const [rel, d] of got.defs.slice(0, 12)) {
        lines.push(`  ${rel}:${d.line}  ${d.kind} ${d.name}${d.sig || ""}`);
        if (d.doc) lines.push("      # " + d.doc);
      }
    }
    if (got.calls.length) {
      lines.push("\n【调用者】");
      for (const [rel, c] of got.calls.slice(0, 15)) {
        lines.push(`  ${rel}:${c.line}  ${c.qual || "(模块级)"} 调用 ${target}`);
      }
    }
    if (got.refs.length) {
      lines.push("\n【其他引用】");
      const per: Record<string, number> = {};
      for (const [rel, r] of got.refs) {
        if ((per[rel] ?? 0) >= 2) continue;
        per[rel] = (per[rel] ?? 0) + 1;
        lines.push(`  ${rel}:${r.line}  (${r.qual || "模块级"})`);
      }
    }
  }

  const tests = testsFor(root, target);
  if (tests.length) {
    lines.push("\n【相关测试】");
    for (const t of tests) lines.push("  " + t);
    lines.push("\n改完建议先跑：python -m pytest " + tests.slice(0, 4).join(" ") + " -q");
  } else {
    lines.push("\n【相关测试】没找到直接对应的测试文件。");
  }
  return lines.join("\n");
}
