/**
 * 沉浸式阅读：PDF / Word / PPT 解析 + 全文查找 + 原始字节。
 *
 * PDF 用 `unpdf`（纯 JS 的 pdf.js）取 text items，版面重建对齐 3.5.2：
 * - 按基线聚行、按水平大空隙切段，再用「竖向空白带」判定双栏；
 * - 公式 / 表格 / 文献 / 作者单位分类后不送翻译，图表按原页顺序插入阅读流；
 * - block 带 rect 供版式导出定位，Word / PPT 按「每 10 段一页」伪分页。
 * 缓存写到 data/reader/<key>/ts-blocks-v1.json，与 Python 的缓存文件互不覆盖。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { DATA_DIR, RESOURCES_DIR } from "@gm/shared";
import { extractTextItems, getDocumentProxy, renderPageAsImage } from "unpdf";
import { OPS } from "unpdf/pdfjs";
import { resolvePath, SandboxError } from "./agent/sandbox.ts";
import { getApiConf, loadConfig } from "./config.ts";
import { extract as extractDocText } from "./docparse.ts";
import { ocrPdf } from "./docRead.ts";
import { quickChat } from "./llm/quick.ts";
import { analyzeStructure } from "./reader_structure.ts";
import { buildRelations } from "./reader_relations.ts";
import { linkCitations, parseReferences } from "./reader_references.ts";
import {
  canonicalTerm, glossaryVersion, mergeGlossary,
} from "./reader_glossary.ts";
import type { GlossaryTerm } from "./reader_glossary.ts";
import { intOf } from "@gm/shared/util";

type Dict = Record<string, unknown>;

// 2：块结构新增 rect / lines / parts（版式导出依赖），旧缓存自动失效
// 3：新增 formula 块（latex）与行内公式占位（math / ttext），旧缓存自动失效
// 4：新增 doc_meta（PDF 文献元数据自动提取），旧缓存自动失效
// 5：版面重建对齐 3.5.2（竖向空白带分栏、公式/表格/文献/作者分类、图表阅读顺序）
// 6：行聚合 / 字号语义 / 表格识别二次对齐（左右栏负间距、墨迹高度、数字密度）
// 7：标题基准字号按字符数加权 + 表格误判收紧，旧缓存自动失效
// 8：新增 cover_rect（含字形 descent），修复译页基线以下的小黑点
// 9：摘要标题单独识别为 heading（常与正文同号，字号规则会漏掉）
// 10：标题拆行合并（+ 行内上下标 / 根号按文本项坐标修正），旧缓存自动失效
// 11：修正过公式的块 ID 带全文哈希，避免复用旧译文；旧缓存自动失效
// 12：块 ID 保持稳定（批注锚点不丢），译文改用 tkey 失效；旧缓存自动失效
// 13：输出结构分析 / 关系图 / 参考文献（section_path / ref_ids / cites 等），旧缓存自动失效
// 14：参考文献按整段拼接后再切条目（作者-年份），旧缓存自动失效
// 15：作者-年份切分收紧到句末边界，避免把第二作者当成新条目
// 16：参考文献回填 cited 统计（作者-年份引用），旧缓存自动失效
// 17：参考文献按「姓氏, 名缩写」切分并合并行尾连字符，旧缓存自动失效
const TS_SCHEMA_VERSION = 17;
const MAX_PARSE_PAGES = 1000;
const MAX_FILE_MB = 200;
export const RICH_DOC_EXT = new Set([".pdf", ".docx", ".pptx"]);
/** Word / PPT 的伪分页：每 10 段一页，只用于目录跳转与进度。 */
const DOC_PARAGRAPHS_PER_PAGE = 10;
/** Word / PPT 没有原页坐标，版面只能降级成段落流。 */
const DOC_LAYOUT_WARN = "Word / PPT 没有原页坐标，版面已降级为段落流（图表与原始版式不还原）";

export class ReaderError extends Error {}

/** 校验一个已解析的绝对路径是否可交给阅读器（文件存在、类型与大小符合）。 */
export function validateDocPath(abs: string, label: unknown): string {
  let isDir = false;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    isDir = false;
  }
  if (isDir) throw new ReaderError("这是目录，不是文件");
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new ReaderError("文件不存在：" + String(label ?? ""));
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

/** 沙箱内可阅读文档的绝对路径。只允许读，且必须真的是文件。 */
export function resolveDoc(sandbox: unknown, relIn: unknown): string {
  let abs: string;
  try {
    abs = resolvePath(sandbox, relIn, true, true);
  } catch (e) {
    const msg = e instanceof SandboxError ? e.message : (e as Error).message;
    throw new ReaderError(msg);
  }
  return validateDocPath(abs, relIn);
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

// 2：术语支持 layer / locked / variants / domain，并记录 changed_terms
export const GLOSSARY_VERSION = 2;

function glossaryPath(absPath: string, lang: string): string {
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

function cleanTerm(raw: unknown, fallback: GlossaryTerm["layer"]): GlossaryTerm | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const it = raw as Dict;
  const src = String(it["src"] ?? "").trim();
  const dst = String(it["dst"] ?? "").trim();
  if (!src || !dst) return null;
  const layerRaw = String(it["layer"] ?? "");
  const layer: GlossaryTerm["layer"] = layerRaw === "user" || layerRaw === "domain"
    || layerRaw === "auto" ? layerRaw : fallback;
  const term: GlossaryTerm = { src: src.slice(0, 120), dst: dst.slice(0, 120), layer };
  if (it["locked"] === true) term.locked = true;
  if (Array.isArray(it["variants"])) {
    const variants = (it["variants"] as unknown[])
      .map((v) => String(v).trim()).filter(Boolean).slice(0, 8);
    if (variants.length) term.variants = variants;
  }
  const domain = String(it["domain"] ?? "").trim();
  if (domain) term.domain = domain;
  return term;
}

/** 术语列表清洗：去空、按 canonicalTerm 去重、限制字段长度。 */
function normalizeTerms(
  raw: unknown, fallback: GlossaryTerm["layer"] = "auto",
): GlossaryTerm[] {
  const out: GlossaryTerm[] = [];
  const seen = new Set<string>();
  for (const it of Array.isArray(raw) ? raw : []) {
    const term = cleanTerm(it, fallback);
    if (!term) continue;
    const key = canonicalTerm(term.src);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(term);
  }
  return out;
}

function userGlossaryPath(lang: string): string {
  const safe = lang.replace(/[^0-9A-Za-z._-]+/g, "_").slice(0, 40) || "zh";
  return join(DATA_DIR, "glossary", `user_${safe}.json`);
}

function domainGlossaryPath(domain: string, lang: string): string | null {
  const key = domain.replace(/[^0-9A-Za-z._-]+/g, "_").slice(0, 40);
  if (!key) return null;
  const safeLang = lang.replace(/[^0-9A-Za-z._-]+/g, "_").slice(0, 40) || "zh";
  const override = join(DATA_DIR, "glossary", `domain_${key}_${safeLang}.json`);
  if (existsSync(override)) return override;
  const builtin = join(RESOURCES_DIR, "glossary", `${key}.json`);
  return existsSync(builtin) ? builtin : null;
}

export function loadUserGlossary(lang: string): GlossaryTerm[] {
  return normalizeTerms(readJsonFile(userGlossaryPath(lang))["terms"], "user");
}

/** 保存全局用户术语（跨文档生效）。 */
export function saveUserGlossary(lang: string, terms: unknown): GlossaryTerm[] {
  const clean = normalizeTerms(terms, "user");
  const fp = userGlossaryPath(lang);
  try {
    mkdirSync(dirname(fp), { recursive: true });
    writeFileSync(fp, JSON.stringify({ lang, terms: clean, at: Date.now() / 1000 }), "utf8");
  } catch {
    /* 写失败不影响内存结果 */
  }
  return clean;
}

/** 领域术语包：优先 data/glossary 的用户覆盖，其次 resources/glossary 内置包。 */
function loadDomainGlossary(domain: string, lang: string): GlossaryTerm[] {
  const fp = domainGlossaryPath(domain, lang);
  return fp ? normalizeTerms(readJsonFile(fp)["terms"], "domain") : [];
}

export function loadGlossary(absPath: string, lang: string): Dict {
  const data = readJsonFile(glossaryPath(absPath, lang));
  return {
    ...data,
    version: Number(data["version"]) || GLOSSARY_VERSION,
    rev: Number(data["rev"]) || 0,
    terms: normalizeTerms(data["terms"], "auto"),
    title: String(data["title"] ?? ""),
    domain: String(data["domain"] ?? ""),
    changed_terms: Array.isArray(data["changed_terms"])
      ? (data["changed_terms"] as unknown[]).map((v) => String(v)).filter(Boolean)
      : [],
  };
}

/** 保存人工编辑后的术语表；changed_terms 供翻译层只重译受影响块。 */
export function saveGlossary(
  absPath: string, lang: string, terms: unknown, opts: { domain?: string; title?: string } = {},
): Dict {
  const model = (String(loadConfig()["chat_model"] ?? "").trim()) || "chat";
  const fp = glossaryPath(absPath, lang);
  const cur = loadGlossary(absPath, lang);
  const clean = normalizeTerms(terms, "user");
  const before = new Map<string, string>();
  for (const t of cur.terms as GlossaryTerm[]) before.set(canonicalTerm(t.src), t.dst);
  const after = new Map<string, string>();
  for (const t of clean) after.set(canonicalTerm(t.src), t.dst);
  const changed: string[] = [];
  for (const [key, dst] of after) {
    if (before.get(key) === dst) continue;
    const hit = clean.find((t) => canonicalTerm(t.src) === key);
    if (hit) changed.push(hit.src);
  }
  for (const [key] of before) {
    if (after.has(key)) continue;
    const old = (cur.terms as GlossaryTerm[]).find((t) => canonicalTerm(t.src) === key);
    if (old) changed.push(old.src);
  }
  // 调用方没传 domain / title 时保留原值；不能因为空字符串把已有领域清掉。
  const domain = String(opts.domain ?? "").trim() || String(cur["domain"] ?? "").trim();
  const title = String(opts.title ?? "").trim() || String(cur["title"] ?? "").trim();
  const data = {
    ...cur,
    version: GLOSSARY_VERSION,
    rev: (Number(cur["rev"]) || 0) + 1,
    lang,
    model,
    domain,
    title,
    terms: clean,
    changed_terms: Array.from(new Set(changed)).slice(0, 120),
    at: Date.now() / 1000,
  };
  try {
    mkdirSync(join(DATA_DIR, "reader", docKey(absPath)), { recursive: true });
    writeFileSync(fp, JSON.stringify(data), "utf8");
  } catch {
    /* 写失败不throw，接口仍返回内存结果 */
  }
  return data;
}

/** 三层合并后的术语与版本（翻译与 UI 共用，不写盘）。 */
export function mergedGlossary(
  absPath: string, lang: string, domainIn?: string,
): { terms: GlossaryTerm[]; version: string; domain: string; changed_terms: string[] } {
  const doc = loadGlossary(absPath, lang);
  const domain = String(domainIn ?? doc["domain"] ?? "").trim();
  const terms = mergeGlossary({
    user: loadUserGlossary(lang),
    domain: domain ? loadDomainGlossary(domain, lang) : [],
    auto: doc.terms as GlossaryTerm[],
  });
  return {
    terms,
    version: glossaryVersion(terms),
    domain,
    changed_terms: (doc["changed_terms"] as string[]) ?? [],
  };
}

const DOMAIN_HINTS: Record<string, string[]> = {
  math: [
    "theorem", "lemma", "corollary", "polynomial", "matrix", "geometry", "homography",
    "equation", "manifold", "topology", "algebra", "optimization", "perspective",
  ],
  cs: [
    "neural", "network", "transformer", "learning", "dataset", "algorithm", "attention",
    "classification", "segmentation", "detection", "embedding", "language model",
  ],
  bio: [
    "protein", "cell", "gene", "clinical", "patient", "expression", "molecular", "enzyme",
  ],
};

/** 领域推断：标题 + 正文关键词打分，命中不足 2 次返回空串。 */
export function inferDomain(blocks: Dict[], title = ""): string {
  const parts = [title];
  let used = 0;
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== "object") continue;
    const text = String(b["text"] ?? "");
    if (!text) continue;
    parts.push(text);
    used += text.length;
    if (used > 24000) break;
  }
  const hay = parts.join(" ").toLowerCase();
  let best = "";
  let bestScore = 0;
  for (const [domain, words] of Object.entries(DOMAIN_HINTS)) {
    let score = 0;
    for (const w of words) {
      if (hay.includes(w)) score += 1;
    }
    if (score > bestScore) { bestScore = score; best = domain; }
  }
  return bestScore >= 2 ? best : "";
}

