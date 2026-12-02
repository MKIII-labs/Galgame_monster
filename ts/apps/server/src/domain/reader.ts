/**
 * 沉浸式阅读：PDF / Word / PPT 解析 + 全文查找 + 原始字节。
 *
 * 与 Python 的差异：
 * - PDF 用 `unpdf`（纯 JS 的 pdf.js）取 text items，按 y 聚行、按字号/行距合并段落；
 *   没有 pdfium 的图表 / 双栏版面重建，block 统一是段落（带 rect 供版式导出定位）。
 * - Word / PPT 走 docparse 抽文本，按「每 10 段一页」伪分页，没有原页坐标。
 * - 缓存写到 data/reader/<key>/ts-blocks-v1.json，与 Python 的缓存文件互不覆盖。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { DATA_DIR } from "@gm/shared";
import { extractTextItems, getDocumentProxy, renderPageAsImage } from "unpdf";
import { resolvePath, SandboxError } from "./agent/sandbox.ts";
import { getApiConf, loadConfig } from "./config.ts";
import { extract as extractDocText } from "./docparse.ts";
import { quickChat } from "./llm/quick.ts";

type Dict = Record<string, unknown>;

// 2：块结构新增 rect / lines / parts（版式导出依赖），旧缓存自动失效
// 3：新增 formula 块（latex）与行内公式占位（math / ttext），旧缓存自动失效
export const TS_SCHEMA_VERSION = 3;
export const MAX_PARSE_PAGES = 1000;
export const MAX_FILE_MB = 200;
export const RICH_DOC_EXT = new Set([".pdf", ".docx", ".pptx"]);
/** Word / PPT 的伪分页：每 10 段一页，只用于目录跳转与进度。 */
export const DOC_PARAGRAPHS_PER_PAGE = 10;
/** Word / PPT 没有原页坐标，版面只能降级成段落流。 */
export const DOC_LAYOUT_WARN = "Word / PPT 没有原页坐标，版面已降级为段落流（图表与原始版式不还原）";

export class ReaderError extends Error {}

function intOf(v: unknown, fb = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fb;
}

/** 沙箱内可阅读文档的绝对路径。只允许读，且必须真的是文件。 */
export function resolveDoc(sandbox: unknown, relIn: unknown): string {
  let abs: string;
  try {
    abs = resolvePath(sandbox, relIn, true, true);
  } catch (e) {
    const msg = e instanceof SandboxError ? e.message : (e as Error).message;
    throw new ReaderError(msg);
  }
  let isDir = false;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    isDir = false;
  }
  if (isDir) throw new ReaderError("这是目录，不是文件");
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new ReaderError("文件不存在：" + String(relIn ?? ""));
  }
  if (!RICH_DOC_EXT.has(extname(abs).toLowerCase())) {
    throw new ReaderError("只能打开 PDF / Word / PPT 文件");
  }
  const size = statSync(abs).size;
  if (size > MAX_FILE_MB * 1024 * 1024) {
    throw new ReaderError(`文件过大（${(size / 1048576).toFixed(1)} MB），暂不支持阅读`);
  }
  return abs;
}

export function readPdfBytes(sandbox: unknown, rel: unknown): Uint8Array {
  return readFileSync(resolveDoc(sandbox, rel));
}

/** doc_id 与 Python 一致：绝对路径 + size + mtime（文件一变就自动失效）。 */
export function docKey(absPath: string): string {
  let size = 0;
  let mtime = 0;
  try {
    const st = statSync(absPath);
    size = st.size;
    mtime = Math.trunc(st.mtimeMs / 1000);
  } catch {
    size = 0;
    mtime = 0;
  }
  return createHash("sha1").update(`${resolve(absPath)}|${size}|${mtime}`, "utf8")
    .digest("hex").slice(0, 16);
}

export const GLOSSARY_VERSION = 1;

export function glossaryPath(absPath: string, lang: string): string {
  const model = (String(loadConfig()["chat_model"] ?? "").trim()) || "chat";
  const safe = `${lang}_${model}`.replace(/[^0-9A-Za-z._-]+/g, "_").slice(0, 60);
  return join(DATA_DIR, "reader", docKey(absPath), `glossary_${safe}.json`);
}

function readJsonFile(path: string): Dict {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? v as Dict : {};
  } catch {
    return {};
  }
}

