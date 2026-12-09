/**
 * 简历上传的文档解析：只抽文本，不落盘。
 * 对齐 app/docparse.py 的 extract()（本期只覆盖简历会用到的 txt / md / docx / pdf）：
 * - 纯文本：utf-8 严格解码 → gb18030 → big5 → utf-8 容错
 * - docx：fflate 解 zip，取 word/document.xml，段落 </w:p> 当换行
 * - pdf：unpdf 抽文本层；没有文本层（扫描件）给出明确提示
 * - 旧版 Office / 二进制：明确拒绝
 */
import { Buffer } from "node:buffer";
import { extname } from "node:path";
import { unzipSync } from "fflate";
import iconv from "iconv-lite";
import { extractText } from "unpdf";

export interface ExtractResult {
  /** null 表示不支持 / 解析失败，具体原因看 warn */
  text: string | null;
  warn: string;
}

/** 扫描件逐页 OCR 回调：返回 [正文, 警告, 成功页数]。 */
export type PdfOcr = (raw: Uint8Array) => Promise<[string, string, number]>;

const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".tex", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml",
  ".log", ".ini", ".conf", ".env", ".html", ".htm", ".xml", ".css", ".js", ".mjs",
  ".ts", ".tsx", ".jsx", ".py", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".go",
  ".rs", ".rb", ".php", ".sh", ".bat", ".ps1", ".sql", ".lua", ".kt", ".swift",
]);

const LEGACY_OFFICE_EXT = new Set([".doc", ".xls", ".ppt"]);

const AUDIO_EXT = new Set([
  ".mp3", ".wav", ".ogg", ".oga", ".flac", ".m4a", ".aac", ".wma",
  ".amr", ".opus", ".aiff", ".aif", ".ape",
]);
const VIDEO_EXT = new Set([
  ".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".flv", ".wmv",
  ".mpeg", ".mpg", ".3gp", ".ogv", ".rmvb", ".rm",
]);
const MEDIA_EXT = new Set([...AUDIO_EXT, ...VIDEO_EXT]);

const MAX_CSV_ROWS = 200;
const MAX_CSV_COLS = 20;

function decodeText(raw: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    /* 不是合法 utf-8，继续猜中文编码 */
  }
  for (const enc of ["gb18030", "big5"]) {
    try {
      return iconv.decode(Buffer.from(raw), enc);
    } catch {
      /* 换下一个编码 */
    }
  }
  return new TextDecoder("utf-8").decode(raw);
}

function isSane(ch: string): boolean {
  const o = ch.codePointAt(0) ?? 0;
  return (o >= 0x20 && o < 0x7f) || o === 9 || o === 10 || o === 13
    || (o >= 0x4e00 && o <= 0x9fff) || (o >= 0x3000 && o <= 0x303f)
    || (o >= 0xff00 && o <= 0xffef) || (o >= 0x3040 && o <= 0x30ff)
    || (o >= 0xac00 && o <= 0xd7af);
}

function saneRatio(text: string, n = 1500): number {
  const head = Array.from(text.slice(0, n));
  if (!head.length) return 1;
  return head.filter(isSane).length / head.length;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function docxText(raw: Uint8Array): string {
  const files = unzipSync(raw);
  const names = Object.keys(files);
  const out: string[] = [];
  for (const name of ["word/document.xml", "word/header1.xml", "word/footer1.xml"]) {
    if (!names.includes(name)) continue;
    let xml = new TextDecoder("utf-8").decode(files[name]);
    xml = xml.replace(/<\/w:p>/g, "\n")
      .replace(/<w:tab[^>]*\/>/g, "\t")
      .replace(/<w:br[^>]*\/>/g, "\n")
      .replace(/<[^>]+>/g, "");
    out.push(xml);
  }
  return out.join("\n");
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

/** xlsx：共享字符串表 + 各工作表，按行输出制表符分隔的文本。 */
function xlsxText(raw: Uint8Array): string {
  const files = unzipSync(raw);
  const names = Object.keys(files);
  const shared: string[] = [];
  if (names.includes("xl/sharedStrings.xml")) {
    const sx = utf8(files["xl/sharedStrings.xml"]);
    for (const si of sx.matchAll(/<si>(.*?)<\/si>/gs)) {
      const text = Array.from(si[1].matchAll(/<t[^>]*>(.*?)<\/t>/gs))
        .map((m) => m[1]).join("");
      shared.push(text);
    }
  }
  const sheets = names
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0)
      - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0));
  const out: string[] = [];
  sheets.forEach((sn, i) => {
    const sx = utf8(files[sn]);
    out.push(`### 工作表 ${i + 1}`);
    for (const row of sx.matchAll(/<row[^>]*>(.*?)<\/row>/gs)) {
      const cells: string[] = [];
      for (const c of row[1].matchAll(/<c\b[^>]*?(?:\/>|>.*?<\/c>)/gs)) {
        const tag = c[0];
        const t = /t="([^"]+)"/.exec(tag);
        const v = /<v>(.*?)<\/v>/s.exec(tag);
        if (!v) {
          const inline = /<is>.*?<t[^>]*>(.*?)<\/t>/s.exec(tag);
          cells.push(inline ? inline[1] : "");
          continue;
        }
        let val = v[1];
        if (t && t[1] === "s") {
          const idx = Number(val);
          if (Number.isInteger(idx) && shared[idx] !== undefined) val = shared[idx];
        }
        cells.push(val);
      }
      out.push(cells.join("\t"));
    }
  });
  return out.join("\n");
}