/** 解析完成后补结构 / 关系 / 参考文献，写入 meta 并就地补 block 字段。 */
function enrichStructure(meta: Dict): void {
  const blocks = Array.isArray(meta["blocks"]) ? meta["blocks"] as Dict[] : [];
  if (!blocks.length) return;
  meta["structure"] = analyzeStructure(blocks);
  meta["relations"] = buildRelations(blocks);
  // linkCitations 会返回带 cited 统计的新对象，不能用原始 references 覆盖。
  meta["references"] = linkCitations(blocks, parseReferences(blocks));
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

// ---------------------------------------------------------------- 版面分类（对齐 3.5.2）
/** 数学符号表：用于判断「这一段像不像公式」。括号 / 斜杠 / 百分号太常见，单列强符号。 */
const MATH_CHARS = new Set(Array.from(
  "=+-−×÷±∓≤≥≠≈≡∝∞∑∏∫∬∮√∂∇∈∉⊂⊃⊆⊇∪∩∀∃¬∧∨⇒⇔→←↔²³"
  + "αβγδεζηθικλμνξοπρστυφχψωΓΔΘΛΞΠΣΦΨΩ·^_{}[]()<>|/\\%"));
const NUM_RE = /\d+(?:\.\d+)?/g;
const WORD_RE = /[A-Za-z]{2,}/g;
const TABLE_MATH_RE = /[=≤≥≠≈∈∉⊂⊆∪∩→←↔·√∑∏∫]/;
const TABLE_STOP_RE = /\b(?:the|and|of|to|is|are|we|with|for|from|that|this|then|where|let|be|by|on|in)\b/gi;
const CAPTION_RE = /^(?:figure|fig\.|table|tab\.|图|表)\s*\d+/i;
const THEOREM_RE = /^(?:theorem|lemma|corollary|proposition|definition|conjecture|claim|remark|example|proof|assumption)\b|^problem\s+(?:statement|\d)|^(?:定理|引理|推论|定义|命题|证明|注|例)\s*\d*/i;
const LATEX_SRC_RE = /\\label|\\begin\s*\{|\\frac|\\text\s*\{/;
const HEAD_MATH_RE = /[=∈∉⊂⊆∪∩→←↔⇒⇐∼⊤∂√∑∏∫]/;
const HEAD_PROSE_RE = /[A-Za-z]\.\s+[A-Z]/;
const HEAD_END_FUNC_RE = /\b(?:by|with|the|on|in|that|this|gives|is|are|we|our|its|which|when|where|how|than|as|from|into|at|and|or|image|methods)\W*$/i;
const ABSTRACT_RE = /^(?:abstract|摘要)\b/i;
const REF_HEAD_RE = /^(?:references|bibliography|参考文献|參考文獻)\b/i;
const REF_HEAD_ONLY_RE = /^(?:references|bibliography|参考文献|參考文獻)\s*[:：]?$/i;
const REF_ENTRY_RE = /^\[\d+\]/;
const AFFIL_RE = /@|https?:\/\/|doi\.org|\b(?:University|Universit[äaé]t|Department|Institute|Faculty|School|College|Laboratory|Laboratoire|CNRS|Politecnico|Academy)\b/i;
const META_SKIP_RE = /^(?:This (?:CVPR|ICCV|ECCV|WACV|BMVC|ACCV) paper is the Open Access version|Except for this watermark|the final published version|International Journal of\s*Computer\s*Vision\s*\(\d{4}\))|https?:\/\/doi\.org|Received:|Accepted:|Published online|© The Author|arXiv:\d/i;

function mathRatio(text: string): number {
  const body = Array.from(text).filter((c) => !/\s/.test(c));
  if (!body.length) return 0;
  return body.filter((c) => MATH_CHARS.has(c)).length / body.length;
}

/** 表格行：短、数字多、词少，且不像公式 / 正常句子。 */
function looksTableRow(text: string): boolean {
  const t = text || "";
  if (t.length > 240 || CAPTION_RE.test(t)) return false;
  const nums = t.match(NUM_RE) ?? [];
  const words = t.match(WORD_RE) ?? [];
  if (nums.length < 5 || words.length > 8) return false;
  if (/^(?:Theorem|Lemma|Definition|Corollary|Proposition|Remark|Example|Problem)\s+\d/i.test(t)) {
    return false;
  }
  if (TABLE_MATH_RE.test(t) || (t.match(TABLE_STOP_RE)?.length ?? 0) >= 2) return false;
  if (words.length >= 8 && /[.。]$/.test(t.trimEnd())) return false;
  return true;
}

/** 这一行是不是纯公式行：用来把分式的分子 / 分母 / 编号并进同一段。 */
function lineIsMathy(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return false;
  if (/[A-Za-z]{2,}/.test(t)) return false;
  return /[=≤≥≠<>+−×÷^_√∑∏∫∈∉⊆⊂∪∩·()\[\]{},;]/.test(t);
}

/** 成对的 ⌊…⌋ / ⌈…⌉ 保留；被拆到正文行里的孤立括号删掉。 */
function dropUnmatchedFloors(text: string): string {
  const stack: number[] = [];
  const drop = new Set<number>();
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "⌊" || ch === "⌈") stack.push(i);
    else if (ch === "⌋" || ch === "⌉") {
      if (stack.length) stack.pop();
      else drop.add(i);
    }
  }
  for (const i of stack) drop.add(i);
  if (!drop.size) return text;
  let out = "";
  for (let i = 0; i < text.length; i += 1) if (!drop.has(i)) out += text[i];
  return out;
}

/**
 * PDF 文本层把数学字形映射成了普通字母：⌊/⌈/⌋/⌉ 常被提取成 b/d/c/e。
 * 依据原始文本项的坐标（根号、上标单独成项）在行内做保守修正，
 * 只处理有明确数学信号的模式（根号 / 除号 / 单变量 + c/e），不改普通英文。
 */
function repairMathText(raw: string): string {
  let t = raw;
  if (!t || !/[√≤≥∈⊆⊂∑∏⌊⌋]/u.test(t)) return t;
  // ⌊√n⌋ / ⌈√n⌉：b√nc、d√ne、b2√nc、b√ nc
  t = t.replace(
    /(?<![A-Za-z])([bd])\s*(?:\d\s*)?√\s*([A-Za-z0-9]{1,3})\s*([ce])(?![A-Za-z])/g,
    (_m, l: string, inner: string, r: string) =>
      `${l === "b" ? "⌊" : "⌈"}√${inner}${r === "c" ? "⌋" : "⌉"}`,
  );
  // ⌊n/a⌋：没有根号，但内部带除号
  t = t.replace(
    /(?<![A-Za-z])([bd])\s*([A-Za-z0-9]\s*\/\s*[A-Za-z0-9])\s*([ce])(?![A-Za-z])/g,
    (_m, l: string, inner: string, r: string) =>
      `${l === "b" ? "⌊" : "⌈"}${inner.replace(/\s+/g, "")}${r === "c" ? "⌋" : "⌉"}`,
  );
  // ⌊n⌋：单变量 + c/e（避免 because / due 这类普通词）
  t = t.replace(
    /(?<![A-Za-z])([bd])\s*([nmraxkj])\s*([ce])(?![A-Za-z])/g,
    (_m, l: string, inner: string, r: string) =>
      `${l === "b" ? "⌊" : "⌈"}${inner}${r === "c" ? "⌋" : "⌉"}`,
  );
  // 落单的 √（根号与操作数被拆到了相邻行）：前后都没有操作数时才删掉
  t = t.replace(/(^|[\s(（:：,，;；.。])√(?=\s|$|[\s)）:：,，;；.。])/g, "$1");
  t = t.replace(/([A-Za-z])√(?=\s|$|[\s)）:：,，;；.。])/g, "$1");
  t = dropUnmatchedFloors(t);
  return t;
}