export function loadGlossary(absPath: string, lang: string): Dict {
  const data = readJsonFile(glossaryPath(absPath, lang));
  return {
    ...data,
    terms: Array.isArray(data["terms"]) ? data["terms"] : [],
    title: String(data["title"] ?? ""),
  };
}

/** 保存人工编辑后的术语表。 */
export function saveGlossary(absPath: string, lang: string, terms: unknown): Dict {
  const model = (String(loadConfig()["chat_model"] ?? "").trim()) || "chat";
  const fp = glossaryPath(absPath, lang);
  const cur = readJsonFile(fp);
  const clean: Dict[] = [];
  const seen = new Set<string>();
  for (const it of Array.isArray(terms) ? terms : []) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
    const src = String((it as Dict)["src"] ?? "").trim();
    const dst = String((it as Dict)["dst"] ?? "").trim();
    if (!src || !dst || seen.has(src.toLowerCase())) continue;
    seen.add(src.toLowerCase());
    clean.push({ src: src.slice(0, 80), dst: dst.slice(0, 80) });
    if (clean.length >= 80) break;
  }
  const data = {
    ...cur,
    version: GLOSSARY_VERSION, lang, model, terms: clean, at: Date.now() / 1000,
  };
  try {
    mkdirSync(join(DATA_DIR, "reader", docKey(absPath)), { recursive: true });
    writeFileSync(fp, JSON.stringify(data), "utf8");
  } catch {
    /* 写失败不throw，接口仍返回内存结果 */
  }
  return data;
}

function cachePath(key: string): string {
  return join(DATA_DIR, "reader", key, "ts-blocks-v1.json");
}

/** 读解析缓存；版本或文件类型不匹配一律视为没有缓存。 */
function readBlocksCache(key: string, fileType: string): Dict | null {
  try {
    const cached = JSON.parse(readFileSync(cachePath(key), "utf8")) as Dict;
    if (cached && cached["version"] === TS_SCHEMA_VERSION
      && cached["file_type"] === fileType) {
      return cached;
    }
  } catch {
    /* 无缓存 / 缓存坏了就重解析 */
  }
  return null;
}

function writeBlocksCache(key: string, meta: Dict): void {
  try {
    mkdirSync(join(DATA_DIR, "reader", key), { recursive: true });
    writeFileSync(cachePath(key), JSON.stringify(meta), "utf8");
  } catch {
    /* 缓存写失败不影响阅读 */
  }
}

// ---------------------------------------------------------------- 公式识别

/**
 * 公式块与 reader_export 对齐：`kind: "formula"` + `latex`，
 * 另保留原文 `text` 与版式坐标 `rect`（没有原页坐标时允许缺省，如 Word / PPT）。
 */
