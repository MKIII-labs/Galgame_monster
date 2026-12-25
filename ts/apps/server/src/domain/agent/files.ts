/**
 * 只读文件工具。
 *
 * 文本走进程内读取；PDF / Word / Excel / PPT 交给 docparse 的子进程小工具抽取正文。
 * 大纲模式（read_outline_mode）仍未接入（属于 dispatch 层的增强）。
 */
import {
  existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import { searchItems, searchItemsAsync } from "../codeindex.ts";
import { loadConfig } from "../config.ts";
import { impact as codesymImpact, lookup as codesymLookup, testsFor as codesymTests } from "../codesym.ts";
import {
  build as buildRepoMap, MAX_FILES as REPO_MAP_MAX_FILES, outline as repomapOutline,
} from "../repomap.ts";
import { isSecretPath, secretAllowed, secretDenyText } from "./approval.ts";
import { fmtSize, looksBinary, pySplitLines, readTextFile } from "./io.ts";
import { loadEffectiveRules, matchRules } from "./rules.ts";
import { rememberRead } from "./writeTracking.ts";
import {
  BLOCKED_SEGMENTS, READ_ONLY_SEGMENTS, SandboxError, realPath, relPath, resolvePath, walk,
} from "./sandbox.ts";
import {
  SNAP_AFTER_MAX, listUndoItems, redoToken, registerUndo, undoLimit, undoToken,
} from "./undoStore.ts";
import { isDict } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const MAX_READ_FILE_BYTES = 1024 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_READ_FILES = 16;
const MAX_SEARCH_HITS = 60;
const READ_DOC_TOOL = join(import.meta.dir, "../../../../../tools/read_doc.ts");
const MAX_SEARCH_PER_FILE = 5;
const MAX_SEARCH_CONTEXT = 5;
const MAX_SEARCH_FILES = 80;
// 同回合重复读去重：key = sandbox + 文件 + 回合标识，value = [版本, 回合标识]。
const READ_SEEN = new Map<string, [string, string]>();
const READ_SEEN_MAX = 4096;
function readSeenKey(root: unknown, p: string, turnKey: string): string {
  return `${realPath(String(root ?? ""))}\u0000${p}\u0000${turnKey}`;
}
function fileVer(p: string): string | null {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}
/** 同会话同回合、文件版本没变、且上次给过全文 → 只回一行提示。 */
export function repeatReadStub(root: unknown, args: unknown, turnKey: string): string {
  const a = isDict(args) ? args : {};
  if (!turnKey || a["start"] || a["limit"] || a["page"] || a["raw"]) return "";
  let p: string;
  try {
    p = resolvePath(root, a["path"], true, true);
  } catch {
    return "";
  }
  if (!statSync(p, { throwIfNoEntry: false })?.isFile()) return "";
  const ver = fileVer(p);
  if (!ver) return "";
  const key = readSeenKey(root, p, turnKey);
  const known = READ_SEEN.get(key);
  if (!known || known[0] !== ver) return "";
  READ_SEEN.delete(key);
  READ_SEEN.set(key, known);
  rememberRead(root, p);
  const size = statSync(p).size;
  return `文件未变化：${relPath(root, p)}（${fmtSize(size)}，本回合已读过，正文仍在上下文里）。`
    + "要看别的区间请带 start / limit；要无行号原文请加 raw=true。";
}
/** 记录「这个文件的全文已经给过模型了」（同回合内有效）。 */
export function noteFullRead(root: unknown, args: unknown, turnKey: string): void {
  const a = isDict(args) ? args : {};
  if (!turnKey || a["start"] || a["limit"] || a["raw"]) return;
  let p: string;
  try {
    p = resolvePath(root, a["path"], true, true);
  } catch {
    return;
  }
  const ver = fileVer(p);
  if (!ver) return;
  const key = readSeenKey(root, p, turnKey);
  READ_SEEN.delete(key);
  READ_SEEN.set(key, [ver, turnKey]);
  while (READ_SEEN.size > READ_SEEN_MAX) {
    const first = READ_SEEN.keys().next().value;
    if (first === undefined) break;
    READ_SEEN.delete(first);
  }
}
const TEXT_EXT = new Set([".txt", ".md", ".markdown", ".tex", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml",
  ".log", ".ini", ".conf", ".env", ".html", ".htm", ".xml", ".css", ".js", ".mjs",
  ".ts", ".tsx", ".jsx", ".py", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".go",
  ".rs", ".rb", ".php", ".sh", ".bat", ".ps1", ".sql", ".lua", ".kt", ".swift", ]);
const RICH_DOC_EXT = new Set([".pdf", ".docx", ".xlsx", ".xlsm", ".pptx"]);
const LEGACY_OFFICE_EXT = new Set([".doc", ".xls", ".ppt"]);
function str(v: unknown): string {
  return v == null ? "" : String(v);
}
function intArg(v: unknown, fallback: number): number {
  const n = Number(String(v ?? "").trim());
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
/** 按 Unicode 码点排序（Python sorted 的默认口径）。 */
function compareCodePoints(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const na = ia.next();
    const nb = ib.next();
    if (na.done || nb.done) return (na.done ? 0 : 1) - (nb.done ? 0 : 1);
    const ca = (na.value as string).codePointAt(0) ?? 0;
    const cb = (nb.value as string).codePointAt(0) ?? 0;
    if (ca !== cb) return ca - cb;
  }
}
interface ToolResult {
  text: string;
  undo: null;
}
/** 列出目录内容（返回文本，未做工具协议包装）。 */
export function listDir(root: unknown, args: unknown, allowOutside = false): ToolResult {
  const a = isDict(args) ? args : {};
  const p = resolvePath(root, a["path"] ?? "", allowOutside, true);
  try {
    if (!statSync(p).isDirectory()) return { text: "不是目录：" + relPath(root, p), undo: null };
  } catch {
    return { text: "不是目录：" + relPath(root, p), undo: null };
  }
  const rootReal = root ? realPath(String(root)) : "";
  const insideRoot = p === rootReal || p.startsWith(rootReal + sep)
    || p.startsWith(rootReal + "/") || p.startsWith(rootReal + "\\");
  const outside = !root || (Boolean(allowOutside) && !insideRoot);
  const rows: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(p);
  } catch {
    names = [];
  }
  names.sort(compareCodePoints);
  for (const name of names) {
    if (BLOCKED_SEGMENTS.has(name) && !READ_ONLY_SEGMENTS.has(name)) continue;
    const full = join(p, name);
    try {
      resolvePath(root, full, allowOutside, true);
    } catch (e) {
      if (e instanceof SandboxError) continue;
      throw e;
    }
    let isDir = false;
    let size = 0;
    try {
      const st = statSync(full);
      isDir = st.isDirectory();
      size = isDir ? 0 : st.size;
    } catch {
      continue;
    }
    const label = outside ? full.replace(/\\/g, "/") : name;
    rows.push(`${isDir ? "<目录>" : fmtSize(size)}  ${label}${isDir ? "/" : ""}`);
    if (rows.length >= MAX_LIST_ENTRIES) {
      rows.push(`…（已达 ${MAX_LIST_ENTRIES} 条上限）`);
      break;
    }
  }
  const head = "目录：" + (outside ? p.replace(/\\/g, "/") : (relPath(root, p) || "."))
    + `（共 ${rows.length} 项${outside ? "，沙箱外：以下为绝对路径" : ""}）`;
  return { text: head + "\n" + (rows.length ? rows.join("\n") : "（空）"), undo: null };
}
/** 读取文件（带行号；单次最多 1MB）。 */
export function readFile(root: unknown, args: unknown, allowOutside = false): ToolResult {
  const a = isDict(args) ? args : {};
  const p = resolvePath(root, a["path"], allowOutside, true);
  let st;
  try {
    st = statSync(p);
  } catch {
    return { text: "文件不存在：" + relPath(root, p), undo: null };
  }
  if (!st.isFile()) return { text: "文件不存在：" + relPath(root, p), undo: null };
  const relp = relPath(root, p);
  const secret = isSecretPath(p);
  if (secret && !secretAllowed(root, [relp])) {
    return { text: secretDenyText(secret), undo: null };
  }
  const ext = extname(p).toLowerCase();
  if (RICH_DOC_EXT.has(ext)) {
    const label = { ".pdf": "PDF", ".docx": "Word", ".xlsx": "Excel",
      ".xlsm": "Excel", ".pptx": "PPT" }[ext] ?? ext.replace(/^\./, "").toUpperCase();
    let parsed: {
      text?: unknown; warn?: unknown; page?: unknown; total?: unknown;
      start_line?: unknown; end_line?: unknown;
    };
    // PDF 可传 page 按页读：避免模型在整篇文本里反复猜行号。
    const page = ext === ".pdf" ? Math.max(0, intArg(a["page"] ?? 0, 0)) : 0;
    try {
      const r = Bun.spawnSync({
        cmd: page > 0
          ? [process.execPath, READ_DOC_TOOL, p, String(page)]
          : [process.execPath, READ_DOC_TOOL, p], stdout: "pipe", stderr: "pipe", timeout: 30_000,
      });
      if (r.exitCode !== 0) {
        return { text: `❌ 读取 ${label} 失败：${(r.stderr.toString() || "").slice(-300)}`, undo: null };
      }
      parsed = JSON.parse(r.stdout.toString()) as typeof parsed;
    } catch (e) {
      return { text: `❌ 读取 ${label} 失败：${(e as Error).message}`, undo: null };
    }
    const bodyText = typeof parsed.text === "string" ? parsed.text : "";
    if (!bodyText) {
      return {
        text: `❌ 无法从这个 ${label} 提取文本：${String(parsed.warn || "未知原因")}\n`
          + "提示：若它是**扫描件 / 纯图片文档**，改用 doc_read 并传 pages（如 \"289-292\"）"
          + "按页 OCR；也可以让用户在输入框用「附件」上传该文件。", undo: null,
      };
    }
    if (page > 0) {
      const start = Math.max(1, intArg(parsed.start_line ?? 1, 1));
      const end = Math.max(start, intArg(parsed.end_line ?? start, start));
      const total = Math.max(page, intArg(parsed.total ?? page, page));
      const pageLines = bodyText.split(/\r?\n/);
      const width = String(end).length;
      const body = pageLines.map((s, i) =>
        `${String(start + i).padStart(width, " ")} | ${s}`).join("\n");
      return {
        text: `文件：${relp}（PDF，第 ${page}/${total} 页｜第 ${start}–${end} 行）\n`
          + body
          + "\n\n已经按页定位：同一页不要再用 start / limit 猜行号；"
          + `继续看下一页直接传 page=${page + 1}。`,
        undo: null,
      };
    }
    const lines = bodyText.split(/\r?\n/);
    const start = Math.max(1, intArg(a["start"] ?? 1, 1));
    const limit = intArg(a["limit"] ?? 0, 0);
    const chunk = limit > 0 ? lines.slice(start - 1, start - 1 + limit) : lines.slice(start - 1);
    const width = String(start + Math.max(chunk.length, 1) - 1).length;
    const body = chunk.map((s, i) =>
      `${String(start + i).padStart(width, " ")} | ${s}`).join("\n");
    const warn = String(parsed.warn || "");
    const head = `文件：${relp}（${label}，共 ${lines.length} 行，`
      + `${fmtSize(statSync(p).size)}${warn ? "；" + warn : ""}），下面是第 ${start} 行起`
      + `${limit ? `（${chunk.length} 行）` : ""}：`;
    return {
      text: head + "\n" + body + "\n\n注意：行号只是为了方便你定位；"
        + "文档很长时可再用 start / limit 分段读。", undo: null,
    };
  }
  if (LEGACY_OFFICE_EXT.has(ext)) {
    return {
      text: `❌ 不支持旧版 Office 格式（${ext}）。请让用户另存为 .docx / .xlsx / .pdf，`
        + "或在输入框用「附件」上传。", undo: null,
    };
  }
  if (!TEXT_EXT.has(ext) && looksBinary(p)) {
    return {
      text: `❌ 这是二进制文件（${ext || "无扩展名"}），不能按文本读。图片请用 vision 相关工具，`
        + "文档请让用户在输入框用「附件」上传。", undo: null,
    };
  }
  const { text, enc, size, truncated } = readTextFile(p, MAX_READ_FILE_BYTES);
  const lines = pySplitLines(text);
  const start = Math.max(1, intArg(a["start"] ?? 1, 1));
  const limit = intArg(a["limit"] ?? 0, 0);
  const chunk = limit > 0 ? lines.slice(start - 1, start - 1 + limit) : lines.slice(start - 1);
  const raw = Boolean(a["raw"]);
  // 大文件先给符号大纲（read_outline_mode，默认关）：模型先看结构再指定区间，
  // 避免一上来就把整文件塞进上下文、并在后续每一轮里重发。
  if (start === 1 && !limit && !raw) {
    try {
      const cfg = loadConfig();
      if (cfg["read_outline_mode"] === true) {
        const minLines = Math.max(0, intArg(cfg["read_outline_min_lines"] ?? 600, 600));
        if (lines.length >= minLines) {
          const ol = repomapOutline(p);
          if (ol) {
            return {
              text: `文件大纲：${relp}（共 ${lines.length} 行，${fmtSize(size)}）。`
                + "下面是符号与起始行号；看某一节请用 read_file(path=..., start=行号, limit=行数)。\n"
                + ol, undo: null,
            };
          }
        }
      }
    } catch {
      /* 大纲失败就退回普通读取 */
    }
  }
  const head = "文件：" + relp + `（共 ${lines.length} 行，${fmtSize(size)}`
    + `${truncated ? "，已截断" : ""}，编码 ${enc}），下面是第 ${start} 行起`
    + `${limit ? `（${chunk.length} 行）` : ""}：`;
  if (raw) return { text: head + "（原文，无行号）\n" + chunk.join("\n"), undo: null };
  const width = String(start + Math.max(chunk.length, 1) - 1).length;
  const body = chunk.map((s, i) => `${String(start + i).padStart(width)} | ${s}`).join("\n");
  const tip = "\n注意：行号只是为了方便你定位，edit_file 的 old 参数必须用不含行号的原文。";
  return { text: head + "\n" + body + tip, undo: null };
}
/** 批量读取：一次返回多个文件，减少「一轮只读一个」的往返。 */
export function readFiles(root: unknown, args: unknown, allowOutside = false): ToolResult {
  const a = isDict(args) ? args : {};
  let paths = a["paths"];
  if (typeof paths === "string") paths = [paths];
  if (!Array.isArray(paths) || !paths.length) {
    return { text: "❌ read_files 需要 paths 数组", undo: null };
  }
  const out: string[] = [];
  for (const p of (paths as unknown[]).slice(0, MAX_READ_FILES)) {
    const one: Dict = { path: p };
    for (const k of ["start", "limit", "raw"]) {
      if (a[k] !== null && a[k] !== undefined) one[k] = a[k];
    }
    try {
      out.push(readFile(root, one, allowOutside).text);
    } catch (e) {
      out.push(`❌ 读取 ${String(p)} 失败：${(e as Error).message ?? e}`);
    }
  }
  if ((paths as unknown[]).length > MAX_READ_FILES) {
    out.push(`…（一次最多读 ${MAX_READ_FILES} 个，其余请分批）`);
  }
  return { text: out.join("\n\n"), undo: null };
}
/** glob → 匹配相对路径的正则：** 跨目录，* 不跨 /（对齐 _glob_to_regex）。 */
export function globToRegex(pat: string): RegExp {
  const p = String(pat ?? "").replace(/\\/g, "/").trim();
  let out = "";
  let i = 0;
  while (i < p.length) {
    if (p.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 3;
    } else if (p.startsWith("**", i)) {
      out += ".*";
      i += 2;
    } else if (p[i] === "*") {
      out += "[^/]*";
      i += 1;
    } else if (p[i] === "?") {
      out += "[^/]";
      i += 1;
    } else {
      out += p[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp("^" + out + "$");
}
/** 按内容正则 / 文件名 glob 搜索（对齐 _t_search_files）。 */
export function searchFiles(root: unknown, args: unknown): ToolResult {
  const a = isDict(args) ? args : {};
  const pattern = str(a["pattern"]).trim();
  const globpat = str(a["glob"]).trim();
  if (!pattern && !globpat) {
    return { text: "请至少提供 pattern（内容关键字）或 glob（文件名匹配）", undo: null };
  }
  let rx: RegExp | null = null;
  if (pattern) {
    try {
      rx = new RegExp(pattern);
    } catch {
      rx = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
  }
  const globRx = globpat ? globToRegex(globpat) : null;
  const context = Math.max(0, Math.min(intArg(a["context"] ?? 0, 0), MAX_SEARCH_CONTEXT));
  const perFile = Math.max(1, Math.min(intArg(a["max_per_file"] ?? MAX_SEARCH_PER_FILE, MAX_SEARCH_PER_FILE), 50),);
  const countOnly = Boolean(a["count_only"]);
  const sub = str(a["path"]).trim();
  let entries: Iterable<{ dir: string; files: string[] }>;
  if (sub) {
    let base: string;
    try {
      base = resolvePath(root, sub);
    } catch (e) {
      return { text: `❌ ${(e as Error).message}`, undo: null };
    }
    let isFile = false;
    try {
      const st = statSync(base);
      isFile = st.isFile();
      if (!isFile && !st.isDirectory()) return { text: `❌ 路径不存在：${sub}`, undo: null };
    } catch {
      return { text: `❌ 路径不存在：${sub}`, undo: null };
    }
    entries = isFile
      ? [{ dir: dirname(base), files: [basename(base)] }]
      : walk(base);
  } else {
    entries = walk(root);
  }
  const [rules, rerr] = loadEffectiveRules(root);
  const blocks: string[] = [];
  const perFileCounts: Array<[string, number]> = [];
  let total = 0;
  let shown = 0;
  for (const entry of entries) {
    if (!countOnly && shown >= MAX_SEARCH_HITS) break;
    for (const fn of entry.files) {
      const full = join(entry.dir, fn);
      const rp = relPath(root, full);
      // 秘密文件不参与内容检索：否则读不到也能从搜索结果里把密钥带出来
      const sec = isSecretPath(rp);
      if (sec && !(rerr === "" && matchRules(rules, [rp])[0] === "allow")) continue;
      if (globRx && !(globRx.test(rp) || globRx.test(fn))) continue;
      if (rx === null) {
        total += 1;
        perFileCounts.push([rp, 1]);
        if (!countOnly && shown < MAX_SEARCH_HITS) {
          blocks.push(`${rp}  （文件名匹配 ${globpat}）`);
          shown += 1;
        }
        continue;
      }
      let fileHits = 0;
      if (rx.test(fn)) {
        fileHits += 1;
        total += 1;
        if (!countOnly && shown < MAX_SEARCH_HITS) {
          blocks.push(`${rp}  （文件名命中）`);
          shown += 1;
        }
      }
      if (!looksBinary(full)) {
        let text = "";
        try {
          text = readTextFile(full).text;
        } catch {
          text = "";
        }
        const lines = pySplitLines(text);
        let printedHere = 0;
        for (let i = 1; i <= lines.length; i++) {
          if (!rx.test(lines[i - 1])) continue;
          fileHits += 1;
          total += 1;
          if (countOnly || printedHere >= perFile || shown >= MAX_SEARCH_HITS) continue;
          const block = [`${rp}:${i}: ${lines[i - 1].trim().slice(0, 160)}`];
          if (context) {
            const lo = Math.max(1, i - context);
            const hi = Math.min(lines.length, i + context);
            for (let j = lo; j <= hi; j++) {
              if (j !== i) block.push(`    | ${j}: ${lines[j - 1].slice(0, 160)}`);
            }
          }
          blocks.push(block.join("\n"));
          printedHere += 1;
          shown += 1;
        }
      }
      if (fileHits) perFileCounts.push([rp, fileHits]);
    }
  }
  if (countOnly) {
    if (!total) return { text: `没有匹配（搜索范围：${String(root)}）`, undo: null };
    const rows = perFileCounts.slice(0, MAX_SEARCH_FILES).map(([rp, n]) => `${rp}: ${n}`);
    let more = "";
    if (perFileCounts.length > MAX_SEARCH_FILES) {
      more = `\n…（还有 ${perFileCounts.length - MAX_SEARCH_FILES} 个文件未列出，可用 glob 缩小范围）`;
    }
    return {
      text: `共 ${total} 处命中，涉及 ${perFileCounts.length} 个文件：\n${rows.join("\n")}${more}`,
      undo: null,
    };
  }
  if (!blocks.length) return { text: `没有匹配（搜索范围：${String(root)}）`, undo: null };
  return {
    text: `共 ${total} 处命中，涉及 ${perFileCounts.length} 个文件；下面最多列 ${MAX_SEARCH_HITS} 处：\n`
      + blocks.join("\n\n"), undo: null,
  };
}
// ---------------------------------------------------------------- 语义检索 / 符号
const SYMBOL_EXTS = new Set([".py", ".pyw", ".pyi", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue",
  ".go", ".rs", ".java", ".kt", ".kts", ".c", ".h", ".cc", ".cpp", ".cxx",
  ".hpp", ".cs", ".rb", ".php", ".lua", ".swift", ".dart", ".scala", ".sh", ".ps1",
  ".sql", ".html", ".css", ".scss", ".less", ]);
const SYMBOL_MAX_FILES = 800;
const SYMBOL_MAX_BYTES = 512 * 1024;
const SYMBOL_REF_LIMIT = 40;
const SYMBOL_PER_FILE_REFS = 3;
const CODE_CONTEXT_CHARS = 9000;
const CODE_CONTEXT_REFS = 12;
const CODE_IDENT_RE = /^[A-Za-z_$][\w$.:]{2,80}$/;
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function symbolDefRegex(name: string): RegExp {
  const esc = escapeRegExp(name);
  const pats = [
    `^\\s*(?:async\\s+)?def\\s+${esc}\\s*\\(`,
    `^\\s*class\\s+${esc}\\b`,
    `^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s+${esc}\\s*\\(`,
    `^\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=`,
    `^\\s*(?:pub\\s+)?(?:async\\s+)?fn\\s+${esc}\\s*[<(]`,
    `^\\s*func\\s+(?:\\([^)]*\\)\\s*)?${esc}\\s*\\(`,
    `^\\s*(?:typedef\\s+)?(?:struct|enum|union|interface|trait|type)\\s+${esc}\\b`,
    `^\\s*#define\\s+${esc}\\b`,
    "^\\s*(?!" + ["return", "if", "while", "for", "switch", "catch", "throw",
      "await", "new", "delete", "case", "do", "try", "else"].map((w) => `${w}\\b`).join("|") + ")"
      + "(?:(?:public|private|protected|internal|static|final|virtual|override"
      + "|async|synchronized|const|extern|inline|unsigned|signed)\\s+)*"
      + `[A-Za-z_][\\w:<>\\[\\],.?*&]*\\s+${esc}\\s*\\(`,
  ];
  return new RegExp(pats.join("|"), "m");
}
/** 语义检索（本地索引）：对齐 tools_files._t_search_code。 */
export function searchCode(root: unknown, args: unknown): ToolResult {
  const a = isDict(args) ? args : {};
  const q = str(a["query"]).trim();
  if (!q) return { text: "请提供 query：用一句自然语言描述你要找的代码或逻辑。", undo: null };
  const limit = Math.max(1, Math.min(intArg(a["limit"] || 6, 6), 10));
  return renderSearch(searchItems(root, q, { limit, path: a["path"], pattern: a["pattern"] }), q,);
}
/** 主聊天 / 异步链路用：向量模型可用时走语义 + 关键词混合检索。 */
export async function searchCodeAsync(root: unknown, args: unknown): Promise<ToolResult> {
  const a = isDict(args) ? args : {};
  const q = str(a["query"]).trim();
  if (!q) return { text: "请提供 query：用一句自然语言描述你要找的代码或逻辑。", undo: null };
  const limit = Math.max(1, Math.min(intArg(a["limit"] || 6, 6), 10));
  return renderSearch(await searchItemsAsync(root, q, { limit, path: a["path"], pattern: a["pattern"] }), q,);
}
function renderSearch(res: Dict, q: string): ToolResult {
  const err = str(res["error"]).trim();
  if (err) return { text: `代码检索不可用：${err}`, undo: null };
  if (res["building"]) {
    return {
      text: "代码库索引正在后台构建。完成后可重试，或先用 search_files 按关键字查找。", undo: null,
    };
  }
  const items = Array.isArray(res["items"]) ? (res["items"] as Dict[]) : [];
  if (!items.length) {
    return {
      text: "代码检索没有找到足够相关的内容。可以换一种说法，或改用 search_files 按关键字查找。", undo: null,
    };
  }
  const kind = res["semantic"] ? "向量 + 关键词" : "关键词索引";
  const head = `代码检索「${q}」命中 ${items.length} 段（${kind}，`
    + `${String(res["total"] ?? 0)} 个文件 / ${String(res["chunks"] ?? 0)} 段）：`;
  const blocks = items.map((it) => {
    const tag = `相似度 ${Number(it["score"] ?? 0).toFixed(2)}`
      + (it["keyword"] ? " · 关键词命中" : "");
    return `--- ${str(it["path"])}:${String(it["start"] ?? 1)}-${String(it["end"] ?? 1)}`
      + `  (${tag})\n${str(it["snippet"])}`;
  });
  return { text: [head, ...blocks].join("\n\n"), undo: null };
}
/** 仓库结构图：对齐 tools_files._t_repo_map。 */
export function repoMap(root: unknown, args: unknown): ToolResult {
  const a = isDict(args) ? args : {};
  const maxFiles = intArg(a["max_files"] || REPO_MAP_MAX_FILES, REPO_MAP_MAX_FILES);
  return {
    text: buildRepoMap(root, str(a["path"]).trim(), maxFiles), undo: null,
  };
}
/** 按符号名找定义与引用（轻量 LSP）：对齐 _t_find_symbol。 */
export function findSymbol(root: unknown, args: unknown): ToolResult {
  const a = isDict(args) ? args : {};
  const name = str(a["name"]).trim();
  if (!name || name.length > 80) return { text: "请提供要查找的符号名（函数 / 类 / 变量）", undo: null };
  const sub = str(a["path"]).trim();
  let base: string;
  try {
    base = sub ? resolvePath(root, sub) : realPath(str(root));
  } catch (e) {
    return { text: `❌ ${(e as Error).message}`, undo: null };
  }
  let baseIsFile = false;
  try {
    baseIsFile = statSync(base).isFile();
  } catch {
    return { text: `❌ 路径不存在：${sub || "."}`, undo: null };
  }
  const defRe = symbolDefRegex(name);
  const refRe = new RegExp(`\\b${escapeRegExp(name)}\\b`);
  const targets: string[] = [];
  if (baseIsFile) targets.push(base);
  else {
    for (const entry of walk(base)) {
      for (const fn of entry.files) targets.push(join(entry.dir, fn));
    }
  }
  let files = 0;
  const defs: Array<[string, number, string]> = [];
  const refs: Array<[string, number, string]> = [];
  for (const full of targets) {
    if (files >= SYMBOL_MAX_FILES) break;
    if (!SYMBOL_EXTS.has(extname(full).toLowerCase())) continue;
    try {
      if (statSync(full).size > SYMBOL_MAX_BYTES) continue;
    } catch {
      continue;
    }
    let text = "";
    try {
      text = readTextFile(full, SYMBOL_MAX_BYTES).text;
    } catch {
      continue;
    }
    files += 1;
    const rel = relPath(root, full);
    let perFileRefs = 0;
    const lines = pySplitLines(text);
    for (let i = 1; i <= lines.length; i += 1) {
      const line = lines[i - 1];
      if (defRe.test(line)) {
        defs.push([rel, i, line.trim().slice(0, 120)]);
      } else if (refRe.test(line)) {
        if (refs.length < SYMBOL_REF_LIMIT && perFileRefs < SYMBOL_PER_FILE_REFS) {
          refs.push([rel, i, line.trim().slice(0, 100)]);
          perFileRefs += 1;
        }
      }
    }
  }
  if (!defs.length && !refs.length) {
    return {
      text: `在 ${files} 个文件里没有找到符号「${name}」。可以换用 search_files 按正则搜，`
        + "或先用 search_code 做语义检索。", undo: null,
    };
  }
  const lines = [
    `符号「${name}」：扫描 ${files} 个文件，定义 ${defs.length} 处，引用 ${refs.length} 条`
      + (refs.length >= SYMBOL_REF_LIMIT ? `（引用只列前 ${SYMBOL_REF_LIMIT} 条）` : ""),
  ];
  if (defs.length) {
    lines.push("\n【定义】");
    for (const [rel, i, txt] of defs.slice(0, 40)) lines.push(`  ${rel}:${i}  ${txt}`);
  }
  if (refs.length) {
    lines.push("\n【引用】");
    for (const [rel, i, txt] of refs) lines.push(`  ${rel}:${i}  ${txt}`);
    lines.push("\n（需要看上下文时用 read_file(path, start=行号-5, limit=20)）");
  }
  return { text: lines.join("\n"), undo: null };
}
/** 一次给全上下文：定义 / 引用 / 测试 / 语义片段（对齐 _t_code_context）。 */
export function codeContext(root: unknown, args: unknown): ToolResult {
  const a = isDict(args) ? args : {};
  const q = str(a["query"]).trim();
  let sym = str(a["symbol"]).trim();
  const sub = str(a["path"]).trim();
  if (!q && !sym) return { text: "请提供 query（要找什么）或 symbol（确切符号名）", undo: null };
  if (!sym && CODE_IDENT_RE.test(q)) sym = q;
  const rootStr = str(root);
  const parts: string[] = [];
  if (sym) {
    const got = codesymLookup(rootStr, sym, sub);
    const rows = [
      `【符号 ${sym}】定义 ${got.defs.length} 处 / 引用 ${got.refs.length} 处 / `
        + `调用 ${got.calls.length} 处（已解析 ${got.total} 个文件）`,
    ];
    if (got.defs.length) {
      for (const [rel, d] of got.defs.slice(0, 8)) {
        rows.push(`  ${rel}:${d.line}  ${d.kind} ${d.name}${d.sig || ""}`);
        if (d.doc) rows.push("      # " + d.doc);
      }
    } else {
      rows.push("  （没有找到定义；可能是动态生成 / 拼写不同 / 不在索引范围，"
        + "不要据此断定它不存在）");
    }
    if (got.refs.length) {
      const per: Record<string, number> = {};
      const shown: string[] = [];
      for (const [rel, r] of got.refs) {
        if ((per[rel] ?? 0) >= 2) continue;
        per[rel] = (per[rel] ?? 0) + 1;
        shown.push(`  ${rel}:${r.line}  (${r.qual || "模块级"})`);
        if (shown.length >= CODE_CONTEXT_REFS) break;
      }
      rows.push("【直接引用】");
      rows.push(...shown);
    }
    parts.push(rows.join("\n"));
  }
  if (q) {
    const frag = searchCode(root, { query: q, limit: 4 }).text;
    parts.push("【语义片段】\n" + frag);
  }
  if (sym || sub) {
    const tests = codesymTests(rootStr, sym || sub);
    if (tests.length) parts.push("【相关测试】\n  " + tests.join("\n  "));
  }
  let text = parts.join("\n\n");
  if (text.length > CODE_CONTEXT_CHARS) {
    text = text.slice(0, CODE_CONTEXT_CHARS)
      + `\n…（上下文包共 ${text.length} 字，已截断；可对具体文件用 read_file 精读）`;
  }
  return { text, undo: null };
}
/** 变更影响分析：对齐 _t_impact（非 py/js 支持文件降级为正则检索）。 */
export function impactTool(root: unknown, args: unknown): ToolResult {
  const a = isDict(args) ? args : {};
  const target = str(a["target"]).trim();
  if (!target) return { text: "请提供 target：符号名或文件相对路径", undo: null };
  const sub = str(a["path"]).trim();
  let text = "";
  try {
    text = codesymImpact(str(root), target, sub);
  } catch (e) {
    text = `❌ 影响分析失败：${(e as Error).message}`;
  }
  if (text && !text.trimStart().startsWith("❌")) return { text, undo: null };
  if (/^[A-Za-z_$][\w$.:]{2,80}$/.test(target)) {
    const fb = findSymbol(root, { name: target, path: sub });
    return { text: "（该语言暂无符号图，已降级为正则检索）\n" + fb.text, undo: null };
  }
  return {
    text: "该语言暂无影响分析；可用 read(action=search, pattern=...) 搜符号名，"
      + "或 code(action=find) 找定义。", undo: null,
  };
}
/** 非主对话里 read_tool_result 的固定提示（对齐 _t_read_tool_result）。 */
export function readToolResultNotice(): ToolResult {
  return {
    text: "❌ read_tool_result 只能在主对话里使用："
      + "工具结果句柄按请求隔离，其他场景请直接重新读一次文件。", undo: null,
  };
}
// ---------------------------------------------------------------- 写后快照恢复 / 步骤
/** 快照路径 → 沙箱内相对路径；沙箱外返回 ""。 */
function recoverRel(root: unknown, p: string): string {
  try {
    const base = realPath(str(root));
    const full = realPath(p);
    if (!p || full === base || !full.startsWith(base + sep)) return "";
    return relPath(root, full).replace(/\\/g, "/");
  } catch {
    return "";
  }
}
function fmtLocalTime(tsSeconds: number): string {
  const d = new Date((Number(tsSeconds) || 0) * 1000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
/** 从写后快照恢复丢失文件；只允许写回当前沙箱（对齐 _t_recover_file）。 */
export function recoverFile(root: unknown, args: unknown, caps: unknown = {}): ToolResult {
  const a = isDict(args) ? args : {};
  const c = isDict(caps) ? caps : {};
  const sid = str(c["sid"]);
  if (!sid) return { text: "需要会话 id 才能定位写后快照。", undo: null };
  const token = str(a["token"]).trim();
  const rel = str(a["path"]).trim();
  const force = Boolean(a["force"]);
  const dry = Boolean(a["dry_run"]);
  const items = listUndoItems(sid);
  const latest = new Map<string, { token: string; ts: number; label: string; data: Buffer }>();
  for (const item of items) {
    if (token && item.token !== token) continue;
    for (const op of item.ops) {
      if (op.kind !== "restore" || !op.after_existed || !op.path) continue;
      if (!Buffer.isBuffer(op.after)) continue;
      latest.set(op.path, {
        token: item.token, ts: item.ts || 0, label: item.label || "", data: op.after,
      });
    }
  }
  if (!latest.size) {
    return {
      text: "没有找到写后快照。先用 list_steps 查看本次会话的写操作；"
        + "如果步骤已被清除，无法从这里恢复。", undo: null,
    };
  }
  let picked = latest;
  if (rel) {
    let want: string;
    try {
      want = realPath(resolvePath(root, rel)).toLowerCase();
    } catch (e) {
      return { text: `❌ 恢复路径不在沙箱内：${(e as Error).message}`, undo: null };
    }
    const wantDir = want + sep;
    picked = new Map();
    for (const [p, info] of latest) {
      let rp: string;
      try {
        rp = realPath(p).toLowerCase();
      } catch {
        continue;
      }
      if (rp === want || rp.startsWith(wantDir)) picked.set(p, info);
    }
    if (!picked.size) {
      return {
        text: `没有找到 ${rel} 的写后快照。先用 list_steps 确认它是否被本会话写过。`,
        undo: null,
      };
    }
  }
  if (!rel && !token) {
    const rows: string[] = [];
    const sorted = [...picked.entries()].sort((x, y) => (y[1].ts || 0) - (x[1].ts || 0));
    for (const [p, info] of sorted) {
      const r = recoverRel(root, p);
      if (!r) continue;
      rows.push(`  ${r}  ${info.data.length} B  ${fmtLocalTime(info.ts)}`);
      if (rows.length >= 40) {
        rows.push("  …（只列最近 40 个）");
        break;
      }
    }
    if (!rows.length) return { text: "写后快照都在沙箱外，无法恢复。", undo: null };
    return {
      text: `可恢复的写后快照（${picked.size} 个文件，最多列 40 个）：\n${rows.join("\n")}\n\n`
        + "用 recover_file(path=...) 恢复单个文件；token=... 恢复某一步全部文件。", undo: null,
    };
  }
  const done: string[] = [];
  const skipped: string[] = [];
  const dryRows: string[] = [];
  const undoOps: Array<{ kind: "restore"; path: string; existed: boolean; data: Buffer }> = [];
  const sorted = [...picked.entries()].sort((x, y) => (x[1].ts || 0) - (y[1].ts || 0));
  for (const [p, info] of sorted) {
    const r = recoverRel(root, p);
    if (!r) {
      skipped.push(`${p}（沙箱外）`);
      continue;
    }
    const data = info.data;
    if (data.length >= SNAP_AFTER_MAX) {
      skipped.push(`${r}（快照达到 1MB 上限，可能被截断）`);
      continue;
    }
    let target: string;
    try {
      target = resolvePath(root, r);
    } catch (e) {
      skipped.push(`${r}（写入失败：${(e as Error).message}）`);
      continue;
    }
    if (existsSync(target)) {
      let cur: Buffer;
      try {
        cur = readFileSync(target);
      } catch (e) {
        skipped.push(`${r}（读现有文件失败：${(e as Error).message}）`);
        continue;
      }
      if (!cur.equals(data) && !force) {
        skipped.push(`${r}（已存在且不同，加 force=true）`);
        continue;
      }
    }
    if (dry) {
      dryRows.push(r);
      continue;
    }
    try {
      const parent = dirname(target);
      if (parent) mkdirSync(parent, { recursive: true });
      const existedBefore = existsSync(target);
      const beforeBuf = existedBefore ? readFileSync(target) : Buffer.alloc(0);
      writeFileSync(target, data);
      undoOps.push({ kind: "restore", path: target, existed: existedBefore, data: beforeBuf });
      done.push(r);
    } catch (e) {
      skipped.push(`${r}（写入失败：${(e as Error).message}）`);
    }
  }
  if (dry) {
    return { text: `将恢复 ${dryRows.length} 个文件：\n${dryRows.map((x) => "  " + x).join("\n")}`, undo: null };
  }
  if (undoOps.length) {
    try {
      registerUndo(sid, undoOps, "recover_file", String(root ?? ""), { _actor: "agent", _tool: "recover_file" });
    } catch {
      /* 变更登记旁路失败不影响恢复结果 */
    }
  }
  const lines: string[] = [];
  if (done.length) {
    lines.push(`已从写后快照恢复 ${done.length} 个文件：\n${done.map((x) => "  " + x).join("\n")}`);
  }
  if (skipped.length) {
    lines.push(`跳过 ${skipped.length} 个：\n${skipped.map((x) => "  " + x).join("\n")}`);
  }
  return { text: lines.length ? lines.join("\n\n") : "没有可恢复的文件。", undo: null };
}
/** 列出本次会话的写操作步骤（对齐 _t_list_steps）。 */
export function listStepsTool(root: unknown, args: unknown = {}, caps: unknown = {}): ToolResult {
  void args;
  const c = isDict(caps) ? caps : {};
  const sid = str(c["sid"]);
  const items = listUndoItems(sid);
  if (!items.length) return { text: "本次会话还没有可撤销的写操作。", undo: null };
  const limit = undoLimit();
  const limitText = limit > 0 ? String(limit) : "不限";
  const lines = [`本次会话的写操作步骤（${items.length} 个，最多保留 ${limitText}）：`];
  items.forEach((item, idx) => {
    const files: string[] = [];
    const missing: string[] = [];
    for (const op of item.ops) {
      if (!("path" in op) || !op.path) continue;
      try {
        files.push(relPath(root, op.path));
      } catch {
        /* ignore */
      }
      if ("after_existed" in op && op.after_existed && !existsSync(op.path)) missing.push(relPath(root, op.path));
    }
    const suffix = missing.length
      ? `  ⚠ 文件已丢失（用 recover_file 恢复）：${missing.slice(0, 3).join("、")}`
      : "";
    lines.push(`  ${idx + 1}. ${item.token}  ${(item.label || "写操作").padEnd(12)}  `
      + `${item.undone ? "已撤销" : "生效中"}  ${files.slice(0, 5).join("、") || "（无文件）"}${suffix}`);
  });
  lines.push("\n撤销：undo_step(token)；重做：redo_step(token)；文件丢失：recover_file(path=...)。");
  return { text: lines.join("\n"), undo: null };
}
/** 撤销一步写操作（对齐 _t_undo_step）。 */
export function undoStep(root: unknown, args: unknown, caps: unknown = {}): ToolResult {
  const a = isDict(args) ? args : {};
  const token = str(a["token"]).trim();
  if (!token) return { text: "请提供 token（先用 list_steps 查看）", undo: null };
  const c = isDict(caps) ? caps : {};
  const sid = str(c["sid"]);
  const item = listUndoItems(sid).find((it) => it.token === token);
  if (item) {
    const missing: string[] = [];
    for (const op of item.ops) {
      if (!("path" in op) || !op.path) continue;
      if ("after_existed" in op && op.after_existed && !existsSync(op.path)) missing.push(relPath(root, op.path));
    }
    if (missing.length) {
      return {
        text: `⚠ 这一步涉及的文件已经不在磁盘上：${missing.slice(0, 5).join("、")}。\n`
          + "undo_step 只能撤销、不能恢复写后内容；请改用 recover_file(path=...) 从写后快照恢复。", undo: null,
      };
    }
  }
  if (undoToken(token)) return { text: `已撤销 ${token}。`, undo: null };
  return { text: `撤销失败：${token} 不存在、已经撤销过，或超出保留条数。`, undo: null };
}
/** 重做一步已撤销的写操作（对齐 _t_redo_step）。 */
export function redoStep(root: unknown, args: unknown, caps: unknown = {}): ToolResult {
  void root;
  void caps;
  const a = isDict(args) ? args : {};
  const token = str(a["token"]).trim();
  if (!token) return { text: "请提供 token（先用 list_steps 查看）", undo: null };
  if (redoToken(token)) return { text: `已重做 ${token}。`, undo: null };
  return {
    text: `重做失败：${token} 不存在，或它没有被撤销过。`
      + "（删除 / 移动类操作没有写后快照，无法重做）", undo: null,
  };
}