function normBlockText(text: unknown): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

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
  figure?: boolean;
  /** 原始文本项：stitchRows 需要按 x 重建上下标 / 根号所在的文本顺序。 */
  items?: TextItem[];
  /** 文本被行内公式修正过：块 ID 要带上全文，避免复用旧的（含乱码的）译文。 */
  repaired?: boolean;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** 块 ID：页 + 合并后的四边 + 文本前 40 字；标题合并后重算，旧译文自然失效。 */
function blockId(pageNo: number, rect: number[], text: string): string {
  return `p${pageNo}b` + createHash("sha1")
    .update(`${pageNo}|[${rect.join(", ")}]|${text.slice(0, 40)}`, "utf8")
    .digest("hex").slice(0, 10);
}

/** 修正过公式的块：译文缓存键带全文哈希，避免复用旧（含乱码）译文；id 保持稳定给批注用。 */
function transKey(id: string, text: string): string {
  return `${id}~${createHash("sha1").update(text, "utf8").digest("hex").slice(0, 8)}`;
}

/** 过滤 PDF 里的不可见文本层（CVPR/ICCV 常见：宽度不到 0.1pt 的 LaTeX 源码）。 */
function filterHiddenItems(items: TextItem[]): TextItem[] {
  const kept: TextItem[] = [];
  const hidden: TextItem[] = [];
  for (const it of items) {
    if (!it || typeof it.str !== "string" || !it.str.trim()) {
      kept.push(it);
      continue;
    }
    const h = it.height || 0;
    if (h >= 2 && it.width <= Math.max(0.10, 0.07 * h)) hidden.push(it);
    else kept.push(it);
  }
  // 整页都是不可见层（扫描 OCR 等）时不能全丢，否则读不到任何文字
  return hidden.length > kept.length ? [...kept, ...hidden] : kept;
}

/** 字号众数：按字符数加权，避免下标 / 上标等短片段把整行字号拉低。 */
function weightedMode(values: Array<[number, number]>, fallback = 10): number {
  let best = 0;
  let bestW = 0;
  for (const [v, w] of values) {
    if (!(v > 0)) continue;
    if (w > bestW || (w === bestW && v > best)) {
      best = v;
      bestW = w;
    }
  }
  return best || fallback;
}

/** 同一基线的 text item → 视觉行。 */
/** unpdf 的 fontSize / height 是 em 大小；3.5.2 的 block.size 是字形墨迹高度（≈0.55em）。 */
const INK_RATIO = 0.55;

function buildLines(items: TextItem[], pageH: number): Line[] {
  const valid = items.filter((it) => it && typeof it.str === "string");
  const sizeOf = (it: TextItem): number => (
    (it.fontSize && it.fontSize > 0 ? it.fontSize : (it.height || 10)) * INK_RATIO
  );
  const heights = valid.map(sizeOf).sort((a, b) => a - b);
  // 容差用全页字号中位数：同一行内字号忽大忽小会让容差跟着抖
  const tol = Math.max(2, 0.45 * (heights[Math.floor(heights.length / 2)] || 10));

  // 先按基线分桶。不能边扫边合并：左右两栏的基线可能差 0.05pt，
  // 排序后右栏先到，左栏会以「负间距」被粘到同一行，整页被并成一块。
  const buckets: Array<{ cy: number; items: TextItem[] }> = [];
  for (const it of valid.sort((a, b) => (b.y - a.y) || (a.x - b.x))) {
    const last = buckets[buckets.length - 1];
    if (last && Math.abs(last.cy - it.y) <= tol) last.items.push(it);
    else buckets.push({ cy: it.y, items: [it] });
  }

  const lines: Line[] = [];
  for (const bucket of buckets) {
    const row = bucket.items.sort((a, b) => a.x - b.x);
    let cur: TextItem[] = [];
    const flush = (): void => {
      if (!cur.length) return;
      const xs = cur.map((it) => it.x);
      const xe = cur.map((it) => it.x + it.width);
      const tops = cur.map((it) => {
        const bottom = pageH - it.y;
        return bottom - (it.height > 0 ? it.height : sizeOf(it));
      });
      const bottoms = cur.map((it) => pageH - it.y);
      const size = weightedMode(cur.map((it) => [
        Math.round(sizeOf(it) * 10) / 10, Math.max(1, it.str.length),
      ]));
      let text = "";
      let lastX = 0;
      for (const it of cur) {
        if (!text) {
          text = it.str;
        } else {
          const gap = it.x - lastX;
          let piece = it.str;
          if (text && gap > Math.max(1, size * 0.2)
            && !/\s$/.test(text) && !/^\s/.test(piece)) {
            piece = " " + piece;
          }
          text += piece;
        }
        lastX = it.x + it.width;
      }
      lines.push({
        y: cur[0]!.y, size, lastX, text,
        x0: Math.min(...xs), x1: Math.max(...xe),
        top: Math.min(...tops), bottom: Math.max(...bottoms),
        items: cur.slice(),
      });
      cur = [];
    };
    for (const it of row) {
      if (!cur.length) {
        cur = [it];
        continue;
      }
      const prev = cur[cur.length - 1]!;
      const gap = it.x - (prev.x + prev.width);
      // 同一基线上的大空隙（双栏栏距 / 公式前后）必须断开成独立行段
      if (gap > Math.max(1.2 * Math.max(sizeOf(it), sizeOf(prev)), 8)) {
        flush();
        cur = [it];
      } else {
        cur.push(it);
      }
    }
    flush();
  }
  return lines.sort((a, b) => (a.top - b.top) || (a.x0 - b.x0));
}

/**
 * 双栏分界：把页面按 6pt 切成横向条带，统计「这条竖线上有多少条带是空的」。
 * 真正的栏间空带在绝大多数条带里都没有字；单栏正文则几乎每条带都压过页面中段。
 * 只数行段是不够的：一行常被切成多个词段，任何位置都会有一堆段落在两侧。
 */
function columnBoundary(lines: Line[], pageW: number): number | null {
  // 整宽元素（跨栏标题 / 表格 / 公式）本来就会压过页面中段，不能参与空带统计，
  // 否则一页里有几张宽表就再也判不出双栏。
  const body = lines.filter((l) => l.text.trim() && (l.x1 - l.x0) <= pageW * 0.72);
  if (body.length < 10) return null;
  const top = Math.min(...body.map((l) => l.top));
  const ybin = 6;
  const bins = new Map<number, Array<[number, number]>>();
  for (const s of body) {
    const a = Math.floor((s.top - top) / ybin);
    const b = Math.floor((s.bottom - top) / ybin);
    for (let i = a; i <= b; i += 1) {
      const arr = bins.get(i) ?? [];
      arr.push([s.x0, s.x1]);
      bins.set(i, arr);
    }
  }
  const total = Math.max(1, bins.size);
  const lo = Math.trunc(pageW * 0.30);
  const hi = Math.trunc(pageW * 0.70);
  let bestX: number | null = null;
  let bestGap = 0;
  for (let x = lo; x <= hi; x += 1) {
    let gap = 0;
    let left = 0;
    let right = 0;
    for (const items of bins.values()) {
      let covered = false;
      let hasL = false;
      let hasR = false;
      for (const [a, b] of items) {
        if (a < x + 2 && b > x - 2) covered = true;
        if (b <= x + 2) hasL = true;
        if (a >= x - 2) hasR = true;
      }
      if (hasL) left += 1;
      if (hasR) right += 1;
      if (!covered) gap += 1;
    }
    if (left < 0.5 * total || right < 0.5 * total) continue;
    const ratio = gap / total;
    if (ratio > bestGap) {
      bestX = x;
      bestGap = ratio;
    }
  }
  return bestX !== null && bestGap >= 0.65 ? bestX : null;
}

/** 行尾软连字符 / 断词续接；CJK 之间不加空格。 */
function joinLines(lines: string[]): string {
  let text = "";
  for (const ln of lines) {
    if (!text) {
      text = ln;
      continue;
    }
    if (/[-\u00ad]$/.test(text)) {
      const m = /(\S+)[-\u00ad]$/.exec(text);
      const token = m?.[1] ?? "";
      const keep = (text.endsWith("-") && !text.endsWith("\u00ad")) || token.includes("-");
      if (/^[a-z]/.test(ln) || CJK_RE.test(ln.slice(0, 1))) {
        text = keep ? text + ln : text.slice(0, -1) + ln;
      } else {
        text += " " + ln;
      }
    } else if (CJK_RE.test(text.slice(-1)) || CJK_RE.test(ln.slice(0, 1))) {
      text += ln;
    } else {
      text += " " + ln;
    }
  }
  let out = text.replace(/\s{2,}/g, " ").trim();
  // PDF 里常见「教 育 背 景」这种字间空格（排版工具按字定位）：中文之间不保留空格
  out = out.replace(
    /(?<=[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af])\s+(?=[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af])/g,
    "",
  );
  out = out.replace(/\s+([,.;:!?])/g, "$1");
  if (out.includes("http")) {
    out = out.replace(/(https?)\s*:\s*\/\s*\/\s*/g, "$1://").replace(/\s*\/\s*/g, "/");
  }
  out = out.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
  return out.replace(/\u00ad/g, "").trim();
}