const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const LATEX_ENV_RE = /\\begin\s*\{[^{}]+\}|\\end\s*\{[^{}]+\}/;
const LATEX_CMD_RE = /\\frac\s*\{|\\sqrt\s*[\[{]|\\sum|\\prod|\\int|\\lim|\\left|\\right|\\mathrm\s*\{|\\mathbf\s*\{/;
const PROSE_WORD_RE = /[A-Za-z]{3,}/g;
/** 行内公式：$$…$$ / \(…\) / $…$（整段公式由 blockLatexOf 先处理）。 */
const INLINE_MATH_RE = /\$\$([^$\n]+)\$\$|\\\(([^$\n]+)\\\)|(?<!\\)\$([^$\n]+)\$/g;

/** 去掉定界符后是否像数学公式：不能有中文，且要有数学信号或整体是一个 token。 */
function mathy(latex: string): boolean {
  if (!latex || CJK_RE.test(latex)) return false;
  return /[=^_\\{}<>+\-*/]|\\[A-Za-z]+/.test(latex) || !/\s/.test(latex);
}

/** 整段就是公式时返回去掉定界符的 LaTeX，否则 null。 */
function blockLatexOf(text: string): string | null {
  const t = String(text ?? "").trim();
  if (!t || t.length > 800) return null;
  const block = /^\$\$([\s\S]+)\$\$$/.exec(t) || /^\\\[([\s\S]+)\\\]$/.exec(t);
  if (block) {
    const latex = cleanLatex(block[1]);
    return latex && mathy(latex) ? latex : null;
  }
  if (!t.includes("$$")) {
    const inline = /^\$([^$\n]+)\$$/.exec(t) || /^\\\(([^$\n]+)\\\)$/.exec(t);
    if (inline) {
      const latex = cleanLatex(inline[1]);
      return latex && mathy(latex) ? latex : null;
    }
  }
  // 裸 LaTeX：含环境 / 分式 / 根号等命令，且没有中文、没有正常英文句子
  if (CJK_RE.test(t)) return null;
  if (!LATEX_ENV_RE.test(t) && !LATEX_CMD_RE.test(t)) return null;
  // 命令名（\begin / \end …）不算正文单词，去掉后还剩大段英文才判正文
  const prose = t.replace(/\\[A-Za-z]+/g, " ");
  if (Array.from(prose.matchAll(PROSE_WORD_RE)).length > 3) return null;
  if (/[。！？；]/.test(t)) return null;
  const latex = cleanLatex(t);
  return latex && mathy(latex) ? latex : null;
}

/** 段落里的行内公式换成 ⟦F1⟧ 占位（值存 LaTeX），与 reader_export 的 math / restoreInline 对齐。 */
function protectInlineMath(text: string): { text: string; math: Dict } {
  const math: Dict = {};
  let n = 0;
  const out = String(text ?? "").replace(
    INLINE_MATH_RE,
    (whole: string, block?: string, paren?: string, dollar?: string) => {
      const latex = cleanLatex(block ?? paren ?? dollar ?? "");
      if (!latex || !mathy(latex)) return whole;
      n += 1;
      if (n > 200) return whole;
      const key = `F${n}`;
      math[key] = latex;
      return `⟦${key}⟧`;
    },
  );
  return { text: out, math };
}

/** 给块补公式信息：整段公式 → formula 块；含行内公式 → ttext 占位 + math 表。 */
function annotateFormula(block: Dict, text: string): void {
  const latex = blockLatexOf(text);
  if (latex) {
    block["kind"] = "formula";
    block["latex"] = latex;
    block["text"] = String(text ?? "").trim();
    block["math"] = {};
    delete block["level"];
    return;
  }
  if (!/[\\$]/.test(text)) return;
  const { text: ttext, math } = protectInlineMath(text);
  if (Object.keys(math).length) {
    block["ttext"] = ttext;
    block["math"] = math;
  }
}

// ---------------------------------------------------------------- 版面重建

interface TextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize?: number;
  hasEOL?: boolean;
}

interface Line {
  y: number;
  size: number;
  lastX: number;
  text: string;
  x0: number;
  x1: number;
  top: number;
  bottom: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 一页的 text items → 段落块（按 y 聚行、按字号/行距合并）。
 * 同时记录 rect（左上角原点，点单位），供版式还原导出定位；lines 是视觉行数。
 */
function pageBlocks(items: TextItem[], pageNo: number, pageH: number): Dict[] {
  const sorted = items
    .filter((it) => it && typeof it.str === "string")
    .sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const lines: Line[] = [];
  for (const it of sorted) {
    const size = it.fontSize && it.fontSize > 0 ? it.fontSize : (it.height || 10);
    const x0 = it.x;
    const x1 = it.x + it.width;
    // unpdf 的 y 是基线、原点在左下；转成左上角原点的 top / bottom
    const bottom = pageH - it.y;
    const top = bottom - (it.height > 0 ? it.height : size);
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= Math.max(2, size * 0.5)) {
      const gap = it.x - last.lastX;
      let piece = it.str;
      if (last.text && gap > Math.max(1, size * 0.2)
        && !/\s$/.test(last.text) && !/^\s/.test(piece)) {
        piece = " " + piece;
      }
      last.text += piece;
      last.lastX = x1;
      last.size = Math.max(last.size, size);
      last.x0 = Math.min(last.x0, x0);
      last.x1 = Math.max(last.x1, x1);
      last.top = Math.min(last.top, top);
      last.bottom = Math.max(last.bottom, bottom);
    } else {
      lines.push({ y: it.y, size, lastX: x1, text: it.str, x0, x1, top, bottom });
    }
  }

  const blocks: Dict[] = [];
  interface Cur {
    text: string[];
    size: number;
    lastY: number;
    rows: number;
    x0: number;
    x1: number;
    top: number;
    bottom: number;
  }
  let cur: Cur | null = null;
  let idx = 0;
  const flush = (): void => {
    if (!cur) return;
    const text = cur.text.join("\n").trim();
    if (text) {
      idx += 1;
      const rect = [round2(cur.x0), round2(cur.top), round2(cur.x1), round2(cur.bottom)];
      const block: Dict = {
        id: `p${pageNo}b${idx}`, page: pageNo, kind: "paragraph",
        text, size: round1(cur.size), lines: cur.rows, col: 0,
        rect, parts: [{ page: pageNo, rect }],
      };
      annotateFormula(block, text);
      blocks.push(block);
    }
    cur = null;
  };
  for (const ln of lines) {
    const text = ln.text.trim();
    if (!text) continue;
    if (cur && Math.abs(ln.size - cur.size) <= 1 && cur.lastY - ln.y <= cur.size * 1.9) {
      cur.text.push(text);
      cur.lastY = ln.y;
      cur.rows += 1;
      cur.x0 = Math.min(cur.x0, ln.x0);
      cur.x1 = Math.max(cur.x1, ln.x1);
      cur.top = Math.min(cur.top, ln.top);
      cur.bottom = Math.max(cur.bottom, ln.bottom);
    } else {
      flush();
      cur = {
        text: [text], size: ln.size, lastY: ln.y, rows: 1,
        x0: ln.x0, x1: ln.x1, top: ln.top, bottom: ln.bottom,
      };
    }
  }
  flush();
  return blocks;
}

/**
 * 标题识别（PDF）：相对整页正文字号判断，编号章节允许与正文同号。
 * 只在字号明显更大且不像正文句子时升级，避免把普通短段判成标题。
 */
function markHeadings(blocks: Dict[]): void {
  const sizes = blocks
    .filter((b) => String(b["text"] ?? "").trim())
    .map((b) => Number(b["size"]) || 0)
    .sort((a, b) => a - b);
  if (!sizes.length) return;
  const base = sizes[Math.max(0, Math.floor(sizes.length * 0.3))] || 10;
  const numbered = /^\d+(?:\.\d+)*\.?\s+[A-Z]/;
  for (const b of blocks) {
    if (b["kind"] !== "paragraph") continue;
    const text = String(b["text"] ?? "").trim();
    const size = Number(b["size"]) || 0;
    if (!text || Array.from(text).length > 80) continue;
    if (!/[A-Za-z\u3400-\u9fff]/.test(text)) continue;
    if (/[。.!?！？;；,，:：]$/.test(text)) continue;
    if (/[=∈∉⊂⊆∪∩→←↔⇒⇐∼⊤∂√∑∏∫]/.test(text)) continue;
    if (/@|https?:\/\//.test(text)) continue;
    if (size < base * 1.18 && !numbered.test(text)) continue;
    b["kind"] = "heading";
    b["level"] = size >= base * 1.45 ? 1 : 2;
  }
}

interface PageLike {
  getViewport(opts: { scale: number }): { width: number; height: number };
}

/** 解析整份 PDF，返回 {version,key,name,pages,blocks,scan_pages,...}。 */
export async function parsePdf(
  absPath: string,
  force = false,
  relName = "",
): Promise<Dict> {
  const key = docKey(absPath);
  if (!force) {
    const cached = readBlocksCache(key, "pdf");
    if (cached) return cached;
  }
  const data = readFileSync(absPath);
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    pdf = await getDocumentProxy(new Uint8Array(data));
  } catch (e) {
    throw new ReaderError(`打不开这个 PDF：${(e as Error).message}`);
  }
  const blocks: Dict[] = [];
  const sizes: number[][] = [];
  const scanPages: number[] = [];
  try {
    const { totalPages, items } = await extractTextItems(pdf);
    const n = Math.min(totalPages, MAX_PARSE_PAGES);
    for (let i = 0; i < n; i += 1) {
      let pageH = 842;
      try {
        const page = await (pdf as unknown as { getPage(n: number): Promise<PageLike> })
          .getPage(i + 1);
        const vp = page.getViewport({ scale: 1 });
        pageH = vp.height || pageH;
        sizes.push([round1(vp.width), round1(vp.height)]);
      } catch {
        sizes.push([0, 0]);
      }
      const got = pageBlocks((items[i] ?? []) as TextItem[], i + 1, pageH);
      if (!got.length) scanPages.push(i + 1);
      blocks.push(...got);
    }
    markHeadings(blocks);
    const meta: Dict = {
      version: TS_SCHEMA_VERSION,
      key,
      name: relName ? basename(relName) : basename(absPath),
      pages: totalPages,
      parsed_pages: n,
      sizes,
      scan_pages: scanPages,
      filtered: 0,
      blocks,
      file_type: "pdf",
    };
    if (scanPages.length && scanPages.length === n) {
      meta["warn"] = "这份 PDF 没有可提取的文本层（可能是扫描件），阅读流为空";
    }
    writeBlocksCache(key, meta);
    return meta;
  } finally {
    try {
      await (pdf as unknown as { destroy(): Promise<void> }).destroy();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- Word / PPT

/**
 * 把 docx / pptx 抽成阅读流块（没有原页图像，纯文本重排）。
 *
 * 复用 PDF 阅读流的块结构，翻译 / 划词提问 / 批注都不用改；
 * 页号是「每 10 段一页」的伪分页，只用于目录跳转与进度显示。
 */
export async function parseDoc(
  absPath: string,
  force = false,
  relName = "",
): Promise<Dict> {
  const ext = extname(absPath).toLowerCase();
  const fileType = ext.replace(/^\./, "");
  if (fileType !== "docx" && fileType !== "pptx") {
    throw new ReaderError("只能解析 Word / PPT 文档");
  }
  const key = docKey(absPath);
  if (!force) {
    const cached = readBlocksCache(key, fileType);
    if (cached) return cached;
  }
  let raw: Uint8Array;
  try {
    raw = readFileSync(absPath);
  } catch (e) {
    throw new ReaderError(`读取失败：${(e as Error).message}`);
  }
  const name = relName ? basename(relName) : basename(absPath);
  const { text, warn } = await extractDocText(name, raw);
  if (!text) {
    throw new ReaderError(`这个文档没提取到文本：${warn || "可能全是图片"}`);
  }
  // 先按空行分段；段数太少说明是逐行文本，再退回按行切
  let paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (paras.length < 3) {
    paras = text.split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
  }
  const blocks: Dict[] = paras.map((para, i) => {
    const page = Math.floor(i / DOC_PARAGRAPHS_PER_PAGE) + 1;
    const head = Array.from(para).length <= 70
      && !/[。.:：;；,，]$/.test(para);
    const bid = "d" + createHash("sha1")
      .update(`${i}|${para.slice(0, 60)}`, "utf8").digest("hex").slice(0, 10);
    const block: Dict = {
      id: bid, page, kind: head ? "heading" : "text", col: 0,
      rect: [], text: para, ttext: para, size: head ? 15 : 12,
      level: head ? 2 : undefined, math: {}, parts: [],
    };
    // 公式块没有原页坐标（rect 缺省），导出侧会直接用 latex
    annotateFormula(block, para);
    return block;
  });
  const pages = blocks.length ? Number(blocks[blocks.length - 1]["page"]) : 1;
  const meta: Dict = {
    version: TS_SCHEMA_VERSION, key, name, pages, parsed_pages: pages,
    sizes: Array.from({ length: pages }, () => [595, 842]),
    scan_pages: [], filtered: 0, blocks, file_type: fileType,
    warn: warn ? `${DOC_LAYOUT_WARN}；${warn}` : DOC_LAYOUT_WARN,
  };
  writeBlocksCache(key, meta);
  return meta;
}

/** 按扩展名选择解析器：PDF 走版面重建，docx / pptx 走纯文本阅读流。 */
export async function parseDocument(
  absPath: string,
  force = false,
  relName = "",
): Promise<Dict> {
  const ext = extname(absPath).toLowerCase();
  if (ext === ".pdf") return parsePdf(absPath, force, relName);
  if (ext === ".docx" || ext === ".pptx") return parseDoc(absPath, force, relName);
  throw new ReaderError("只能打开 PDF / Word / PPT 文件");
}

// ---------------------------------------------------------------- 全文查找

const SEARCH_SKIP_RE = /[\s\u200b-\u200d\ufeff\u00ad]/u;

function searchNorm(s: unknown): string {
  let out = "";
  for (const ch of Array.from(String(s ?? ""))) {
    if (SEARCH_SKIP_RE.test(ch)) continue;
    out += ch.toLowerCase();
  }
  return out;
}

/** 归一化命中后把位置映射回原文。 */
function spanInText(text: string, needle: string): [number, number] | null {
  const chars: string[] = [];
  const idx: number[] = [];
  const arr = Array.from(text);
  for (let i = 0; i < arr.length; i += 1) {
    const ch = arr[i];
    if (SEARCH_SKIP_RE.test(ch)) continue;
    for (const c of Array.from(ch.toLowerCase())) {
      chars.push(c);
      idx.push(i);
    }
  }
  const pos = chars.join("").indexOf(needle);
  if (pos < 0) return null;
  return [idx[pos], idx[pos + needle.length - 1] + 1];
}

/** 在已解析的 blocks 里查子串；返回 {items,total,truncated}。 */
export function searchBlocks(
  meta: Dict,
  q: unknown,
  limit = 200,
  perPage = 20,
): Dict {
  const rows: Array<{ page: number; bid: string; text: string; norm: string }> = [];
  for (const b of (Array.isArray(meta["blocks"]) ? meta["blocks"] as Dict[] : [])) {
    if (b["kind"] === "figure") continue;
    const text = String(b["text"] ?? "");
    if (!text) continue;
    rows.push({
      page: intOf(b["page"], 0), bid: String(b["id"] ?? ""),
      text, norm: searchNorm(text),
    });
  }
  const needle = searchNorm(q);
  if (!needle) return { items: [], total: 0, truncated: false };

  const items: Dict[] = [];
  const per: Record<number, number> = {};
  let total = 0;
  for (const row of rows) {
    if (!row.norm.includes(needle)) continue;
    total += 1;
    if (items.length >= limit || (per[row.page] ?? 0) >= perPage) continue;
    const span = spanInText(row.text, needle);
    if (!span) continue;
    const [s, e] = span;
    const left = Math.max(0, s - 30);
    const right = Math.min(row.text.length, e + 30);
    const snippet = (left > 0 ? "…" : "")
      + row.text.slice(left, right).replace(/\n/g, " ")
      + (right < row.text.length ? "…" : "");
    per[row.page] = (per[row.page] ?? 0) + 1;
    items.push({
      page: row.page, block_id: row.bid,
      quote: row.text.slice(s, e), snippet,
    });
  }
  return { items, total, truncated: total > items.length };
}

// ---------------------------------------------------------------- 裁图 / 公式识别

export const CROP_SCALE = 3.0;
export const CROP_VERSION = 3;
export const FORMULA_VERSION = 3;

const FORMULA_PROMPT = "这是一篇学术论文里的一块数学公式截图（可能是一行，也可能是多行公式组）。"
  + "请只输出它的 LaTeX 源码，不要 $、不要代码块、不要解释。"
  + "多行公式用 \\begin{aligned} … \\end{aligned} 保持原来的换行与对齐；"
  + "保留上下标、分式、根号、集合、求和、箭头等符号；公式末尾的编号如 (2) 可以省略。"
  + "注意：向下取整是 \\lfloor … \\rfloor，不要写成 b√nc 之类的近似；"
  + "不要臆造命令或符号，看不清的地方宁可保守输出也不要用占位符；"
  + "如果图中不是数学公式，只输出 NOT_FORMULA。";

function rectOf(raw: unknown): number[] | null {
  const vals = (Array.isArray(raw) ? raw : []).map(Number);
  if (vals.length !== 4 || vals.some((v) => !Number.isFinite(v))) return null;
  return vals;
}

/** 按 PDF 坐标（左上角原点的点单位）裁一块图。 */
export async function cropPng(
  absPath: string,
  pageNo: number,
  rect: unknown,
  scale = CROP_SCALE,
): Promise<Uint8Array> {
  const vals = rectOf(rect);
  if (!vals) throw new ReaderError("参数不对");
  if (!Number.isFinite(pageNo) || pageNo < 1) throw new ReaderError("参数不对");
  const dir = join(DATA_DIR, "reader", docKey(absPath), "crops");
  const key = createHash("sha1")
    .update(`${CROP_VERSION}|${pageNo}|${JSON.stringify(vals)}|${scale}`, "utf8")
    .digest("hex").slice(0, 20);
  const fp = join(dir, key + ".png");
  if (existsSync(fp)) return readFileSync(fp);

  let png: Uint8Array;
  try {
    png = await renderPageAsImage(new Uint8Array(readFileSync(absPath)), pageNo, {
      scale, format: "png",
      canvasImport: () => import("@napi-rs/canvas"),
    });
  } catch (e) {
    throw new ReaderError(`渲染页面失败：${(e as Error).message}`);
  }
  const img = await loadImage(Buffer.from(png));
  const [x0, y0, x1, y1] = vals;
  const pad = 4.0;
  const left = Math.max(0, Math.round((x0 - pad) * scale));
  const top = Math.max(0, Math.round((y0 - pad) * scale));
  const right = Math.min(img.width, Math.round((x1 + pad) * scale));
  const bottom = Math.min(img.height, Math.round((y1 + pad) * scale));
  if (right - left < 8 || bottom - top < 8) throw new ReaderError("裁图区域太小");
  const canvas = createCanvas(right - left, bottom - top);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, -left, -top);
  const out = canvas.toBuffer("image/png");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(fp, out);
  } catch {
    /* 裁图缓存写失败不影响返回 */
  }
  return out;
}

function cleanLatex(text: unknown): string {
  let t = String(text ?? "").trim();
  t = t.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  t = t.replace(/^\$+|\$+$/g, "").trim();
  t = t.replace(/^\s*(?:LaTeX|latex|公式)\s*[:：]\s*/, "");
  t = t.replace(/^\\\[|\\\]$/g, "").trim();
  return t.replace(/\n/g, " ").trim();
}

/** 公式识别结果的硬校验：括号 / 环境必须成对，且不能混入中文说明。 */
function latexSane(t: string): boolean {
  if (!t || t.length > 800) return false;
  if (/[\u3400-\u9fff]/.test(t)) return false;
  let depth = 0;
  const chars = Array.from(t);
  for (let i = 0; i < chars.length; i += 1) {
    if (i && chars[i - 1] === "\\") continue;
    if (chars[i] === "{") depth += 1;
    else if (chars[i] === "}") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  if (depth) return false;
  const begins = Array.from(t.matchAll(/\\begin\s*\{([^{}]+)\}/g)).map((m) => m[1]).sort();
  const ends = Array.from(t.matchAll(/\\end\s*\{([^{}]+)\}/g)).map((m) => m[1]).sort();
  return JSON.stringify(begins) === JSON.stringify(ends);
}

export function formulaAiAvailable(): boolean {
  try {
    return Boolean(getApiConf("chat")[0]);
  } catch {
    return false;
  }
}

/** 把一行公式的裁图交给视觉模型转成 LaTeX（结果按文档 + 坐标缓存）。 */
export async function recognizeFormula(
  absPath: string,
  pageNo: number,
  rect: unknown,
): Promise<string> {
  const vals = rectOf(rect);
  if (!vals || pageNo < 1) throw new ReaderError("参数不合法");
  const dir = join(DATA_DIR, "reader", docKey(absPath), "formulas");
  const key = createHash("sha1")
    .update(`${FORMULA_VERSION}|${pageNo}|${JSON.stringify(vals)}`, "utf8")
    .digest("hex").slice(0, 20);
  const fp = join(dir, key + ".json");
  if (existsSync(fp)) {
    const data = readJsonFile(fp);
    if (String(data["latex"] ?? "").trim()) return String(data["latex"]);
  }
  if (!formulaAiAvailable()) {
    throw new ReaderError("没有配置可用的视觉/聊天模型，无法识别公式");
  }
  const png = await cropPng(absPath, pageNo, vals);
  const dataUrl = "data:image/png;base64," + Buffer.from(png).toString("base64");
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  let raw = "";
  try {
    raw = await quickChat({
      apiKey, apiUrl, apiModel, source: "reader", maxTokens: 1200,
      useLight: false, timeoutSec: 90,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: FORMULA_PROMPT },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      }],
    });
  } catch (e) {
    throw new ReaderError(`公式识别失败：${(e as Error).message}`);
  }
  const latex = cleanLatex(raw);
  if (!latex || /^(?:NOT_FORMULA|❌|⚠️)/i.test(latex)) {
    throw new ReaderError("这行不是可识别的公式");
  }
  if (latex.length > 800) throw new ReaderError("公式识别结果过长");
  if (!latexSane(latex)) throw new ReaderError("公式识别结果不完整（LaTeX 括号/环境不配对）");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(fp, JSON.stringify({ latex }), "utf8");
  } catch {
    /* 缓存写失败不影响识别结果 */
  }
  return latex;
}