/** pptx：每页是 ppt/slides/slideN.xml，正文在 <a:t> 里。 */
function pptxText(raw: Uint8Array): string {
  const files = unzipSync(raw);
  const slides: Array<[number, string]> = [];
  for (const n of Object.keys(files)) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(n);
    if (m) slides.push([Number(m[1]), n]);
  }
  slides.sort((a, b) => a[0] - b[0]);
  if (!slides.length) return "";
  const out: string[] = [];
  let hasText = false;
  for (const [idx, name] of slides) {
    const xml = utf8(files[name]);
    const texts = Array.from(xml.matchAll(/<a:t[^>]*>(.*?)<\/a:t>/gs))
      .map((m) => unescapeXml(m[1]).trim()).filter(Boolean);
    if (texts.length) hasText = true;
    out.push(`### 幻灯片 ${idx}\n${texts.join("\n") || "（本页无文本）"}`);
  }
  // 整份都是图片 / 空页时返回空串，让 extract 给出「没有可提取的文本」
  return hasText ? out.join("\n\n") : "";
}

function parseCsvRows(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === delim) {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

/** csv / tsv：解析成 Markdown 表格，限制行列避免一次塞满上下文。 */
function csvTable(raw: Uint8Array, ext: string): ExtractResult {
  const text = decodeText(raw);
  const delim = ext === ".tsv" ? "\t" : ",";
  let rows: string[][];
  try {
    rows = parseCsvRows(text, delim);
  } catch (e) {
    return { text: null, warn: `表格解析失败：${(e as Error).message}` };
  }
  rows = rows.filter((r) => r.some((c) => String(c).trim()));
  if (!rows.length) return { text: null, warn: "表格是空的" };
  const totalRows = rows.length;
  const totalCols = Math.max(...rows.map((r) => r.length));
  const head = rows[0].slice(0, MAX_CSV_COLS);
  const body = rows.slice(1, MAX_CSV_ROWS + 1);
  let warn = "";
  if (totalRows > MAX_CSV_ROWS + 1 || totalCols > MAX_CSV_COLS) {
    warn = `表格共 ${totalRows} 行 × ${totalCols} 列，只显示了前 `
      + `${Math.min(body.length, MAX_CSV_ROWS)} 行、前 ${head.length} 列。`;
  }
  const cell = (x: string): string => String(x ?? "").replace(/\|/g, "\\|")
    .replace(/\n/g, " ").trim();
  const lines = [
    "| " + head.map(cell).join(" | ") + " |",
    "| " + head.map(() => "---").join(" | ") + " |",
  ];
  for (const r of body) {
    const cells = r.slice(0, head.length).map(cell);
    while (cells.length < head.length) cells.push("");
    lines.push("| " + cells.join(" | ") + " |");
  }
  if (warn) lines.unshift("（" + warn + "）\n");
  return { text: lines.join("\n"), warn };
}

async function pdfText(raw: Uint8Array, ocr?: PdfOcr): Promise<ExtractResult> {
  try {
    const { totalPages, text } = await extractText(new Uint8Array(raw), { mergePages: true });
    const joined = String(text ?? "").trim();
    if (joined.length < Math.max(1, totalPages) * 5) {
      if (ocr) {
        const [otext, owarn, ok] = await ocr(raw);
        if (ok && otext) return { text: otext, warn: owarn };
        return { text: null, warn: owarn || "该 PDF 没有可提取的文本层（可能是扫描件）。" };
      }
      return {
        text: null,
        warn: "该 PDF 没有可提取的文本层（可能是扫描件）。",
      };
    }
    return { text: joined, warn: "" };
  } catch (e) {
    return { text: null, warn: `PDF 解析失败：${(e as Error).message}` };
  }
}

/** 取 PDF 指定页的文本（1 起）；越界 / 失败返回空串。 */
export async function pdfPageText(raw: Uint8Array, page: number): Promise<string> {
  if (!Number.isFinite(page) || page < 1) return "";
  try {
    const { text } = await extractText(new Uint8Array(raw), { mergePages: false });
    const pages = Array.isArray(text) ? text : [String(text ?? "")];
    return String(pages[page - 1] ?? "").trim();
  } catch {
    return "";
  }
}

export interface PdfPageSlice {
  page: number;
  total: number;
  text: string;
  start_line: number;
  end_line: number;
}

/** 与 unpdf mergePages:true 的归一化口径一致，页级行号才能和整篇 read_file 对上。 */
function mergePageTexts(pages: string[]): string {
  return pages.join("\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

/**
 * 取 PDF 某一页的正文，以及它在整篇合并文本中的行号区间（1 起）。
 * 模型按页定位题面时不再需要猜行号。
 */
export async function pdfPageSlice(raw: Uint8Array, page: number): Promise<PdfPageSlice | null> {
  if (!Number.isFinite(page) || page < 1) return null;
  try {
    const { totalPages, text } = await extractText(new Uint8Array(raw), { mergePages: false });
    const pages = (Array.isArray(text) ? text : [String(text ?? "")]).map((p) => String(p ?? ""));
    const idx = Math.trunc(page) - 1;
    if (idx < 0 || idx >= pages.length) return null;
    const body = mergePageTexts([pages[idx]]).trim();
    if (!body) return null;
    const before = idx > 0 ? mergePageTexts(pages.slice(0, idx)) : "";
    const start = before ? before.split("\n").length + 1 : 1;
    const count = body.split("\n").length;
    return {
      page: idx + 1,
      total: totalPages,
      text: body,
      start_line: start,
      end_line: start + Math.max(0, count - 1),
    };
  } catch {
    return null;
  }
}


/** 抽取上传文档的纯文本；text 为 null 时 warn 是给用户看的原因。 */
export async function extract(
  name: unknown,
  raw: Uint8Array,
  ocr?: PdfOcr,
): Promise<ExtractResult> {
  if (!raw || !raw.length) return { text: null, warn: "文件是空的" };
  const ext = extname(String(name ?? "")).toLowerCase();
  if (MEDIA_EXT.has(ext)) {
    return {
      text: null,
      warn: `音频 / 视频文件不能直接当作文档解析（${ext}）。`
        + "请先用语音输入转成文字，或上传文字稿 / 截图。",
    };
  }
  if (ext === ".docx") {
    let text = "";
    try {
      text = unescapeXml(docxText(raw));
    } catch (e) {
      return { text: null, warn: `docx 解析失败：${(e as Error).message}` };
    }
    text = text.trim();
    if (!text) return { text: null, warn: "没有提取到文本（可能是空文件 / 纯图片文档）" };
    return { text, warn: "" };
  }
  if (ext === ".xlsx" || ext === ".xlsm") {
    let text = "";
    try {
      text = unescapeXml(xlsxText(raw));
    } catch (e) {
      return { text: null, warn: `xlsx 解析失败：${(e as Error).message}` };
    }
    text = text.trim();
    if (!text) return { text: null, warn: "没有提取到文本（可能是扫描件 / 空文件 / 纯图片文档）" };
    return { text, warn: "" };
  }
  if (ext === ".pptx") {
    let text = "";
    try {
      text = pptxText(raw);
    } catch (e) {
      return { text: null, warn: `pptx 解析失败：${(e as Error).message}` };
    }
    if (!text) return { text: null, warn: "这个 pptx 里没有可提取的文本（可能全是图片）" };
    return { text, warn: "" };
  }
  if (ext === ".csv" || ext === ".tsv") return csvTable(raw, ext);
  if (ext === ".pdf") return pdfText(raw, ocr);
  if (LEGACY_OFFICE_EXT.has(ext)) {
    return {
      text: null,
      warn: `不支持旧版 Office 格式（${ext}），请先另存为 .docx / .pdf`,
    };
  }
  // 扩展名不认识：先看原始字节，含 NUL 或大量控制字符的一律按二进制拒绝
  const head = raw.subarray(0, 8192);
  let bad = 0;
  for (const b of head) if (b < 9 || (b > 13 && b < 32)) bad += 1;
  if (head.includes(0) || bad > Math.max(8, head.length * 0.02)) {
    return { text: null, warn: `无法识别的二进制文件类型：${ext || "无扩展名"}` };
  }
  let text = decodeText(raw);
  if (!TEXT_EXT.has(ext)) {
    const chars = Array.from(text.slice(0, 2000));
    const ctrl = chars.filter((ch) => {
      const o = ch.codePointAt(0) ?? 0;
      return o < 9 || (o > 13 && o < 32);
    }).length;
    if (ctrl > 40) return { text: null, warn: `无法识别的文件类型：${ext || "无扩展名"}` };
  }
  let warn = "";
  if (saneRatio(text) < 0.8) {
    warn = "这个文件的编码没有识别准，内容可能乱码；建议用 UTF-8 重新保存后再上传";
  }
  text = text.trim();
  if (!text) {
    return { text: null, warn: "没有提取到文本（可能是扫描件 / 空文件 / 纯图片文档）" };
  }
  return { text, warn };
}