/**
 * 视觉行 → 段落块（同一栏内按字号 / 行距合并）。
 * rect 用左上角原点（点单位），lines 是视觉行数；图表行原地产出 figure 块。
 */
function blocksFromLines(
  lines: Line[], pageNo: number, col: number, ids: { f: number },
): Dict[] {
  const ordered = lines.slice().sort((a, b) => (a.top - b.top) || (a.x0 - b.x0));
  const body = ordered.filter((l) => !l.figure);
  const sizes = body.map((l) => l.size).sort((a, b) => a - b);
  const base = sizes[Math.max(0, Math.floor(sizes.length * 0.3))] || 10;
  const left = body.length ? Math.min(...body.map((l) => l.x0)) : 0;
  const right = body.length ? Math.max(...body.map((l) => l.x1)) : 0;

  const blocks: Dict[] = [];
  interface Cur {
    lines: string[];
    size: number;
    rows: number;
    x0: number;
    x1: number;
    top: number;
    bottom: number;
    lastX1: number;
    repaired: boolean;
  }
  let cur: Cur | null = null;
  const flush = (): void => {
    if (!cur) return;
    const text = joinLines(cur.lines);
    if (text) {
      const rect = [round2(cur.x0), round2(cur.top), round2(cur.x1), round2(cur.bottom)];
      const id = blockId(pageNo, rect, text);
      const block: Dict = {
        id, page: pageNo, kind: "text", text, size: round1(cur.size),
        lines: cur.rows, col, rect, parts: [{ page: pageNo, rect }],
      };
      if (cur.repaired) block["tkey"] = transKey(id, text);
      // unpdf 的 y 是基线：rect.bottom 卡在基线上，逗号/括号/下标的 descent 会露在
      // 白块下方，译页看起来像一排小黑点。cover_rect 只给遮盖/白块用，不动排版 rect。
      const cover = [rect[0], rect[1], rect[2], round2(rect[3] + cur.size * 0.62 + 0.4)];
      block["cover_rect"] = cover;
      annotateFormula(block, text);
      blocks.push(block);
    }
    cur = null;
  };

  for (const ln of ordered) {
    if (ln.figure) {
      flush();
      ids.f += 1;
      const rect = [round2(ln.x0), round2(ln.top), round2(ln.x1), round2(ln.bottom)];
      blocks.push({
        id: `p${pageNo}f${ids.f}`, page: pageNo, kind: "figure", text: "",
        size: 0, lines: 0, col, rect, parts: [{ page: pageNo, rect }],
      });
      continue;
    }
    const text = ln.text.trim();
    if (!text) continue;
    if (cur) {
      const gap = ln.top - cur.bottom;
      // 同一行的段落之间必须横向有重叠：单栏页里的浮动表格 / 侧栏
      // 与正文在同一高度，但横向完全分开，不能并成一段。
      const hgap = Math.max(cur.x0 - ln.x1, ln.x0 - cur.x1);
      const disjoint = hgap > Math.max(4, 2.5 * base);
      const indent = ln.x0 > cur.x0 + Math.max(2.5, 0.8 * base);
      const shortPrev = cur.lastX1 < right - 0.4 * Math.max(1, right - left);
      const prev = cur.lines[cur.lines.length - 1] ?? "";
      const hyphen = /[-\u00ad]$/.test(prev);
      const bullet = /^\s*([•·\-–—*]|\(?\d+[.)])\s/.test(cur.lines[0] ?? "");
      let same = !disjoint && (hyphen || (
        gap <= Math.max(3.5, 0.8 * base)
        && ln.size < base * 1.35 && cur.size < base * 1.35
        && !(indent && gap > 0.25 * base && !bullet)
        && !(shortPrev && gap > 0.5 * base && !bullet)
      ));
      // 二维公式（分式 / 多重求和）：分子、分母、编号紧挨着，字号还可能不同；
      // 两行都是纯公式就并进同一块，后面的 formula 判定才能裁出完整一张图。
      if (!same && !disjoint && gap <= Math.max(6, 0.9 * base)
        && lineIsMathy(prev) && lineIsMathy(text)) {
        same = true;
      }
      if (same) {
        // 同一视觉行被切成多段（词间大间距）时只扩行带，不算新行，
        // 否则前端按行数反推行距会把字号压得极小。
        const minH = Math.min(ln.bottom - ln.top, cur.bottom - cur.top);
        const overlap = Math.min(ln.bottom, cur.bottom) - Math.max(ln.top, cur.top);
        const sameRow = minH > 0 && overlap > 0.45 * minH;
        cur.lines.push(text);
        if (!sameRow) cur.rows += 1;
        cur.x0 = Math.min(cur.x0, ln.x0);
        cur.x1 = Math.max(cur.x1, ln.x1);
        cur.top = Math.min(cur.top, ln.top);
        cur.bottom = Math.max(cur.bottom, ln.bottom);
        cur.lastX1 = ln.x1;
        cur.size = Math.max(cur.size, ln.size);
        cur.repaired = cur.repaired || !!ln.repaired;
        continue;
      }
      flush();
    }
    cur = {
      lines: [text], size: ln.size, rows: 1,
      x0: ln.x0, x1: ln.x1, top: ln.top, bottom: ln.bottom, lastX1: ln.x1,
      repaired: !!ln.repaired,
    };
  }
  flush();
  return blocks;
}

/** 把纵向重叠的行段缝成视觉行：上标 / 下标 / 字体切换会让同一行碎成多段。 */
/** 两个行段的文本项在水平方向紧贴（上标 / 根号紧挨前一个字形）。 */
function itemsAdjacent(a: Line, b: Line): boolean {
  const at = a.items ?? [];
  const bt = b.items ?? [];
  for (const p of at) {
    if (!p.str.trim()) continue;
    const pe = p.x + p.width;
    for (const q of bt) {
      if (!q.str.trim()) continue;
      const em = Math.max(Number(p.fontSize) || 10, Number(q.fontSize) || 10);
      if (Math.abs(p.y - q.y) > em * 1.1) continue;
      if (Math.max(p.x - (q.x + q.width), q.x - pe) <= 1.6) return true;
    }
  }
  return false;
}

/** 上标 / 根号这类小碎片：字号或高度明显偏小，或基线明显偏移。 */
function scriptFragment(a: Line, b: Line): boolean {
  const ha = a.bottom - a.top;
  const hb = b.bottom - b.top;
  if (ha <= 0 || hb <= 0) return false;
  const short = a.text.trim().length <= 3 || a.items?.length === 1;
  const smaller = ha < hb * 0.92 || a.size < b.size * 0.85;
  const shifted = Math.abs(a.y - b.y) > Math.max(a.size, b.size) * 1.2;
  return short && (smaller || shifted) && b.text.trim().length > a.text.trim().length;
}

/** 统计一行每个文本项在行文本里的起始偏移（用于把上标 / 根号插回正确字间位置）。 */
function itemTextOffsets(line: Line): { text: string; starts: number[] } {
  const items = line.items ?? [];
  let text = "";
  const starts: number[] = [];
  let lastX = 0;
  for (const it of items) {
    starts.push(text.length);
    if (!it.str) continue;
    let piece = it.str;
    if (text) {
      const gap = it.x - lastX;
      if (gap > Math.max(1, line.size * 0.2) && !/\s$/.test(text) && !/^\s/.test(piece)) {
        piece = " " + piece;
      }
    }
    text += piece;
    lastX = it.x + it.width;
  }
  return { text, starts };
}

/**
 * 把上标 / 根号这类「独立成行的小碎片」按字形位置插回基行文本。
 *
 * PDF 里 m² 的 2、⌊√n⌋ 的 √ 常与基行不在同一基线，单独成行；直接按 x0 拼到
 * 行尾会出现 “m = b2 nc”。这里先用「水平边界紧贴」认领基行，再按文本项偏移插入。
 */
function attachScriptFragments(lines: Line[]): Line[] {
  const sorted = lines.slice().sort((a, b) => (a.top - b.top) || (a.x0 - b.x0));
  const fragsByOwner = new Map<Line, Line[]>();
  for (const frag of sorted) {
    if (frag.figure || !frag.items?.length || frag.text.trim().length > 2) continue;
    let owner: Line | null = null;
    let bestDy = Infinity;
    for (const base of sorted) {
      if (base === frag || base.figure || !base.items?.length) continue;
      if (!scriptFragment(frag, base) || !itemsAdjacent(frag, base)) continue;
      const dy = Math.abs(frag.y - base.y);
      if (dy < bestDy) {
        bestDy = dy;
        owner = base;
      }
    }
    if (!owner) continue;
    const list = fragsByOwner.get(owner) ?? [];
    list.push(frag);
    fragsByOwner.set(owner, list);
  }
  const used = new Set<Line>();
  for (const [owner, frags] of fragsByOwner) {
    const rec = itemTextOffsets(owner);
    const ownerItems = owner.items ?? [];
    const marks = frags.map((frag) => {
      const fid = frag.items![0]!;
      let off = 0;
      for (let i = 0; i < ownerItems.length; i += 1) {
        const it = ownerItems[i]!;
        if (it.x + it.width <= fid.x + 1.6) {
          off = rec.starts[i]! + it.str.length;
        }
      }
      return { frag, off, fid };
    }).sort((a, b) => (a.off - b.off) || (a.frag.x0 - b.frag.x0));
    let text = rec.text;
    let shift = 0;
    for (const m of marks) {
      const off = m.off + shift;
      let piece = m.frag.text.trim();
      const em = Number(m.fid.fontSize) || 10;
      if (/^[23]$/.test(piece) && m.fid.y - owner.y > em * 0.25
        && /[A-Za-z)\]]$/.test(text.slice(0, off))) {
        piece = piece === "2" ? "²" : "³";
      }
      text = text.slice(0, off) + piece + text.slice(off);
      shift += piece.length;
      used.add(m.frag);
      owner.repaired = true;
      // 只扩横向：抬高 top 会让这一行和上一行在 stitchRows 里产生重叠，
      // 被误缝成同一行（正文顺序全乱）。
      owner.x0 = Math.min(owner.x0, m.frag.x0);
      owner.x1 = Math.max(owner.x1, m.frag.x1);
      owner.lastX = Math.max(owner.lastX, m.frag.lastX);
    }
    owner.text = text;
  }
  return sorted.filter((l) => !used.has(l));
}

