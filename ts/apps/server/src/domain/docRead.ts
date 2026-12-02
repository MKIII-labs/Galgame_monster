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
import { recognizeWith } from "./vision.ts";

export const MAX_DOC_BYTES = 30 * 1024 * 1024;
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
  maxBytes?: number;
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
  let text = await recognizeWith("chat", "image/png", b64, OCR_PROMPT);
  if (/^[⚠❌]/.test(text.trim())) {
    text = await recognizeWith("vision", "image/png", b64, OCR_PROMPT);
  }
  text = String(text ?? "").trim();
  return /^[⚠❌]/.test(text) ? "" : text;
}

/** 扫描件 OCR：返回 [正文, 警告, 成功页数]。 */
export async function ocrPdf(raw: Uint8Array): Promise<[string, string, number]> {
  let total = 0;
  try {
    const pdf = await getDocumentProxy(new Uint8Array(raw));
    total = Number(pdf.numPages) || 0;
  } catch (e) {
    return ["", `PDF 渲染失败：${(e as Error).message}`, 0];
  }
  const pages = Math.min(total, PDF_MAX_OCR_PAGES);
  const parts: string[] = [];
  let ok = 0;
  for (let pno = 1; pno <= pages; pno += 1) {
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
    return ["", "该 PDF 没有文本层，逐页识别也没有得到内容（可能是空白页或扫描质量太差）。", 0];
  }
  let warn = `该 PDF 没有文本层（扫描件），已用视觉模型逐页识别：成功 ${ok} 页。`;
  if (total > pages) {
    warn += `文件共 ${total} 页，只识别了前 ${pages} 页（页数上限 ${PDF_MAX_OCR_PAGES}）。`;
  }
  return [parts.join("\n\n"), warn, ok];
}

/** 抽取一个文档的正文；失败时 text 为 null，warn 说明原因。 */
export async function readDocument(
  absPath: string,
  opts: DocReadOptions = {},
): Promise<DocReadResult> {
  const maxBytes = opts.maxBytes ?? MAX_DOC_BYTES;
  let size = 0;
  try {
    if (!statSync(absPath).isFile()) return { text: null, warn: "文件不存在", usedOcr: false };
    size = statSync(absPath).size;
  } catch (e) {
    return { text: null, warn: `读取失败：${(e as Error).message}`, usedOcr: false };
  }
  if (size > maxBytes) {
    return {
      text: null,
      warn: `文件太大（${(size / 1048576).toFixed(1)} MB），上限 ${(maxBytes / 1048576).toFixed(0)} MB。`,
      usedOcr: false,
    };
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
    const [text, warn, ok] = await ocrPdf(raw);
    if (ok) return { text: truncate(text, limit), warn, usedOcr: true };
    return { text: null, warn: warn || first.warn, usedOcr: true };
  }
  return { text: null, warn: first.warn, usedOcr: false };
}
