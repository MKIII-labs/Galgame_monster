/**
 * pdfkit 公共基础设施：最小类型、中文字体候选与选择、运行时加载。
 *
 * `reader_export.ts`（译文/版式 PDF 导出）与 `agent/docCreate.ts`（文档生成）
 * 共用，避免两边字体候选、PdfDoc 接口和动态加载逻辑各维护一份。
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

type Dict = Record<string, unknown>;

/** pdfkit 的最小类型（@types/pdfkit 的模块导出是实例，不能直接 new）。 */
export interface PdfDoc {
  page: { width: number; height: number };
  y: number;
  font(name: string, size?: number): PdfDoc;
  fontSize(n: number): PdfDoc;
  fillColor(c: string): PdfDoc;
  strokeColor(c: string): PdfDoc;
  lineWidth(n: number): PdfDoc;
  text(text: string, x?: number, y?: number, opts?: Dict): PdfDoc;
  heightOfString(text: string, opts?: Dict): number;
  image(src: Buffer | string, x?: number, y?: number, opts?: Dict): PdfDoc;
  addPage(opts?: Dict): PdfDoc;
  moveTo(x: number, y: number): PdfDoc;
  lineTo(x: number, y: number): PdfDoc;
  stroke(): PdfDoc;
  rect(x: number, y: number, w: number, h: number): PdfDoc;
  fill(color?: string): PdfDoc;
  registerFont(name: string, src: string, family?: string): PdfDoc;
  outline: { addItem(title: string, opts?: Dict): unknown };
  on(ev: string, cb: (...args: unknown[]) => void): PdfDoc;
  end(): void;
  bufferedPageRange(): { start: number; count: number };
  switchToPage(n: number): unknown;
}

export type PdfCtor = new (opts?: Dict) => PdfDoc;

export interface PdfFonts {
  body: string;
  head: string;
}

export const CJK_BODY_FONT_CANDIDATES = [
  "C:/Windows/Fonts/Deng.ttf",
  "C:/Windows/Fonts/simhei.ttf",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
  "/System/Library/Fonts/Supplemental/Songti.ttc",
  "/System/Library/Fonts/PingFang.ttc",
];
export const CJK_HEAD_FONT_CANDIDATES = [
  "C:/Windows/Fonts/Dengb.ttf",
  "C:/Windows/Fonts/simhei.ttf",
  ...CJK_BODY_FONT_CANDIDATES,
];

export function firstExisting(paths: string[]): string {
  for (const p of paths) if (existsSync(p)) return p;
  return "";
}

/** 当前机器是否有可用的中文字体（CI 的精简镜像可能没有）。 */
export function hasCjkFont(): boolean {
  return !!firstExisting(CJK_BODY_FONT_CANDIDATES);
}

/** 选择正文 / 标题中文字体；缺正文字体时返回 null，由调用方抛各自领域的错误。 */
export function pickCjkFonts(): PdfFonts | null {
  const body = firstExisting(CJK_BODY_FONT_CANDIDATES);
  if (!body) return null;
  return { body, head: firstExisting(CJK_HEAD_FONT_CANDIDATES) || body };
}

const nodeRequire = createRequire(import.meta.url);
let pdfCtorCache: PdfCtor | null = null;

/** 运行时加载 pdfkit；没装依赖时抛调用方给出的错误，而不是崩在 import 阶段。 */
export function loadPdfKit(missingError: () => Error): PdfCtor {
  if (pdfCtorCache) return pdfCtorCache;
  try {
    pdfCtorCache = nodeRequire("pdfkit") as PdfCtor;
  } catch {
    throw missingError();
  }
  return pdfCtorCache;
}