function stitchRows(lines: Line[], boundary: number | null): Line[] {
  const body = lines.slice().sort((a, b) => (a.top - b.top) || (a.x0 - b.x0));
  const parent = body.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) {
      parent[r] = parent[parent[r]!]!;
      r = parent[r]!;
    }
    return r;
  };
  const union = (i: number, j: number): void => {
    const a = find(i);
    const b = find(j);
    if (a !== b) parent[b] = a;
  };
  const wide = (s: Line): boolean => (
    boundary !== null && s.x0 < boundary - 2 && s.x1 > boundary + 2
  );
  for (let i = 0; i < body.length; i += 1) {
    const a = body[i]!;
    if (wide(a)) continue;
    for (let j = i - 1; j >= 0 && j >= i - 30; j -= 1) {
      const b = body[j]!;
      if (b.bottom < a.top - 4) break;
      if (wide(b)) continue;
      // 有分栏时不能跨过分界缝合：左右两栏的行经常在同一高度
      if (boundary !== null
        && ((a.x0 + a.x1) / 2 < boundary) !== ((b.x0 + b.x1) / 2 < boundary)) {
        continue;
      }
      const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      const h = Math.min(a.bottom - a.top, b.bottom - b.top);
      const tall = Math.max(a.bottom - a.top, b.bottom - b.top);
      // 高度差太大说明是跨界的大符号（∑/大括号/分式），不能按重叠率缝
      if (h > 0 && overlap > 0.5 * h && tall <= 1.8 * h) {
        union(i, j);
        continue;
      }
      // 同一行的碎片：中心高度差很小、水平紧挨着
      const cy = Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2);
      const hgap = Math.max(a.x0 - b.x1, b.x0 - a.x1);
      const size = Math.max(a.size, b.size);
      if (size > 0 && cy < 0.6 * size && hgap < 2.5 * size) union(i, j);
    }
  }
  const groups = new Map<number, Line[]>();
  body.forEach((s, i) => {
    const r = find(i);
    const list = groups.get(r) ?? [];
    list.push(s);
    groups.set(r, list);
  });
  const out: Line[] = [];
  for (const g of groups.values()) {
    const sorted = g.slice().sort((a, b) => a.x0 - b.x0);
    const size = weightedMode(sorted.map((s) => [s.size, Math.max(1, s.text.length)]));
    let text = "";
    let lastX = -1e9;
    for (const s of sorted) {
      if (!s.text) continue;
      if (!text) {
        text = s.text;
      } else {
        const gap = s.x0 - lastX;
        let piece = s.text;
        if (gap > Math.max(1, s.size * 0.2)
          && !/\s$/.test(text) && !/^\s/.test(piece)) {
          piece = " " + piece;
        }
        text += piece;
      }
      lastX = s.x1;
    }
    const fixed = repairMathText(text);
    out.push({
      y: sorted[0]!.y,
      size: size || 10,
      lastX: Math.max(...sorted.map((s) => s.lastX)),
      text: fixed,
      x0: Math.min(...sorted.map((s) => s.x0)),
      x1: Math.max(...sorted.map((s) => s.x1)),
      top: Math.min(...sorted.map((s) => s.top)),
      bottom: Math.max(...sorted.map((s) => s.bottom)),
      repaired: fixed !== text || sorted.some((s) => s.repaired),
    });
  }
  return out.sort((a, b) => (a.top - b.top) || (a.x0 - b.x0));
}

/**
 * 一页的 text items + 图表 rect → 阅读流块。
 *
 * 双栏检测用「整页竖向空白带」而不是文本外接宽度：单栏数学论文的右对齐公式
 * 常被误算成右栏，导致正文与公式左右分家。判定成立后按「横向带 → 带内左/右栏」
 * 重排；整宽元素（标题 / 跨栏图）单独成带，图表跟着正文顺序走。
 */
function pageBlocks(
  items: TextItem[], pageNo: number, pageH: number, pageW: number, figures: number[][] = [],
): Dict[] {
  const clean = filterHiddenItems(items.filter((it) => it && typeof it.str === "string"));
  const bodyLines = attachScriptFragments(
    buildLines(clean, pageH).filter((l) => l.text.trim()),
  );
  const ids = { f: 0 };
  const figLines: Line[] = figures
    .filter((r) => Array.isArray(r) && r.length === 4)
    .map((r) => ({
      y: 0, size: 0, lastX: r[2], text: "",
      x0: r[0], x1: r[2], top: r[1], bottom: r[3], figure: true,
    }));
  const boundary = columnBoundary(bodyLines, pageW);
  // 分界判定用未缝合的行段（和 3.5.2 一致），排版前再缝上标 / 公式碎片
  const rows = stitchRows(bodyLines, boundary);
  if (boundary === null) {
    const all = [...rows, ...figLines].sort((a, b) => (a.top - b.top) || (a.x0 - b.x0));
    return blocksFromLines(all, pageNo, 0, ids);
  }
  const wide: Line[] = [];
  const narrow: Line[] = [];
  for (const r of [...rows, ...figLines]) {
    const crossing = r.x0 < boundary - 2 && r.x1 > boundary + 2;
    if (crossing || (r.x1 - r.x0) > pageW * 0.72) wide.push(r);
    else narrow.push(r);
  }
  wide.sort((a, b) => a.top - b.top);
  const bands: Array<{ wide: boolean; rows: Line[] }> = [];
  let cursor = 0;
  for (const w of wide) {
    bands.push({
      wide: false,
      rows: narrow.filter((r) => r.top >= cursor - 0.5 && r.top < w.top - 0.5),
    });
    bands.push({ wide: true, rows: [w] });
    cursor = w.bottom;
  }
  bands.push({ wide: false, rows: narrow.filter((r) => r.top >= cursor - 0.5) });
  const out: Dict[] = [];
  for (const band of bands) {
    if (!band.rows.length) continue;
    if (band.wide) {
      out.push(...blocksFromLines(band.rows, pageNo, 0, ids));
      continue;
    }
    const left = band.rows.filter((r) => (r.x0 + r.x1) / 2 < boundary);
    const right = band.rows.filter((r) => (r.x0 + r.x1) / 2 >= boundary);
    if (left.length) out.push(...blocksFromLines(left, pageNo, 1, ids));
    if (right.length) out.push(...blocksFromLines(right, pageNo, 2, ids));
  }
  return out;
}

// ---------------------------------------------------------------- 图表块

type Mat = [number, number, number, number, number, number];

/** pdf.js 的矩阵复合：先 m1 后 m2（与 Util.transform 一致）。 */
function matMul(m1: Mat, m2: Mat): Mat {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ] as Mat;
}

function matApply(m: Mat, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/**
 * 从页面绘制指令里找出被绘制的图片区域，产出 figure 块（page + rect）。
 *
 * 前端按 page / rect 懒裁图显示（`/api/reader/crop`），所以这里不需要解码图片；
 * 只跟踪 CTM 把单位方框映射回页面坐标，过滤掉图标级的小图与整页背景。
 */
async function pageFigures(
  page: PageLike, pageNo: number, pageH: number, pageW: number,
): Promise<Dict[]> {
  if (typeof page.getOperatorList !== "function") return [];
  let ops: { fnArray: number[]; argsArray: unknown[][] };
  try {
    ops = await page.getOperatorList();
  } catch {
    return [];
  }
  const out: Dict[] = [];
  const seen = new Set<string>();
  let ctm: Mat = [1, 0, 0, 1, 0, 0];
  const stack: Mat[] = [];
  for (let i = 0; i < ops.fnArray.length; i += 1) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i] ?? [];
    if (fn === OPS.save) {
      stack.push([...ctm] as Mat);
      continue;
    }
    if (fn === OPS.restore) {
      ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
      continue;
    }
    if (fn === OPS.transform) {
      const a = args as unknown as Mat;
      if (Array.isArray(a) && a.length === 6) ctm = matMul(ctm, a);
      continue;
    }
    if (fn !== OPS.paintImageXObject && fn !== OPS.paintInlineImageXObject
        && fn !== OPS.paintImageMaskXObject) {
      continue;
    }
    const pts = [matApply(ctm, 0, 0), matApply(ctm, 1, 0),
      matApply(ctm, 0, 1), matApply(ctm, 1, 1)];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const x0 = Math.max(0, Math.min(...xs));
    const x1 = Math.min(pageW, Math.max(...xs));
    const yTop = Math.min(pageH, Math.max(...ys));
    const yBottom = Math.max(0, Math.min(...ys));
    const w = x1 - x0;
    const h = yTop - yBottom;
    if (!(w >= 24 && h >= 24 && w * h >= 1600)) continue;
    if (w > pageW * 0.96 && h > pageH * 0.96) continue;   // 整页背景
    const rect = [round2(x0), round2(pageH - yTop), round2(x1), round2(pageH - yBottom)];
    const key = rect.map((n) => Math.round(n)).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    const block: Dict = {
      id: `p${pageNo}f${out.length + 1}`, page: pageNo, kind: "figure",
      text: "", size: 0, lines: 0, col: 0,
      rect, parts: [{ page: pageNo, rect }],
    };
    out.push(block);
    if (out.length >= 30) break;
  }
  return out;
}

/**
 * 标题判定：相对整页正文字号；编号章节允许与正文同号。
 * 结尾只看句号/问号/叹号：标题常以冒号结尾（「...{1,...,n}:」）。
 */
