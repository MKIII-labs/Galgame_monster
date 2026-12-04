/**
 * 译文导出：仅译文 PDF / 双语 PDF / Markdown / 版式还原 PDF。
 *
 * 对齐 app/reader_export.py 的五种模式：
 * - mono / dual / md 用 pdfkit 重新排版（A4、统一字号行距、页脚页码、标题书签），
 *   中文字体从系统候选里挑（DengXian / 黑体 / Noto CJK），子集化嵌入；
 * - layout-mono / layout-dual 按原页尺寸与 block.rect 近似还原版式：
 *   译文直接画在原文位置，dual 时左半原文、右半译文；
 * - Markdown 直接输出纯文本 + 原文引用，适合二次编辑。
 *
 * 与 Python 的差异：没有 reportlab 的逐字符字体回退与 matplotlib 数学排版，
 * 公式优先用无头浏览器（Edge / Chrome + 本地 KaTeX）渲染成 PNG 插回原位；
 * 浏览器或 KaTeX 资源不可用时明确提示并退回文本，不静默丢公式。
 * 行内公式（⟦F1⟧ 占位符）按 block.math 还原成原文公式再导出。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_DIR, ROOT } from "@gm/shared";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import PDFDocument from "pdfkit";
import { renderPageAsImage } from "unpdf";
import { CROP_SCALE, FORMULA_VERSION, cropPng, docKey } from "./reader.ts";
import { dirUri, edgePath } from "./webprobe.ts";

type Dict = Record<string, unknown>;

export const PAGE_W = 595.28;
export const PAGE_H = 841.89;
const MX = 62.0;
const MT = 58.0;
const MB = 60.0;
const CONTENT_W = PAGE_W - MX * 2;

export class ExportError extends Error {}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

/** 去掉控制字符 / 私用区字形并压平换行。 */
function plain(text: unknown): string {
  return str(text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\u200b-\u200d\ufeff\ue000-\uf8ff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 导出 PDF 时的常见 LaTeX → 可读 Unicode（Markdown 保留原 LaTeX）。 */
const LATEX_SYMBOLS: Record<string, string> = {
  ldots: "…", dots: "…", cdots: "⋯",
  lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉",
  leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", approx: "≈",
  in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", cup: "∪", cap: "∩",
  setminus: "\\", times: "×", cdot: "·", pm: "±", infty: "∞",
  rightarrow: "→", to: "→", Rightarrow: "⇒", sum: "∑", prod: "∏", int: "∫",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", theta: "θ",
  lambda: "λ", mu: "μ", pi: "π", sigma: "σ", phi: "φ", omega: "ω",
};
const MATHBB: Record<string, string> = {
  Z: "ℤ", N: "ℕ", R: "ℝ", Q: "ℚ", C: "ℂ", P: "ℙ",
};

function mathSegmentToText(raw: string): string {
  let t = raw;
  t = t.replace(/\\tag\{[^{}]*\}/g, "");
  t = t.replace(/\\mathbb\{([A-Za-z])\}/g, (_m, k: string) => MATHBB[k] ?? k);
  t = t.replace(/\\(?:mathrm|mathbf|mathit|text|operatorname)\s*\{([^{}]*)\}/g, "$1");
  t = t.replace(/\\sqrt\[([^\]]*)\]\{([^{}]*)\}/g, "√$2");
  t = t.replace(/\\sqrt\s*\{([^{}]*)\}/g, "√$1");
  t = t.replace(/\\left|\\right|\\[,;! ]/g, "");
  t = t.replace(/\\([A-Za-z]+)/g, (_m, name: string) => LATEX_SYMBOLS[name] ?? name);
  t = t.replace(/\\([{}%$&#_])/g, "$1");
  t = t.replace(/[{}]/g, "");
  return t;
}

function latexToText(input: unknown): string {
  return str(input)
    .replace(/\$\$([\s\S]*?)\$\$|\$([^$\n]+)\$/g, (_m, display?: string, inline?: string) => {
      const body = mathSegmentToText(display ?? inline ?? "");
      return body ? ` ${body} ` : "";
    })
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * 导出 PDF 的内嵌中文字体（DengXian / 黑体）缺这些数学字形：
 * ⊆ ∉ ⊂ ℤ ℕ ℝ ⌊ ⌋ ⌈ ⌉ ⇒。直接写会变成空白，按中英文语境换成可读文字。
 */
function pdfSafeText(text: unknown): string {
  const t = str(text);
  const cjk = /[\u3400-\u9fff]/.test(t);
  const map: Record<string, string> = cjk ? {
    "⊆": "包含于", "⊂": "真包含于", "∈": "属于", "∉": "不属于",
    "ℤ": "Z", "ℕ": "N", "ℝ": "R",
    "⌊": "取整(", "⌋": ")", "⌈": "取整(", "⌉": ")", "⇒": "推出",
  } : {
    "⊆": "subset of", "⊂": "proper subset of", "∈": "in", "∉": "not in",
    "ℤ": "Z", "ℕ": "N", "ℝ": "R",
    "⌊": "floor(", "⌋": ")", "⌈": "ceil(", "⌉": ")", "⇒": "implies",
  };
  return t.replace(/[⊆⊂∈∉ℤℕℝ⌊⌋⌈⌉⇒]/g, (ch) => map[ch] ?? ch)
    .replace(/\s{2,}/g, " ")
    .trim();
}

// ---------------------------------------------------------------- 行内公式占位

const PLACEHOLDER_RE = /⟦(F\d+)⟧/g;

function mathMap(math: unknown): Dict {
  return math && typeof math === "object" && !Array.isArray(math) ? math as Dict : {};
}

/** 译文里出现的行内公式占位符（排序后，便于校验数量 / 位置）。 */
export function formulaPlaceholders(text: unknown): string[] {
  return Array.from(str(text).matchAll(/⟦F\d+⟧/g)).map((m) => m[0]).sort();
}

/** 占位保护：math 里没有映射的占位符删掉，避免导出后露出「⟦F1⟧」。 */
export function protectInlinePlaceholders(text: unknown, math: unknown): string {
  const table = mathMap(math);
  return str(text).replace(PLACEHOLDER_RE, (whole, key: string) => (key in table ? whole : ""));
}

/** 行内公式还原：⟦F1⟧ → 原文公式；没有映射的直接删掉（对齐 Python restore_inline）。 */
export function restoreInline(text: unknown, math: unknown): string {
  const table = mathMap(math);
  return str(text).replace(PLACEHOLDER_RE, (_whole, key: string) => {
    const v = table[key];
    return typeof v === "string" ? v : v == null ? "" : String(v);
  });
}

interface Style {
  font: "body" | "head";
  size: number;
  leading: number;
  before: number;
  after: number;
  color: string;
}

const STYLES: Record<string, Style> = {
  h1: { font: "head", size: 19.0, leading: 28.0, before: 0, after: 16, color: "#101418" },
  h2: { font: "head", size: 13.5, leading: 21.0, before: 15, after: 8, color: "#15191d" },
  body: { font: "body", size: 10.5, leading: 17.6, before: 0, after: 9, color: "#1b1f23" },
  src: { font: "body", size: 8.9, leading: 14.2, before: 0, after: 4, color: "#6d7680" },
  ref: { font: "body", size: 9.2, leading: 13.8, before: 0, after: 3, color: "#3a4148" },
  note: { font: "body", size: 9.0, leading: 13.8, before: 0, after: 3, color: "#8a929b" },
};

// ---------------------------------------------------------------- 字体

const BODY_CANDIDATES = [
  "C:/Windows/Fonts/Deng.ttf",
  "C:/Windows/Fonts/simhei.ttf",
  "C:/Windows/Fonts/msyh.ttc",
  "C:/Windows/Fonts/simsun.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
  "/System/Library/Fonts/Supplemental/Songti.ttc",
  "/System/Library/Fonts/PingFang.ttc",
];
const HEAD_CANDIDATES = [
  "C:/Windows/Fonts/Dengb.ttf",
  "C:/Windows/Fonts/simhei.ttf",
  "C:/Windows/Fonts/msyhbd.ttc",
  ...BODY_CANDIDATES,
];

/** 当前机器是否有可用的中文字体（CI 的精简镜像可能没有）。 */
export function hasCjkFont(): boolean {
  return !!firstExisting(BODY_CANDIDATES);
}

function firstExisting(paths: string[]): string {
  for (const p of paths) if (existsSync(p)) return p;
  return "";
}

interface Fonts {
  body: string;
  head: string;
}

function pickFonts(): Fonts {
  const body = firstExisting(BODY_CANDIDATES);
  if (!body) {
    throw new ExportError("系统里没有可用的中文字体（需要 DengXian / 黑体 / Noto CJK），无法生成 PDF");
  }
  const head = firstExisting(HEAD_CANDIDATES) || body;
  return { body, head };
}

// ---------------------------------------------------------------- 公式渲染

/** 读 PNG 的宽高（IHDR，字节序大端）；不是 PNG 返回 null。 */
function pngSize(png: Uint8Array): [number, number] | null {
  if (png.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i += 1) if (png[i] !== sig[i]) return null;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return [view.getUint32(16), view.getUint32(20)];
}

export interface FormulaRender {
  png: Uint8Array | null;
  error: string;
}

/** 本地 KaTeX 资源目录：GAL_KATEX_DIR 优先，其次常见位置（前端自带的 web/vendor/katex 也复用）。 */
function findKatexDist(): string {
  const env = String(process.env.GAL_KATEX_DIR ?? "").trim();
  const roots = [ROOT, process.cwd(), join(process.cwd(), ".."), join(process.cwd(), "..", "..")];
  const candidates = [
    env,
    ...roots.flatMap((r) => [join(r, "web", "vendor", "katex"), join(r, "node_modules", "katex", "dist")]),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    if (existsSync(join(dir, "katex.min.js")) && existsSync(join(dir, "katex.min.css"))) return dir;
  }
  return "";
}

interface ProcResult {
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** 跑一次无头浏览器；Windows 下不弹控制台窗口。 */
function runProcess(cmd: string, args: string[], timeoutSec: number): Promise<ProcResult> {
  return new Promise<ProcResult>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    const done = (r: ProcResult): void => {
      if (settled) return;
      settled = true;
      resolvePromise(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      done({ stdout: "", stderr: (e as Error).message, timedOut: false });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(Buffer.from(c)));
    child.stderr?.on("data", (c: Buffer) => err.push(Buffer.from(c)));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, Math.max(1, timeoutSec) * 1000);
    child.on("error", (e: Error) => {
      clearTimeout(timer);
      done({ stdout: Buffer.concat(out).toString("utf8"), stderr: e.message, timedOut });
    });
    child.on("close", () => {
      clearTimeout(timer);
      done({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });
  });
}

/** 裁掉截图四周的白边，只留公式本体；失败返回 null（原图照用）。 */
async function trimPng(png: Buffer): Promise<Uint8Array | null> {
  try {
    const img = await loadImage(png);
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height).data;
    let left = img.width;
    let top = img.height;
    let right = -1;
    let bottom = -1;
    for (let y = 0; y < img.height; y += 1) {
      for (let x = 0; x < img.width; x += 1) {
        const i = (y * img.width + x) * 4;
        if (data[i + 3] < 8) continue;
        if (data[i] > 246 && data[i + 1] > 246 && data[i + 2] > 246) continue;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
    if (right < 0) return null;
    const pad = 12;
    left = Math.max(0, left - pad);
    top = Math.max(0, top - pad);
    right = Math.min(img.width - 1, right + pad);
    bottom = Math.min(img.height - 1, bottom + pad);
    const w = right - left + 1;
    const h = bottom - top + 1;
    if (w < 4 || h < 4) return null;
    const out = createCanvas(w, h);
    out.getContext("2d").drawImage(canvas, left, top, w, h, 0, 0, w, h);
    return out.toBuffer("image/png");
  } catch {
    return null;
  }
}

/**
 * 把 LaTeX 渲染成透明底 PNG：无头浏览器打开一个本地 KaTeX 页面再截图。
 *
 * 和 Python 的 matplotlib mathtext 是同一个位置；浏览器 / KaTeX 资源缺一不可，
 * 缺了返回明确错误（调用方据此退回文本并写进 warnings），不静默丢掉公式。
 */
export async function renderFormulaPng(latex: unknown, timeoutSec = 60): Promise<FormulaRender> {
  const body = str(latex).trim();
  if (!body) return { png: null, error: "公式为空" };
  const edge = edgePath();
  if (!edge) {
    return { png: null, error: "未找到 Edge / Chrome，无法渲染公式（可设 GAL_EDGE 指向浏览器）" };
  }
  const dist = findKatexDist();
  if (!dist) {
    return { png: null, error: "缺少 KaTeX 资源，无法渲染公式（可设 GAL_KATEX_DIR 指向 katex/dist）" };
  }
  const literal = JSON.stringify(body).replace(/<\//g, "<\\/");
  const html = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${dirUri(dist)}/katex.min.css">
<style>
  html,body{margin:0;padding:0;background:#fff}
  #wrap{display:inline-block;padding:24px;white-space:nowrap}
  #m{font-size:22px;color:#111}
</style></head><body><div id="wrap"><span id="m"></span></div>
<script src="${dirUri(dist)}/katex.min.js"></script>
<script>
(function(){
  var tex = ${literal};
  try {
    katex.render(tex, document.getElementById("m"), {displayMode: false, throwOnError: true});
  } catch (e) {
    document.getElementById("m").className = "katex-error";
    document.getElementById("m").textContent = String((e && e.message) || e);
  }
})();
</script></body></html>`;
  const work = mkdtempSync(join(tmpdir(), "gm_formula_"));
  try {
    const page = join(work, "formula.html");
    const shot = join(work, "formula.png");
    writeFileSync(page, html, "utf8");
    const args = [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions",
      "--hide-scrollbars", "--user-data-dir=" + join(work, "prof"),
      "--window-size=2048,768", "--virtual-time-budget=4000",
      "--dump-dom", "--screenshot=" + shot,
      "file:///" + page.replace(/\\/g, "/").replace(/^\/+/, ""),
    ];
    const r = await runProcess(edge, args, timeoutSec);
    if (r.timedOut) return { png: null, error: "公式渲染超时" };
    if (/class="katex-error"/.test(r.stdout)) {
      return { png: null, error: "KaTeX 渲染失败：LaTeX 语法不受支持" };
    }
    if (!/class="katex"/.test(r.stdout)) {
      return { png: null, error: "KaTeX 没有渲染出内容（检查本地 KaTeX 资源是否完整）" };
    }
    if (!existsSync(shot)) {
      const tail = r.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" / ");
      return { png: null, error: `浏览器没有生成截图${tail ? "：" + tail : ""}` };
    }
    const raw = readFileSync(shot);
    const trimmed = await trimPng(raw);
    if (!trimmed) return { png: null, error: "公式渲染结果是空白" };
    return { png: trimmed, error: "" };
  } catch (e) {
    return { png: null, error: `公式渲染出错：${(e as Error).message}` };
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** 块里缓存好的 LaTeX（阅读器识别结果）；没有就返回空串。 */
function formulaLatexOf(block: Dict, docPath = ""): string {
  for (const key of ["latex", "formula", "tex"]) {
    const v = block[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  if (!docPath) return "";
  // 阅读器把识别结果按文档 + 页 + rect 缓存在 data/reader/<doc>/formulas/
  const rect = block["rect"];
  const page = Math.trunc(Number(block["page"]));
  if (!Array.isArray(rect) || rect.length !== 4 || !Number.isFinite(page) || page < 1) return "";
  try {
    const key = createHash("sha1")
      .update(`${FORMULA_VERSION}|${page}|${JSON.stringify(rect.map(Number))}`, "utf8")
      .digest("hex").slice(0, 20);
    const fp = join(DATA_DIR, "reader", docKey(docPath), "formulas", key + ".json");
    if (!existsSync(fp)) return "";
    const data = JSON.parse(readFileSync(fp, "utf8")) as unknown;
    const latex = data && typeof data === "object" && !Array.isArray(data)
      ? String((data as Dict)["latex"] ?? "").trim() : "";
    return latex;
  } catch {
    return "";
  }
}

/** 按原页坐标裁公式 / 图表；没有文档路径或裁图失败返回 null（不报错，退回文本）。 */
async function cropBlock(docPath: string, block: Dict): Promise<Uint8Array | null> {
  if (!docPath) return null;
  const page = Math.trunc(Number(block["page"]));
  const rect = block["rect"];
  if (!Number.isFinite(page) || page < 1) return null;
  if (!Array.isArray(rect) || rect.length !== 4) return null;
  try {
    return await cropPng(docPath, page, rect);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 极简排版器

/** pdfkit 的最小类型（@types/pdfkit 的模块导出是实例，不能直接 new）。 */
interface PdfDoc {
  page: { width: number; height: number };
  y: number;
  font(name: string, size?: number): PdfDoc;
  fontSize(n: number): PdfDoc;
  fillColor(c: string): PdfDoc;
  text(text: string, x?: number, y?: number, opts?: Dict): PdfDoc;
  image(src: Buffer | string, x?: number, y?: number, opts?: Dict): PdfDoc;
  rect(x: number, y: number, w: number, h: number): PdfDoc;
  fill(color?: string): PdfDoc;
  addPage(opts?: Dict): PdfDoc;
  moveTo(x: number, y: number): PdfDoc;
  lineTo(x: number, y: number): PdfDoc;
  strokeColor(c: string): PdfDoc;
  lineWidth(n: number): PdfDoc;
  stroke(): PdfDoc;
  registerFont(name: string, src: string, family?: string): PdfDoc;
  outline: { addItem(title: string, opts?: Dict): unknown };
  on(ev: string, cb: (...args: unknown[]) => void): PdfDoc;
  end(): void;
  bufferedPageRange(): { start: number; count: number };
  switchToPage(n: number): unknown;
}

type PdfCtor = new (opts?: Dict) => PdfDoc;

/** 把 pdfkit 文档收成 Buffer（排版器和版式导出共用）。 */
function renderBuffer(d: PdfDoc): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    d.on("data", (c: unknown) => chunks.push(Buffer.from(c as Uint8Array)));
    d.on("end", () => resolve(Buffer.concat(chunks)));
    d.on("error", (e: unknown) => reject(e));
    d.end();
  });
}

class Doc {
  d: PdfDoc;
  headCount = 0;
  title: string;

  constructor(d: PdfDoc, title: string) {
    this.d = d;
    this.title = plain(title).slice(0, 48);
    d.on("pageAdded", () => this.header());
  }

  private header(): void {
    const d = this.d;
    const y0 = d.y;
    d.font("head").fontSize(8).fillColor("#8b949e");
    d.text(this.title, MX, 26, { lineBreak: false, width: CONTENT_W });
    d.y = y0;
  }

  private space(): number {
    return this.d.page.height - MB - this.d.y;
  }

  private lineGap(st: Style): number {
    return Math.max(0, st.leading - st.size * 1.18);
  }

  block(text: string, styleName: string, indent = 0): void {
    const st = STYLES[styleName] ?? STYLES["body"];
    const body = plain(text);
    if (!body) return;
    const d = this.d;
    if (this.space() < st.before + st.leading) d.addPage();
    d.y += st.before;
    const width = Math.max(24, CONTENT_W - indent);
    d.font(st.font).fontSize(st.size).fillColor(st.color);
    d.text(body, MX + indent, d.y, { width, lineGap: this.lineGap(st) });
    d.y += st.after;
  }

  heading(text: string, level: number, original = "", dual = false): void {
    const body = plain(text) || plain(original);
    if (!body) return;
    const st = level <= 1 ? STYLES["h1"] : STYLES["h2"];
    const d = this.d;
    // 预留两行正文：标题不能孤零零留在页底
    if (this.space() < st.leading * 2 + STYLES["body"].leading * 2) d.addPage();
    d.y += st.before;
    this.headCount += 1;
    try {
      d.outline.addItem(body.slice(0, 80), { expanded: false });
    } catch {
      /* 书签失败不影响正文 */
    }
    d.font(st.font).fontSize(st.size).fillColor(st.color);
    d.text(body, MX, d.y, { width: CONTENT_W, lineGap: this.lineGap(st) });
    d.y += st.after;
    if (dual && original) this.block(original, "src");
  }

  /** 插图（公式 PNG）：按原始像素尺寸换算点尺寸，超高时按比例缩，居中。 */
  image(png: Uint8Array, maxRatio = 0.32, pxPerPt = 96 / 72): boolean {
    const size = pngSize(png);
    if (!size) return false;
    const [iw, ih] = size;
    if (!iw || !ih) return false;
    const natW = iw / pxPerPt;
    const natH = ih / pxPerPt;
    let w = Math.min(CONTENT_W, Math.max(natW, 24));
    let h = (w * natH) / Math.max(1, natW);
    const maxH = (PAGE_H - MT - MB) * maxRatio;
    if (h > maxH) {
      h = maxH;
      w = (h * natW) / Math.max(1, natH);
    }
    const d = this.d;
    if (this.space() < h + 10) d.addPage();
    d.image(Buffer.from(png), MX + (CONTENT_W - w) / 2, d.y, { width: w, height: h });
    d.y += h + 10;
    return true;
  }

  private footer(): void {
    const d = this.d;
    const range = d.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i += 1) {
      d.switchToPage(i);
      const y0 = d.y;
      d.font("head").fontSize(8).fillColor("#8b949e");
      d.text(String(i + 1), MX, PAGE_H - 46, {
        width: CONTENT_W, align: "right", lineBreak: false,
      });
      d.moveTo(MX, PAGE_H - 40).lineTo(PAGE_W - MX, PAGE_H - 40)
        .lineWidth(0.5).strokeColor("#e3e7eb").stroke();
      d.y = y0;
    }
  }

  finish(): Promise<Buffer> {
    this.footer();
    return renderBuffer(this.d);
  }
}

function newDoc(title: string, fonts: Fonts): Doc {
  const Ctor = PDFDocument as unknown as PdfCtor;
  const d = new Ctor({
    size: "A4",
    margins: { top: MT, bottom: MB, left: MX, right: MX },
    bufferPages: true,
    info: { Title: title || "译文", Creator: "Galgame Monster · PDF 阅读器" },
  });
  try {
    d.registerFont("body", fonts.body);
    d.registerFont("head", fonts.head);
  } catch (e) {
    throw new ExportError(`嵌入字体失败：${(e as Error).message}`);
  }
  return new Doc(d, title);
}

// ---------------------------------------------------------------- 内容遍历

function iterBlocks(meta: Dict): Dict[] {
  return (Array.isArray(meta["blocks"]) ? meta["blocks"] as Dict[] : [])
    .filter((b) => b && typeof b === "object");
}

function translationOf(block: Dict, translations: Dict): string {
  return restoreInline(str(translations[str(block["id"])]), block["math"]);
}

function titleOf(meta: Dict, translations: Dict): string {
  for (const b of iterBlocks(meta)) {
    if (b["kind"] === "heading" && plain(b["text"])) {
      return translationOf(b, translations) || plain(b["text"]);
    }
  }
  return str(meta["name"] || "译文").replace(/\.[^.]*$/, "");
}

async function exportPdfAsync(
  meta: Dict, translations: Dict, mode: string, docPath = "",
): Promise<{ raw: Buffer; missing: number; warnings: string[] }> {
  const fonts = pickFonts();
  const dual = mode === "dual";
  const doc = newDoc(pdfSafeText(plain(latexToText(titleOf(meta, translations)))), fonts);
  const warnings: string[] = [];
  let missing = 0;
  for (const b of iterBlocks(meta)) {
    const kind = str(b["kind"] || "text");
    const src = pdfSafeText(plain(b["text"]));
    const dst = pdfSafeText(plain(latexToText(translationOf(b, translations))));
    if (kind === "formula") {
      // 顺序对齐 Python：先排版缓存的 LaTeX，再退回原页裁图，最后才是文本
      const latex = formulaLatexOf(b, docPath);
      if (latex) {
        const r = await renderFormulaPng(latex);
        if (r.png && doc.image(r.png, 0.32)) continue;
        warnings.push(`公式渲染失败：${r.error || "图片无法嵌入"}；改用裁图或文本`);
      }
      const cropped = await cropBlock(docPath, b);
      if (cropped && doc.image(cropped, 0.32, CROP_SCALE)) continue;
      if (src) doc.block(src, "note");
      continue;
    }
    if (kind === "figure") {
      const cropped = await cropBlock(docPath, b);
      if (cropped && doc.image(cropped, 0.46, CROP_SCALE)) continue;
      if (src) doc.block(src, "note");
      continue;
    }
    if (kind === "heading") {
      doc.heading(dst || src, Number(b["level"]) || 2, src, dual && Boolean(dst));
      continue;
    }
    if (kind === "ref" || kind === "table" || kind === "meta") {
      if (src) doc.block(src, kind === "meta" ? "note" : "ref");
      continue;
    }
    if (!src) continue;
    const role = str(b["role"]);
    if (!dst) {
      missing += 1;
      doc.block(src, "body");
      continue;
    }
    if (dual) doc.block(src, role === "caption" ? "note" : "src");
    const level = Math.max(0, Math.min(3, Math.trunc(Number(b["indent"])) || 0));
    const indent = kind === "list" ? 14 * level + 14 : 0;
    doc.block(dst, role === "caption" ? "ref" : "body", indent);
  }
  return { raw: await doc.finish(), missing, warnings };
}

async function exportMd(
  meta: Dict, translations: Dict, docPath = "",
): Promise<{ raw: Buffer; missing: number }> {
  const title = plain(titleOf(meta, translations));
  const lines: string[] = ["# " + title, ""];
  let missing = 0;
  for (const b of iterBlocks(meta)) {
    const kind = str(b["kind"] || "text");
    const src = plain(b["text"]);
    const dst = plain(translationOf(b, translations));
    if (kind === "formula") {
      // Markdown 优先写 $$LaTeX$$，比贴图更适合二次编辑；再退回裁图 / 文本
      const latex = formulaLatexOf(b, docPath);
      if (latex) {
        lines.push("$$", latex, "$$", "");
        continue;
      }
      const cropped = await cropBlock(docPath, b);
      if (cropped) {
        lines.push('<img src="data:image/png;base64,'
          + Buffer.from(cropped).toString("base64") + '" alt="公式" />', "");
        continue;
      }
      if (src) lines.push("```", src, "```", "");
      continue;
    }
    if (kind === "figure") {
      const cropped = await cropBlock(docPath, b);
      if (cropped) {
        lines.push('<img src="data:image/png;base64,'
          + Buffer.from(cropped).toString("base64") + '" alt="图" />', "");
        continue;
      }
      if (src) lines.push("```", src, "```", "");
      continue;
    }
    if (kind === "heading") {
      const level = (Number(b["level"]) || 2) <= 1 ? 1 : 2;
      lines.push("#".repeat(level + 1) + " " + (dst || src), "");
      continue;
    }
    if (kind === "ref" || kind === "table" || kind === "meta") {
      if (!src) continue;
      if (kind === "table") lines.push("```", src, "```", "");
      else if (kind === "meta") lines.push("> " + src, "");
      else lines.push(src, "");
      continue;
    }
    if (!src) continue;
    if (!dst) {
      missing += 1;
      lines.push("> " + src, "");
      continue;
    }
    lines.push(dst, "");
    if (dst !== src) lines.push("> " + src, "");
  }
  const text = lines.join("\n").replace(/\s+$/, "") + "\n";
  return { raw: Buffer.from(text, "utf8"), missing };
}

// ---------------------------------------------------------------- 版式还原（近似）

type Rect = [number, number, number, number];

function rectFrom(raw: unknown): Rect | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const vals = raw.map(Number);
  if (vals.some((v) => !Number.isFinite(v))) return null;
  const [x0, y0, x1, y1] = vals;
  if (x1 - x0 < 2 || y1 - y0 < 2) return null;
  return [x0, y0, x1, y1];
}

function blockRect(block: Dict): Rect | null {
  return rectFrom(block["rect"]);
}

/** 遮盖 / 白块矩形：优先用解析侧给的 cover_rect（含字形 descent）。 */
function coverRectOf(block: Dict): Rect | null {
  return rectFrom(block["cover_rect"]) ?? blockRect(block);
}

/** 白块向下扩展时不能压住图表 / 表格：遇到横向重叠的障碍物就截断。 */
function clampCoverBottom(cover: Rect, layout: Rect, obstacles: Rect[]): Rect {
  let bottom = cover[3];
  for (const o of obstacles) {
    const w = Math.min(o[2], cover[2]) - Math.max(o[0], cover[0]);
    if (w <= 1) continue;
    if (o[1] >= layout[3] - 0.5 && o[1] < bottom) {
      bottom = Math.max(layout[3], o[1] - 0.5);
    }
  }
  return [cover[0], cover[1], cover[2], bottom];
}

function layoutPages(meta: Dict): number {
  const n = Math.trunc(Number(meta["pages"]));
  if (Number.isFinite(n) && n > 0) return n;
  let maxPage = 1;
  for (const b of iterBlocks(meta)) {
    maxPage = Math.max(maxPage, Math.trunc(Number(b["page"])) || 0);
  }
  return maxPage;
}

function overlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? w * h : 0;
}

function pageSize(meta: Dict, page: number): [number, number] {
  const sizes = Array.isArray(meta["sizes"]) ? meta["sizes"] as unknown[] : [];
  const row = sizes[page - 1];
  if (Array.isArray(row) && row.length === 2) {
    const w = Number(row[0]);
    const h = Number(row[1]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return [w, h];
  }
  return [PAGE_W, PAGE_H];
}

const LAYOUT_KINDS = new Set(["text", "paragraph", "list", "heading"]);

/** 按字符估算行数，用来判断译文会不会被原段落框裁掉。 */
function estimateLines(text: string, size: number, width: number): number {
  let lines = 1;
  let used = 0;
  for (const ch of Array.from(text)) {
    if (ch === "\n") {
      lines += 1;
      used = 0;
      continue;
    }
    const cjk = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch);
    const w = cjk ? size : size * 0.52;
    if (used > 0 && used + w > width) {
      lines += 1;
      used = w;
    } else {
      used += w;
    }
  }
  return lines;
}

/** 字号沿用原文块的行距 / 墨迹高度；限定在可读区间内（对齐 3.5.2 的 _layout_overlay）。 */
function layoutFontSize(block: Dict): number {
  const kind = str(block["kind"] || "text");
  const size = Number(block["size"]) || 10;
  const rect = blockRect(block);
  if (rect) {
    const h = rect[3] - rect[1];
    let target = Math.max(1, Math.trunc(Number(block["lines"])) || 1);
    // 同一视觉行被切成多段时 lines 会偏大：行距不足墨迹高度的 1.6 倍就重估
    if (target > 1 && size > 0 && h / target < size * 1.6) {
      target = Math.max(1, Math.round(h / (size * 2.2)));
    }
    const lead = h / target;
    const mult = kind === "heading" ? 2.2 : 1.85;
    const base = Math.max(lead / 1.15, size * mult);
    const max = kind === "heading" ? 18 : 12.5;
    return Math.max(4.6, Math.min(max, base));
  }
  return Math.max(4.6, Math.min(18, size));
}

/** 版式导出要求块带原页坐标；Word / PPT 的段落流没有 rect。 */
export function hasLayoutRects(meta: Dict): boolean {
  return iterBlocks(meta).some(
    (b) => LAYOUT_KINDS.has(str(b["kind"] || "text")) && Boolean(blockRect(b)),
  );
}

/** 在原始矩形里画一段文本；返回 true 表示估算会超出框高被裁。 */
function drawLayoutText(
  doc: PdfDoc, font: string, size: number, rect: Rect, dx: number, text: string,
): boolean {
  const body = plain(text);
  if (!body) return false;
  const width = Math.max(8, rect[2] - rect[0]);
  const height = Math.max(size * 1.3, rect[3] - rect[1]);
  const overflow = estimateLines(body, size, width) * size * 1.25 > height + 2;
  doc.font(font).fontSize(size).fillColor("#111111");
  doc.text(body, rect[0] + dx, rect[1], {
    width, height, lineGap: Math.max(0, size * 0.15), ellipsis: false,
  });
  return overflow;
}

/**
 * 版式还原 PDF（pdfkit 近似实现）：
 * - 按原页尺寸逐页排版，块按原 rect 定位，译文直接覆盖在原文位置；
 * - dual 时页面加宽一倍，左半原文、右半译文；
 * - 文字超出原段落框会被裁断，此时通过 warnings 明确告知，不静默丢内容。
 */
async function exportLayoutPdf(
  meta: Dict, translations: Dict, dual: boolean, srcPath = "",
): Promise<{ raw: Buffer; missing: number; warnings: string[] }> {
  const fonts = pickFonts();
  const Ctor = PDFDocument as unknown as PdfCtor;
  const pages = layoutPages(meta);
  const byPage = new Map<number, Dict[]>();
  const obstacles = new Map<number, Rect[]>();
  for (const b of iterBlocks(meta)) {
    const kind = str(b["kind"] || "text");
    const page = Math.trunc(Number(b["page"]));
    if (!Number.isFinite(page) || page < 1) continue;
    // 图表 / 公式 / 表格是「不能覆盖」的障碍物：文字块落在它们上面时保留原页
    if (kind === "figure" || kind === "formula" || kind === "table") {
      const r = blockRect(b);
      if (r) {
        const list = obstacles.get(page) ?? [];
        list.push(r);
        obstacles.set(page, list);
      }
    }
    // 公式没有译文，但也不能在版式导出里丢掉：按原文位置画公式源码
    if (!LAYOUT_KINDS.has(kind) && kind !== "formula") continue;
    if (!plain(b["text"])) continue;
    if (page > pages) continue;
    if (!byPage.has(page)) byPage.set(page, []);
    byPage.get(page)!.push(b);
  }
  const doc = new Ctor({
    size: [PAGE_W, PAGE_H],
    margins: { top: 0, bottom: 0, left: 0, right: 0 },
    autoFirstPage: false,
    info: {
      Title: pdfSafeText(plain(latexToText(titleOf(meta, translations)))) || "译文",
      Creator: "Galgame Monster · PDF 阅读器",
    },
  });
  try {
    doc.registerFont("body", fonts.body);
    doc.registerFont("head", fonts.head);
  } catch (e) {
    throw new ExportError(`嵌入字体失败：${(e as Error).message}`);
  }
  let missing = 0;
  let clipped = 0;
  let renderFailed = 0;
  for (let page = 1; page <= pages; page += 1) {
    const [pw, ph] = pageSize(meta, page);
    doc.addPage({
      size: [dual ? pw * 2 : pw, ph],
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
    });
    // 版式还原优先用原页渲染图作底：图片 / 表格 / 公式原样保留，只覆盖译文
    let bg: Uint8Array | null = null;
    if (srcPath) {
      try {
        bg = await renderPageAsImage(new Uint8Array(readFileSync(srcPath)), page, {
          scale: 1.5, format: "png", canvasImport: () => import("@napi-rs/canvas"),
        });
      } catch {
        bg = null;
      }
      if (!bg) renderFailed += 1;
    }
    if (bg) {
      doc.image(Buffer.from(bg), 0, 0, { width: pw, height: ph });
      if (dual) doc.image(Buffer.from(bg), pw, 0, { width: pw, height: ph });
    }
    for (const b of byPage.get(page) ?? []) {
      const rect = blockRect(b);
      if (!rect) continue;
      const kind = str(b["kind"] || "text");
      // 文字块压在图表 / 表格上（裁图框与文字框重叠）时不要盖白块，
      // 保留原页内容，避免把图表擦掉；公式块本身按公式分支处理。
      if (kind !== "formula") {
        const solid = obstacles.get(page) ?? [];
        const area = Math.max(1, (rect[2] - rect[0]) * (rect[3] - rect[1]));
        if (solid.some((o) => overlapArea(rect, o) > area * 0.5)) continue;
      }
      const dst = pdfSafeText(plain(latexToText(translationOf(b, translations))));
      const src = plain(b["text"]);
      const font = kind === "heading" ? "head" : "body";
      const size = layoutFontSize(b);
      // 有底图时公式已在图上，不再重绘；没有底图才画源码兜底
      if (kind === "formula") {
        if (!bg && drawLayoutText(doc, font, size, rect, 0, src)) clipped += 1;
        continue;
      }
      if (!dst) {
        missing += 1;   // 没译文：保留原页文字，不盖白块
        continue;
      }
      if (bg) {
        const x = dual ? pw : 0;
        // 白块用 cover_rect（含 descent），避免原文的逗号 / 括号从基线下方露出黑点；
        // 向下扩展遇到图表 / 表格时截断。
        const cover = clampCoverBottom(
          coverRectOf(b) ?? rect, rect, obstacles.get(page) ?? [],
        );
        const [cx, cy, cx2, cy2] = cover;
        const cw = Math.max(1, cx2 - cx);
        const ch = Math.max(1, cy2 - cy);
        try {
          doc.rect(cx + x - 1, cy - 1, cw + 2, ch + 2).fill("#ffffff");
        } catch {
          /* 白块失败不影响文字 */
        }
        if (drawLayoutText(doc, font, size, rect, x, dst)) clipped += 1;
      } else if (dual) {
        if (drawLayoutText(doc, font, size, rect, 0, src)) clipped += 1;
        if (drawLayoutText(doc, font, size, rect, pw, dst)) clipped += 1;
      } else if (drawLayoutText(doc, font, size, rect, 0, dst)) {
        clipped += 1;
      }
    }
  }
  const warnings: string[] = [];
  if (missing) warnings.push(`有 ${missing} 段没有译文，版式导出已保留原文`);
  if (clipped) warnings.push(`有 ${clipped} 处文字超出原段落框，版式导出时被截断`);
  if (renderFailed) warnings.push(`有 ${renderFailed} 页原页渲染失败，已退回纯文字版式`);
  return { raw: await renderBuffer(doc), missing, warnings };
}

export interface ExportResult {
  raw: Buffer;
  ext: string;
  mime: string;
  missing: number;
  /** 版式降级 / 内容截断等需要让用户知道的提示。 */
  warnings?: string[];
}

const MODES = new Set(["mono", "dual", "md", "layout-mono", "layout-dual"]);

export async function exportDoc(
  meta: Dict,
  translations: Dict,
  mode: string,
  docPath = "",
): Promise<ExportResult> {
  if (!MODES.has(mode)) throw new ExportError(`未知的导出格式：${mode}`);
  if (!meta || !iterBlocks(meta).length) throw new ExportError("这份文档还没有可导出的内容");
  if (mode === "layout-mono" || mode === "layout-dual") {
    if (!hasLayoutRects(meta)) {
      throw new ExportError(
        "这份文档没有原页坐标（Word / PPT 阅读流），无法版式还原导出；"
        + "请使用「仅译文 PDF / 双语 PDF / Markdown」",
      );
    }
    try {
      const { raw, missing, warnings } = await exportLayoutPdf(
        meta, translations, mode === "layout-dual", docPath,
      );
      return { raw, ext: "pdf", mime: "application/pdf", missing, warnings };
    } catch (e) {
      if (e instanceof ExportError) throw e;
      throw new ExportError(`生成版式还原 PDF 失败：${(e as Error).message}`);
    }
  }
  if (mode === "md") {
    const { raw, missing } = await exportMd(meta, translations, docPath);
    return { raw, ext: "md", mime: "text/markdown; charset=utf-8", missing };
  }
  try {
    const { raw, missing, warnings } = await exportPdfAsync(meta, translations, mode, docPath);
    return { raw, ext: "pdf", mime: "application/pdf", missing, warnings };
  } catch (e) {
    if (e instanceof ExportError) throw e;
    throw new ExportError(`生成 PDF 失败：${(e as Error).message}`);
  }
}

const SUFFIX: Record<string, string> = {
  mono: "译文", dual: "双语对照", md: "译文",
  "layout-mono": "版式译文", "layout-dual": "版式双语",
};

export function exportName(meta: Dict, mode: string, ext: string): string {
  const stem = str(meta["name"] || "document").replace(/\.[^.]*$/, "") || "document";
  return `${stem}-${SUFFIX[mode] ?? "译文"}.${ext}`;
}

/** 把导出文件落到 data/reader/<doc_id>/exports/，返回 (doc_id, 文件名)。 */
export function saveExport(absPath: string, raw: Uint8Array, name: string): { docId: string; name: string } {
  const docId = docKey(absPath);
  const dir = join(DATA_DIR, "reader", docId, "exports");
  mkdirSync(dir, { recursive: true });
  const clean = str(name || "export.bin")
    .replace(/[\\/:*?"<>|\r\n\t]+/g, "_").trim().slice(0, 120) || "export.bin";
  const fp = join(dir, clean);
  const tmp = `${fp}.${process.pid}.tmp`;
  writeFileSync(tmp, raw);
  renameSync(tmp, fp);
  purge(dir);
  return { docId, name: clean };
}

function purge(dir: string, keepSec = 7 * 86400): void {
  const now = Date.now();
  try {
    for (const fn of readdirSync(dir)) {
      const fp = join(dir, fn);
      try {
        if (statSync(fp).isFile() && now - statSync(fp).mtimeMs > keepSec * 1000) unlinkSync(fp);
      } catch {
        /* 单个文件失败不影响其他 */
      }
    }
  } catch {
    /* 目录不存在 */
  }
}

/** 读取导出文件（/api/reader/export/file 用）。 */
export function readExport(docId: string, name: string): Buffer | null {
  const fp = join(DATA_DIR, "reader", docId, "exports", name);
  try {
    if (!statSync(fp).isFile()) return null;
    return readFileSync(fp);
  } catch {
    return null;
  }
}
