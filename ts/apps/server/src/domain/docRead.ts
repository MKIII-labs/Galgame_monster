/**
 * 文档正文抽取（能力工具 / 附件共用）：
 * - docx / xlsx / pptx / txt / md 等交给 docparse；
 * - PDF 没有文本层时，可按需逐页渲染成图片交给视觉模型 OCR（最多 60 页）。
 *
 * 对齐 app/content_caps.py 的 doc.read 与 app/docparse.py 的 OCR 分支。
 */
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { getDocumentProxy, renderPageAsImage } from "unpdf";
import { extract } from "./docparse.ts";
import { recognizeResult } from "./vision.ts";

export const MAX_DOC_CHARS = 40000;
export const PDF_MAX_OCR_PAGES = 60;
export const PDF_RENDER_SCALE = 2.0;

const OCR_PROMPT = "这是 PDF 的一页。请把这一页的全部文字**逐字**识别出来，"
  + "保持原有顺序与分段；表格用 Markdown 表格、公式用 LaTeX。"
  + "不要总结、不要补充、不要遗漏。";

export interface DocReadOptions {
  /** 允许对没有文本层的 PDF 逐页 OCR；默认 true */
  ocr?: boolean;
  /** 正文上限；0 = 不截断 */
  limit?: number;
  /** OCR 页码范围 [起, 止]（1 起，含两端）；不传 = 从第 1 页开始 */
  ocrPages?: [number, number];
  /** 单次最多 OCR 多少页；默认 PDF_MAX_OCR_PAGES */
  ocrMaxPages?: number;
}

/** 解析 "289" / "289-292" / "289–292" 页码范围；非法返回 null。 */
export function parsePageRange(v: unknown): [number, number] | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const m = /^(\d{1,5})(?:\s*[-–—~]\s*(\d{1,5}))?$/.exec(s);
  if (!m) return null;
  const a = Math.max(1, Number.parseInt(m[1], 10));
  const b = m[2] ? Math.max(1, Number.parseInt(m[2], 10)) : a;
  return a <= b ? [a, b] : [b, a];
}

export interface DocReadResult {
  text: string | null;
  warn: string;
  usedOcr: boolean;
}

function truncate(text: string, limit: number): string {
  if (!limit || text.length <= limit) return text;
  return text.slice(0, limit) + `\n\n（已截断，全文 ${text.length} 字）`;
}

async function recognizePage(png: Uint8Array): Promise<string> {
  const b64 = Buffer.from(png).toString("base64");
  const first = await recognizeResult("chat", "image/png", b64, OCR_PROMPT);
  if (first.ok) return first.text;
  const second = await recognizeResult("vision", "image/png", b64, OCR_PROMPT);
  return second.ok ? second.text : "";
}

/** 扫描件 OCR：返回 [正文, 警告, 成功页数]。可指定页码范围与单次页数上限。 */
export async function ocrPdf(
  raw: Uint8Array,
  fromPage = 1,
  toPage = 0,
  maxPages = PDF_MAX_OCR_PAGES,
): Promise<[string, string, number]> {
  let total = 0;
  try {
    const pdf = await getDocumentProxy(new Uint8Array(raw));
    total = Number(pdf.numPages) || 0;
  } catch (e) {
    return ["", `PDF 渲染失败：${(e as Error).message}`, 0];
  }
  if (!total) return ["", "PDF 没有可识别的页面。", 0];
  const start = Math.max(1, Math.min(fromPage || 1, total));
  const wantEnd = toPage > 0 ? Math.min(toPage, total) : total;
  const end = Math.max(start, wantEnd);
  const count = Math.min(end - start + 1, Math.max(1, maxPages));
  const stop = start + count - 1;
  const parts: string[] = [];
  let ok = 0;
  for (let pno = start; pno <= stop; pno += 1) {
    let png: Uint8Array;
    try {
      png = await renderPageAsImage(new Uint8Array(raw), pno, {
        scale: PDF_RENDER_SCALE,
        format: "png",
        canvasImport: () => import("@napi-rs/canvas"),
      });
    } catch {
      continue;
    }
    try {
      const text = await recognizePage(png);
      if (text) {
        ok += 1;
        parts.push(`【第 ${pno} 页】\n${text}`);
      }
    } catch {
      /* 单页失败不影响整体 */
    }
  }
  if (!ok) {
    return ["", `第 ${start}-${stop} 页没有识别出内容（可能是空白页或扫描质量太差）。`, 0];
  }
  let warn = `该 PDF 没有文本层（扫描件），已用视觉模型识别第 ${start}-${stop} 页：成功 ${ok} 页。`;
  if (stop < end) {
    warn += ` 本次只识别了前 ${count} 页（单次上限 ${maxPages}）；`
      + `还有第 ${stop + 1}-${end} 页，可用 pages 继续读。`;
  } else if (total > end) {
    warn += ` 文件共 ${total} 页，这次只看第 ${start}-${end} 页。`;
  }
  return [parts.join("\n\n"), warn, ok];
}

/** 抽取一个文档的正文；失败时 text 为 null，warn 说明原因。 */
export async function readDocument(
  absPath: string,
  opts: DocReadOptions = {},
): Promise<DocReadResult> {
  try {
    if (!statSync(absPath).isFile()) return { text: null, warn: "文件不存在", usedOcr: false };
  } catch (e) {
    return { text: null, warn: `读取失败：${(e as Error).message}`, usedOcr: false };
  }
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(readFileSync(absPath));
  } catch (e) {
    return { text: null, warn: `读取失败：${(e as Error).message}`, usedOcr: false };
  }
  const name = basename(absPath);
  const first = await extract(name, raw);
  const limit = opts.limit ?? 12000;
  if (first.text) {
    return { text: truncate(first.text, limit), warn: first.warn, usedOcr: false };
  }
  if (absPath.toLowerCase().endsWith(".pdf") && opts.ocr !== false) {
    const [text, warn, ok] = await ocrPdf(
      raw,
      opts.ocrPages?.[0] ?? 1,
      opts.ocrPages?.[1] ?? 0,
      opts.ocrMaxPages ?? PDF_MAX_OCR_PAGES,
    );
    if (ok) return { text: truncate(text, limit), warn, usedOcr: true };
    return { text: null, warn: warn || first.warn, usedOcr: true };
  }
  return { text: null, warn: first.warn, usedOcr: false };
}