function looksHeading(text: string, size: number, base: number, lines: number): boolean {
  const words = text.match(WORD_RE) ?? [];
  const nums = text.match(NUM_RE) ?? [];
  const numbered = /^\d+(?:\.\d+)*\.?\s+[A-Z]/.test(text) && text.length <= 70;
  const bullet = /^\s*([•·\-–—*]|\(?\d+[.)])\s/.test(text) && !numbered;
  const letters = Array.from(text).filter((c) => /[A-Za-z]/.test(c)).length;
  const letterDensity = letters / Math.max(1, Array.from(text.replace(/\s+/g, "")).length);
  const sizeOk = size >= base * 1.05;
  const titleBig = size >= base * 1.25;
  const upperWords = words.filter((w) => w === w.toUpperCase() && w.length >= 2).length;
  const plainOk = text.length <= 80 && words.length >= 1 && lines <= 2
    && mathRatio(text) < 0.15
    && nums.length < 3 && letterDensity >= 0.45
    && !text.includes("@") && !LATEX_SRC_RE.test(text)
    && !HEAD_MATH_RE.test(text)
    && !/\[\d+\]/.test(text)
    && !HEAD_PROSE_RE.test(text)
    && !HEAD_END_FUNC_RE.test(text)
    && !(text.length < 8 && words.length <= 2)
    && !(upperWords >= 3 && words.length <= 6)
    && !(/[A-Z]{2,}/.test(text) && words.length <= 6)
    && !text.includes(" / ")
    && !/[.!?。！？;；,，]$/.test(text);
  if (!plainOk || bullet) return false;
  if (sizeOk && !(/^[a-z]/.test(text) && !titleBig)) return true;
  // 编号章节允许字号等于正文；但要是纯叙述/公式就不算
  return numbered && !HEAD_MATH_RE.test(text);
}

/** 表格块（可能已把多行表格并成一段）：数字密、词少、不是正文句子。 */
function looksTableBlock(text: string): boolean {
  const t = text || "";
  if (t.length > 2000 || CAPTION_RE.test(t)) return false;
  if (/^(?:Theorem|Lemma|Definition|Corollary|Proposition|Remark|Example|Problem)\s+\d/i.test(t)) {
    return false;
  }
  const nums = t.match(NUM_RE) ?? [];
  const words = t.match(WORD_RE) ?? [];
  const digits = Array.from(t).filter((c) => /[0-9]/.test(c)).length;
  const body = Array.from(t).filter((c) => !/\s/.test(c)).length;
  const digitRatio = digits / Math.max(1, body);
  // 表格单元格在 PDF 里常被拼成一长串数字（"0.1 82007955..."），
  // 数字总量足够多、密度足够高就按表格处理，不再依赖数字 token 个数。
  if (digits >= 8 && digitRatio >= 0.35) return true;
  if (nums.length < 8) return false;
  // 普通正文里也会出现公式 / 年份；只有「数字 token 明显多于词」才算表格
  return nums.length >= words.length * 2;
}

/** 本页正文基准字号：取「有实际内容的 text 块」里字符数最多的字号，避免公式碎片拉低。 */
function pageBodyBase(blocks: Dict[]): number {
  const weighted: Array<[number, number]> = [];
  for (const b of blocks) {
    if (String(b["kind"] ?? "") !== "text") continue;
    const t = String(b["text"] ?? "").trim();
    if (t.length < 30) continue;
    const size = Math.round((Number(b["size"]) || 0) * 10) / 10;
    if (size <= 0) continue;
    weighted.push([size, t.length]);
  }
  const best = weightedMode(weighted, 0);
  if (best > 0) return best;
  const all = blocks
    .filter((b) => String(b["text"] ?? "").trim())
    .map((b) => Number(b["size"]) || 0)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  return all[Math.max(0, Math.floor(all.length * 0.5))] || 10;
}

/**
 * 每页块分类（对齐 3.5.2 的 _make_block）：
 * 公式 / 表格 / 列表 / 标题 / 图注 / 定理；这些 kind 决定翻译是否跳过。
 */
function classifyBlocks(blocks: Dict[], pageBase: number): void {
  for (const b of blocks) {
    const kind = String(b["kind"] ?? "");
    if (kind === "figure" || kind === "formula" || kind === "hidden") continue;
    const text = String(b["text"] ?? "").trim();
    if (!text) continue;
    const rect = b["rect"] as number[] | undefined;
    const height = rect && rect.length === 4 ? rect[3] - rect[1] : 0;
    const lines = Number(b["lines"]) || 1;
    const words = text.match(WORD_RE) ?? [];
    const ratio = mathRatio(text);
    const numbered = /^\d+(?:\.\d+)*\.?\s+[A-Z]/.test(text) && text.length <= 70;
    const bullet = /^\s*([•·\-–—*]|\(?\d+[.)])\s/.test(text) && !numbered;
    let next = "text";
    if (!bullet && /[\uf8f1\uf8f2\uf8f3\uf8f4]/.test(text)) {
      // 大括号字形（cases / 分段函数）在 PDF 里是私用区字符：整块裁原图最保真
      next = "formula";
    } else if (!bullet && lines <= 1 && words.length <= 1
      && text.length <= 120 && ratio >= 0.18) {
      // 单行公式：几乎没有英文词、符号密度高
      next = "formula";
    } else if (!bullet && lines >= 2 && lines <= 8 && words.length <= 1
      && text.length <= 400 && height <= 300 && ratio >= 0.32) {
      // 多行公式组（align / cases / 矩阵）
      next = "formula";
    } else if (looksTableRow(text) || looksTableBlock(text)) {
      // 矩阵 / 多列数字网格：裁原页比显示打散的文本更保真
      next = ratio >= 0.10 ? "formula" : "table";
    } else if (bullet) {
      next = "list";
    } else if (/^(?:abstract|摘要)\s*[:：]?$/i.test(text)) {
      // 摘要标题常与正文同号，靠字号判不出来；单独保留，避免排版退化成正文
      next = "heading";
    } else if (looksHeading(text, Number(b["size"]) || 0, pageBase, lines)) {
      next = "heading";
    }
    // 少数 PDF 的不可见层字符宽度正常，整块是 LaTeX 命令的标记 hidden，稍后丢掉
    if ((text.match(/\\/g)?.length ?? 0) >= 2 && LATEX_SRC_RE.test(text)) {
      next = "hidden";
    }
    b["kind"] = next;
    if (next === "heading") {
      b["level"] = (Number(b["size"]) || 0) >= pageBase * 1.45 ? 1 : 2;
      delete b["role"];
    } else if (next === "text" || next === "list") {
      if (CAPTION_RE.test(text)) b["role"] = "caption";
      else if (THEOREM_RE.test(text)) b["role"] = "theorem";
    }
  }
}

/** 列表缩进：以本页正文最常见左边界为基准，按每级 ≈3% 页宽换算层级。 */
function markListIndent(blocks: Dict[], pageW: number): void {
  const xs: number[] = [];
  for (const b of blocks) {
    const rect = b["rect"] as number[] | undefined;
    if (!rect || rect.length !== 4) continue;
    if (b["kind"] === "text" || b["kind"] === "heading") xs.push(Math.round(rect[0]));
  }
  if (!xs.length) return;
  const freq = new Map<number, number>();
  for (const x of xs) freq.set(x, (freq.get(x) ?? 0) + 1);
  let left = xs[0]!;
  let best = 0;
  for (const [x, n] of freq) {
    if (n > best) {
      best = n;
      left = x;
    }
  }
  const unit = Math.max(8, pageW * 0.03);
  for (const b of blocks) {
    if (b["kind"] !== "list") continue;
    const rect = b["rect"] as number[] | undefined;
    if (!rect || rect.length !== 4) continue;
    b["indent"] = Math.max(0, Math.min(3, Math.round((rect[0] - left) / unit)));
  }
}

/**
 * 论文标题常被 PDF 拆成 2–3 行、每行一个 heading（3.5.2 也一样）。
 * 合并回一块：目录 / 阅读流 / 译页只出现一个标题，译页两行字号也一致。
 */
function mergeSplitHeadings(blocks: Dict[]): void {
  const out: Dict[] = [];
  for (const b of blocks) {
    const prev = out[out.length - 1];
    if (prev && canMergeHeading(prev, b)) {
      mergeHeading(prev, b);
      continue;
    }
    out.push(b);
  }
  blocks.length = 0;
  blocks.push(...out);
}

function blockRect(b: Dict): number[] | null {
  const r = b["rect"];
  if (!Array.isArray(r) || r.length !== 4) return null;
  const vals = r.map(Number);
  return vals.every((v) => Number.isFinite(v)) ? vals : null;
}

function canMergeHeading(prev: Dict, cur: Dict): boolean {
  if (prev["kind"] !== "heading" || cur["kind"] !== "heading") return false;
  if (Number(prev["page"]) !== Number(cur["page"])) return false;
  if (Number(prev["col"] ?? 0) !== Number(cur["col"] ?? 0)) return false;
  if ((Number(prev["level"]) || 2) !== (Number(cur["level"]) || 2)) return false;
  const a = blockRect(prev);
  const b = blockRect(cur);
  if (!a || !b) return false;
  const ta = String(prev["text"] ?? "").trim();
  const tb = String(cur["text"] ?? "").trim();
  if (!ta || !tb || ta.length + tb.length > 300) return false;
  // 句末标点说明上一块是正文；下一块以编号开头说明是新章节
  if (/[.!?。！？;；]$/.test(ta)) return false;
  if (/^\d+(?:\.\d+)*\.?\s/.test(tb)) return false;
  const size = Math.max(Number(prev["size"]) || 0, Number(cur["size"]) || 0, 1);
  const gap = b[1]! - a[3]!;
  if (gap < -2 || gap > size * 1.2) return false;
  const overlap = Math.min(a[2]!, b[2]!) - Math.max(a[0]!, b[0]!);
  const minW = Math.min(a[2]! - a[0]!, b[2]! - b[0]!);
  return minW > 0 && overlap >= minW * 0.3;
}

function mergeHeading(prev: Dict, cur: Dict): void {
  const a = blockRect(prev)!;
  const b = blockRect(cur)!;
  const text = `${String(prev["text"]).trim()} ${String(cur["text"]).trim()}`;
  const rect = [
    round2(Math.min(a[0]!, b[0]!)), round2(Math.min(a[1]!, b[1]!)),
    round2(Math.max(a[2]!, b[2]!)), round2(Math.max(a[3]!, b[3]!)),
  ];
  prev["text"] = text;
  prev["rect"] = rect;
  prev["size"] = round1(Math.max(Number(prev["size"]) || 0, Number(cur["size"]) || 0));
  prev["lines"] = (Number(prev["lines"]) || 1) + (Number(cur["lines"]) || 1);
  const pa = Array.isArray(prev["parts"]) ? prev["parts"] as unknown[] : [];
  const pb = Array.isArray(cur["parts"]) ? cur["parts"] as unknown[] : [];
  prev["parts"] = [...pa, ...pb];
  const ca = prev["cover_rect"];
  const cb = cur["cover_rect"];
  if (Array.isArray(ca) && ca.length === 4 && Array.isArray(cb) && cb.length === 4) {
    prev["cover_rect"] = [
      round2(Math.min(Number(ca[0]), Number(cb[0]))),
      round2(Math.min(Number(ca[1]), Number(cb[1]))),
      round2(Math.max(Number(ca[2]), Number(cb[2]))),
      round2(Math.max(Number(ca[3]), Number(cb[3]))),
    ];
  } else {
    delete prev["cover_rect"];
  }
  prev["id"] = blockId(Number(prev["page"]), rect, text);
  delete prev["tkey"];
}

/**
 * References / Bibliography 之后的条目标成 ref：只显示原文，不送翻译。
 * 标题本身若单独成行则保留 heading；被粘上首条文献的整块标成 ref。
 */
function markReferenceBlocks(blocks: Dict[]): void {
  let start = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (!b || b["kind"] === "figure" || b["kind"] === "formula") continue;
    const text = String(b["text"] ?? "").trim();
    if (!REF_HEAD_RE.test(text)) continue;
    if (REF_HEAD_ONLY_RE.test(text) || text.length <= 24) {
      start = i + 1;                     // 标题单独一行：保留 heading
    } else {
      b["kind"] = "ref";                 // 标题与首条文献粘在一起
      b["role"] = "";
      start = i + 1;
    }
    break;
  }
  if (start < 0) {
    // 没有 References 标题：连续两条以 [n] 开头的段落视为文献区起点
    for (let i = 0; i < blocks.length - 1; i += 1) {
      const a = String(blocks[i]?.["text"] ?? "").trim();
      const c = String(blocks[i + 1]?.["text"] ?? "").trim();
      if (REF_ENTRY_RE.test(a) && REF_ENTRY_RE.test(c)) {
        start = i;
        break;
      }
    }
  }
  if (start < 0) return;
  for (let i = start; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (!b || b["kind"] === "figure" || b["kind"] === "formula") continue;
    b["kind"] = "ref";
    b["role"] = "";
  }
}

/**
 * 摘要之前的作者 / 单位 / 邮箱 / 收稿日期标成 meta：不翻译、不进章节。
 * 标题按「front matter 里最大字号的 heading」保留（可能被拆成两行）。
 */
function markFrontMatter(blocks: Dict[]): void {
  let absI = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (!b || b["kind"] === "figure" || b["kind"] === "formula") continue;
    if (ABSTRACT_RE.test(String(b["text"] ?? "").trim())) {
      absI = i;
      break;
    }
  }
  if (absI <= 0) return;
  const front = blocks.slice(0, absI);
  let ref: Dict | null = null;
  for (const b of front) {
    if (b["kind"] !== "hidden"
      && !META_SKIP_RE.test(String(b["text"] ?? "").trim())) {
      ref = b;
      break;
    }
  }
  if (!ref) return;
  const refSize = Number(ref["size"]) || 0;
  let prevBottom: number | null = null;
  const refRect = ref["rect"] as number[] | undefined;
  if (refRect && refRect.length === 4) prevBottom = refRect[3];
  for (const b of front) {
    if (b === ref || b["kind"] === "hidden"
      || b["kind"] === "figure" || b["kind"] === "formula") continue;
    const text = String(b["text"] ?? "").trim();
    const r = b["rect"] as number[] | undefined;
    const gap = r && r.length === 4 && prevBottom !== null ? r[1] - prevBottom : null;
    const size = Number(b["size"]) || 0;
    const titleLike = (b["kind"] === "heading" || b["kind"] === "text")
      && refSize > 0 && gap !== null
      // 有些模板把标题两行放在同一个 y 上（上下行矩形重叠），gap 会是负数
      && -2 * refSize <= gap && gap <= 1.8 * Math.max(refSize, size)
      && refSize * 0.7 <= size && size <= refSize * 1.6
      && !text.includes("@");
    if (titleLike) {
      // 标题被拆行时第二行常以 "a / of / for" 开头，字号又与正文接近，
      // 会被判成正文；这里按「紧贴标题 + 字号相近」升回 heading。
      b["kind"] = "heading";
      b["level"] = 1;
      if (r && r.length === 4) prevBottom = r[3];
      continue;
    }
    b["kind"] = "meta";
    b["role"] = "";
  }
  // 有些期刊（IJCV）把作者/单位排在 Abstract 之后、编号章节之前
  let bodyStart = -1;
  for (let i = absI + 1; i < Math.min(blocks.length, absI + 60); i += 1) {
    const b = blocks[i];
    if (!b || b["kind"] !== "heading") continue;
    const t = String(b["text"] ?? "").trim();
    if (/^\d+(?:\.\d+)*\.?\s+[A-Z]/.test(t) && !AFFIL_RE.test(t)) {
      bodyStart = i;
      break;
    }
  }
  if (bodyStart > 0) {
    for (let i = absI + 1; i < bodyStart; i += 1) {
      const b = blocks[i];
      if (b && b["kind"] === "heading") {
        b["kind"] = "meta";
        b["role"] = "";
      }
    }
  }
}

/** 丢掉水印 / 页眉页脚 / 跨页重复短文本；保留图表与公式块。返回过滤数量。 */
function cleanMetaBlocks(blocks: Dict[], sizes: number[][]): number {
  const repeated = new Map<string, Set<number>>();
  for (const b of blocks) {
    if (!b) continue;
    const t = normBlockText(b["text"]);
    if (t && t.length <= 100) {
      const set = repeated.get(t) ?? new Set<number>();
      set.add(Number(b["page"]) || 0);
      repeated.set(t, set);
    }
  }
  const out: Dict[] = [];
  let filtered = 0;
  for (const b of blocks) {
    if (!b) continue;
    const kind = String(b["kind"] ?? "");
    if (kind === "hidden") {
      filtered += 1;
      continue;
    }
    if (kind === "figure" || kind === "formula") {
      out.push(b);
      continue;
    }
    const text = String(b["text"] ?? "").trim();
    if (META_SKIP_RE.test(text)) {
      filtered += 1;
      continue;
    }
    // 单位 / 邮箱行即使漏到正文区也不翻译、不占阅读流
    if ((kind === "heading" || kind === "text" || kind === "list")
      && text.length <= 140 && AFFIL_RE.test(text)
      && !/[.。!?！？]$/.test(text)) {
      filtered += 1;
      continue;
    }
    const rect = b["rect"] as number[] | undefined;
    const page = Number(b["page"]) || 0;
    if (rect && rect.length === 4 && page > 0 && page <= sizes.length && text.length <= 90
      && (kind === "text" || kind === "heading"
        || kind === "list" || kind === "table" || kind === "ref")) {
      const ph = Number(sizes[page - 1]?.[1]) || 0;
      if (ph && (rect[3] < ph * 0.055 || rect[1] > ph * 0.925)) {
        filtered += 1;
        continue;
      }
    }
    const nt = normBlockText(text);
    if (nt && nt.length <= 100 && (repeated.get(nt)?.size ?? 0) >= 3) {
      filtered += 1;
      continue;
    }
    out.push(b);
  }
  blocks.length = 0;
  blocks.push(...out);
  return filtered;
}

interface PageLike {
  getViewport(opts: { scale: number }): { width: number; height: number };
  getOperatorList?(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
}

/** 从首页 text items 里取 DOI：允许 DOI 被拆成同一行上的多个 run。 */
function doiFromItems(items: TextItem[]): string {
  const sorted = items.filter((it) => it.str.trim())
    .sort((a, b) => (b.y - a.y) || (a.x - b.x));
  for (let i = 0; i < sorted.length; i += 1) {
    const m = /10\.\d{4,9}\//.exec(sorted[i].str);
    if (!m) continue;
    let cand = sorted[i].str.slice(m.index);
    let j = i + 1;
    while (j < sorted.length && Math.abs(sorted[j].y - sorted[i].y) <= 3 && cand.length < 200) {
      const next = sorted[j].str.trim();
      if (!next) { j += 1; continue; }
      const part = /^[-._;()/:A-Za-z0-9]+/.exec(next)?.[0] ?? "";
      if (!part) break;
      cand += part;
      if (part.length < next.length) break;   // 这个 run 还带了正文，说明 DOI 已结束
      j += 1;
    }
    if (/[/.\-]$/.test(cand) && j < sorted.length) {
      // DOI 在行尾被换行截断：下一行开头若是域名式片段（含 . 或 /），补进来
      const tail = /^[-._;()/:A-Za-z0-9]+/.exec(sorted[j].str.trim())?.[0] ?? "";
      if (tail && /[./]/.test(tail) && tail.length <= 80) cand += tail;
    }
    return cand.replace(/[.,;]+$/, "");
  }
  return "";
}

/**
 * 从 PDF 内嵌信息 + 首页文本里补文献元数据（标题 / 作者 / 年份 / DOI / 摘要）。
 *
 * 只做「填空白」：用户在批注/文献面板里手填过的字段不会被覆盖。
 */
async function extractDocMeta(
  pdf: unknown,
  blocks: Dict[],
  pageItems: TextItem[] = [],
): Promise<Dict> {
  const out: Dict = { title: "", authors: [] as string[], year: 0, venue: "", doi: "", abstract: "" };
  try {
    const fn = (pdf as { getMetadata?: () => Promise<unknown> }).getMetadata;
    const md = typeof fn === "function" ? await fn.call(pdf) as Dict : {};
    const info = md && typeof md === "object" && md["info"] && typeof md["info"] === "object"
      ? md["info"] as Dict : {};
    const title = String(info["Title"] ?? "").trim();
    if (title) out["title"] = title.slice(0, 400);
    const author = String(info["Author"] ?? "").trim();
    if (author) {
      out["authors"] = author.split(/[;,；、]/).map((s) => s.trim())
        .filter(Boolean).slice(0, 8);
    }
    const created = String(info["CreationDate"] ?? "");
    const ym = /(?:19|20)\d{2}/.exec(created);
    if (ym) out["year"] = Number(ym[0]);
  } catch {
    /* 元数据读不到就只靠首页文本 */
  }

  // 首页文本行：优先用原始 text item 重建（按 y 聚行、行内按 x 排列），
  // 避免版式分块把跨栏的长行（如摘要里的 DOI）拆到两个块里。
  const lines: string[] = [];
  if (pageItems.length) {
    const rows: Array<{ y: number; parts: Array<{ x: number; t: string }> }> = [];
    const sorted = pageItems.filter((it) => it.str.trim())
      .sort((a, b) => (b.y - a.y) || (a.x - b.x));
    for (const it of sorted) {
      const last = rows[rows.length - 1];
      if (last && Math.abs(last.y - it.y) <= Math.max(2, (it.height || 10) * 0.6)) {
        last.parts.push({ x: it.x, t: it.str });
      } else {
        rows.push({ y: it.y, parts: [{ x: it.x, t: it.str }] });
      }
    }
    for (const row of rows) {
      const text = row.parts.sort((a, b) => a.x - b.x).map((p) => p.t).join(" ")
        .replace(/\s+/g, " ").trim();
      if (text) lines.push(text);
    }
  }
  if (!lines.length) {
    lines.push(...blocks
      .filter((b) => Number(b["page"]) === 1)
      .map((b) => String(b["text"] ?? "").trim())
      .filter(Boolean));
  }
  if (!out["title"]) {
    const cand = lines.find((t) => t.length >= 6 && t.length <= 200 && !/[。！？]$/.test(t));
    if (cand) out["title"] = cand.slice(0, 400);
  }
  if (!(out["authors"] as string[]).length) {
    const idx = lines.indexOf(String(out["title"]));
    const next = idx >= 0 ? lines.slice(idx + 1, idx + 3) : [];
    const cand = next.find((t) => t.length <= 120 && /[A-Za-z\u4e00-\u9fff]/.test(t)
      && !/[。！？]/.test(t) && !/^(abstract|摘要|关键词|keywords)\b/i.test(t));
    if (cand) {
      out["authors"] = cand.split(/[,，;；、]/).map((s) => s.trim())
        .filter(Boolean).slice(0, 8);
    }
  }
  const joined = lines.join("\n");
  if (!Number(out["year"])) {
    const m = /(?:19|20)\d{2}/.exec(joined);
    if (m) out["year"] = Number(m[0]);
  }
  if (!out["doi"]) {
    const fromItems = doiFromItems(pageItems);
    if (fromItems) out["doi"] = fromItems;
  }
  if (!out["doi"]) {
    const m = /\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/.exec(joined);
    if (m) out["doi"] = m[0].replace(/[.,;]+$/, "");
  }
  if (!out["abstract"]) {
    const i = lines.findIndex((t) => /^(abstract|摘\s*要)\s*[:：]?/i.test(t));
    if (i >= 0) {
      const body: string[] = [lines[i].replace(/^(abstract|摘\s*要)\s*[:：]?/i, "").trim()];
      for (const line of lines.slice(i + 1, i + 16)) {
        // 遇到下一节标题 / 图表说明就停，避免把正文段落并进摘要
        if (/^(?:\d+(?:\.\d+)*[.、]?\s+|figure\b|table\b|keywords?\b|关键词)/i.test(line)) break;
        body.push(line);
        if (body.join(" ").length >= 1200) break;
      }
      out["abstract"] = body.filter(Boolean).join(" ").slice(0, 4000);
    }
  }
  return out;
}

const OCR_MAX_PAGES = 60;

/** 把扫描页交给与附件/能力共用的 ocrPdf，生成阅读流块（rect 为空，不参与版式还原）。 */
async function ocrScanBlocks(
  data: Uint8Array,
  pages: number[],
): Promise<{ blocks: Dict[]; done: number[]; warns: string[] }> {
  const blocks: Dict[] = [];
  const done: number[] = [];
  const warns: string[] = [];
  for (const pageNo of pages.slice(0, OCR_MAX_PAGES)) {
    try {
      const [text, warn, ok] = await ocrPdf(data, pageNo, pageNo, 1);
      if (!ok || !text) {
        if (warn) warns.push(warn);
        continue;
      }
      const body = text.replace(/^【第\s*\d+\s*页】\s*/, "").trim();
      if (!body) continue;
      const paras = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
      const segs = paras.length ? paras : [body];
      segs.forEach((para, i) => {
        const head = Array.from(para).length <= 70 && !/[。.:：;；,，]$/.test(para);
        const bid = "o" + createHash("sha1")
          .update(`ocr|${pageNo}|${i}|${para.slice(0, 60)}`, "utf8").digest("hex").slice(0, 10);
        const block: Dict = {
          id: bid, page: pageNo, kind: head ? "heading" : "text", col: 0,
          rect: [], text: para, ttext: para, size: head ? 15 : 12,
          level: head ? 2 : undefined, math: {}, parts: [],
        };
        annotateFormula(block, para);
        blocks.push(block);
      });
      done.push(pageNo);
    } catch (e) {
      warns.push(`第 ${pageNo} 页识别失败：${(e as Error).message}`);
    }
  }
  return { blocks, done, warns };
}

/** 解析整份 PDF，返回 {version,key,name,pages,blocks,scan_pages,...}。 */
async function parsePdf(
  absPath: string,
  force = false,
  relName = "",
  opts: { ocr?: boolean } = {},
): Promise<Dict> {
  const wantOcr = Boolean(opts.ocr);
  const key = docKey(absPath);
  if (!force && !wantOcr) {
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
      let pageW = 595;
      let page: PageLike | null = null;
      try {
        page = await (pdf as unknown as { getPage(n: number): Promise<PageLike> })
          .getPage(i + 1);
        const vp = page.getViewport({ scale: 1 });
        pageH = vp.height || pageH;
        pageW = vp.width || pageW;
        sizes.push([round1(vp.width), round1(vp.height)]);
      } catch {
        sizes.push([0, 0]);
      }
      let figs: Dict[] = [];
      if (page) {
        try {
          figs = await pageFigures(page, i + 1, pageH, pageW);
        } catch {
          /* 图表识别失败不影响正文 */
        }
      }
      const got = pageBlocks(
        (items[i] ?? []) as TextItem[], i + 1, pageH, pageW,
        figs.map((f) => f["rect"] as number[]),
      );
      if (!got.length) scanPages.push(i + 1);
      // 标题 / 公式 / 表格按「本页正文基准字号」判定，跨页字号差异不会串味
      const pageBase = pageBodyBase(got);
      classifyBlocks(got, pageBase);
      markListIndent(got, pageW);
      blocks.push(...got);
    }
    let ocrDone: number[] = [];
    let ocrWarns: string[] = [];
    let remainingScan = scanPages;
    if (wantOcr && scanPages.length) {
      const ocr = await ocrScanBlocks(new Uint8Array(data), scanPages);
      if (ocr.blocks.length) {
        blocks.push(...ocr.blocks);
        blocks.sort((a, b) => (Number(a["page"]) || 0) - (Number(b["page"]) || 0));
      }
      ocrDone = ocr.done;
      ocrWarns = ocr.warns;
      const doneSet = new Set(ocrDone);
      remainingScan = scanPages.filter((p) => !doneSet.has(p));
    }
    markReferenceBlocks(blocks);
    markFrontMatter(blocks);
    mergeSplitHeadings(blocks);
    const filtered = cleanMetaBlocks(blocks, sizes);
    const docMeta = await extractDocMeta(pdf, blocks, (items[0] ?? []) as TextItem[]);
    const meta: Dict = {
      version: TS_SCHEMA_VERSION,
      key,
      name: relName ? basename(relName) : basename(absPath),
      pages: totalPages,
      parsed_pages: n,
      sizes,
      scan_pages: remainingScan,
      filtered,
      blocks,
      doc_meta: docMeta,
      file_type: "pdf",
    };
    if (ocrDone.length) meta["ocr_used"] = ocrDone;
    if (remainingScan.length && remainingScan.length === n) {
      meta["warn"] = "这份 PDF 没有可提取的文本层（可能是扫描件），阅读流为空";
    } else if (ocrDone.length) {
      meta["warn"] = `已通过视觉模型识别 ${ocrDone.length} 页扫描件`
        + (ocrWarns.length ? `；${ocrWarns[0]}` : "");
    }
    enrichStructure(meta);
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
  enrichStructure(meta);
  writeBlocksCache(key, meta);
  return meta;
}

/** 按扩展名选择解析器：PDF 走版面重建，docx / pptx 走纯文本阅读流。 */
export async function parseDocument(
  absPath: string,
  force = false,
  relName = "",
  opts: { ocr?: boolean } = {},
): Promise<Dict> {
  const ext = extname(absPath).toLowerCase();
  if (ext === ".pdf") return parsePdf(absPath, force, relName, opts);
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
const CROP_VERSION = 3;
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
