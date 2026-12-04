/**
 * 阅读器翻译任务：批次切分 + 术语表 + 校验/重试 + 事件流。
 *
 * 对齐 app/reader.py 的 start_translate / _translate_batch / ensure_glossary：
 * - 缓存路径与 Python 一致（t_<lang>_<model>_rd5.json），同一目录下互不覆盖；
 * - 同一文档同时只跑一个任务；事件带 _seq，前端用 since 断线补发；
 * - 批翻译失败逐段重试，再失败用未保护原文兜底。
 *
 * 差异：TS 版 block 只有段落（没有行内公式占位符 / 图表坐标 / 标题分级），
 * 因此不吃 ttext/math，也没有 figure/formula 之外的结构化上下文。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { getApiConf, loadConfig } from "./config.ts";
import { quickChat } from "./llm/quick.ts";
import { docKey, glossaryPath } from "./reader.ts";

type Dict = Record<string, unknown>;

export const PROMPT_VERSION = "rd5";
export const GLOSSARY_VERSION = 1;
const JOB_TTL = 1800;
const JOB_MAX_EVENTS = 4000;
const SKIP_KINDS = new Set(["figure", "formula", "ref", "meta", "table", "hidden"]);

/** 批译与单段共用的硬规则；第一条（输出格式）由两个 system 分别给出。 */
const TRANSLATE_RULES = `2. 原样保留 ⟦F1⟧ 这类占位符（数量和位置都要对应），不要翻译或展开它们。
3. 数字、公式编号、引用编号（[12]、(3.2)、(Smith et al., 2020)）、图表编号保持原样。
4. 学术语气，忠实原文，不增删内容，不合并或拆分条目。
5. 译文中不要出现"根据原文""这句话""以下是"之类的解释性语言。
6. 行内数学表达式用 $...$ 包裹，并按原字符照抄，不要翻译或改写；
   ⟦F1⟧ 这类占位符原样保留，不要加 $、不要展开。
7. URL、DOI、邮箱、代码标识符、变量名、希腊字母、单位保持原样，不要在中间插空格。
8. 作者名、单位、基金编号、致谢中的人名保持原文，不要音译。
9. 章节标题保留原有编号（如 3.2）；译文要短，不要改写成句子。
10. 如果原文已经是中文，原样返回。`;

export const TRANSLATE_SYS = `你是学术论文的专业翻译引擎。把用户给的英文段落翻译成简体中文。

硬性要求：
1. 只输出 JSON 数组，形如 [{"i":1,"t":"译文"}]，不要解释、不要 markdown 代码块。
${TRANSLATE_RULES}`;

/** 单段 / 兜底共用：同一套规则，只是不要求 JSON。 */
const TRANSLATE_ONE_SYS = `你是学术论文的专业翻译引擎。把用户给的英文段落翻译成简体中文。

硬性要求：
1. 只输出译文，不要解释、不要 markdown 代码块。
${TRANSLATE_RULES}`;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function readJsonDict(path: string): Dict {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? v as Dict : {};
  } catch {
    return {};
  }
}

function writeJsonDict(path: string, data: Dict): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(data), "utf8");
  } catch {
    /* 缓存写失败不影响任务 */
  }
}

export function modelOf(cfg: Dict): string {
  return str(cfg["chat_model"]).trim() || "chat";
}

/** 与 Python 完全一致的译文缓存路径。 */
export function translationPath(absPath: string, lang: string): string {
  const model = modelOf(loadConfig());
  const safe = `${lang}_${model}_${PROMPT_VERSION}`
    .replace(/[^0-9A-Za-z._-]+/g, "_").slice(0, 80);
  return join(DATA_DIR, "reader", docKey(absPath), `t_${safe}.json`);
}

// ---------------------------------------------------------------- 任务注册表

export interface ReaderJob {
  id: string;
  doc: string;
  done: boolean;
  cancel: boolean;
  ts: number;
  seq: number;
  events: Dict[];
  total: number;
  cachePath: string;
}

const JOBS = new Map<string, ReaderJob>();
const ACTIVE = new Map<string, string>();

function gcJobs(): void {
  const now = Date.now() / 1000;
  for (const [k, j] of Array.from(JOBS.entries())) {
    if (j.done && now - j.ts > JOB_TTL) JOBS.delete(k);
  }
}

function emit(job: ReaderJob, obj: Dict): void {
  job.seq += 1;
  job.events.push({ ...obj, _seq: job.seq });
  if (job.events.length > JOB_MAX_EVENTS) {
    job.events.splice(0, job.events.length - JOB_MAX_EVENTS);
  }
  job.ts = Date.now() / 1000;
  if (obj["type"] === "done") job.done = true;
}

export function jobSnapshot(jobId: string): ReaderJob | undefined {
  return JOBS.get(jobId);
}

export function cancelJob(jobId: string): boolean {
  const job = JOBS.get(jobId);
  if (!job) return false;
  job.cancel = true;
  return true;
}

// ---------------------------------------------------------------- 译文规范化

const PLACEHOLDER_RE = /⟦(F\d+)⟧/g;
const NUM_HEAD_RE = /^(\d+(?:\.\d+)*\.?)\s+/;

/** 修旧缓存 / 模型输出里的脏数据；没有 math 表时占位符一律删掉。 */
export function normalizeTranslation(b: Dict | undefined, text: unknown): string {
  let s = str(text);
  if (!s) return s;
  const math = (b?.["math"] && typeof b["math"] === "object" ? b["math"] : {}) as Dict;
  if (s.includes("⟦")) {
    s = s.replace(PLACEHOLDER_RE, (m, key: string) => (key in math ? m : ""));
    s = s.replace(/[ \t]{2,}/g, " ").trim();
    if (!s) return "";
  }
  const src = str(b?.["text"]).trim();
  if (Array.from(src).length <= 8 && Array.from(s).length > Math.max(8, 3 * Array.from(src).length)) {
    return "";
  }
  if (b?.["kind"] === "heading") {
    const m = NUM_HEAD_RE.exec(str(b["text"]));
    if (m && !new RegExp(`^${m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`).test(s)) {
      s = `${m[1]} ${s.trimStart()}`.trim();
    }
  }
  return s;
}

/** 译文缓存键：修正过公式的块用 tkey（id + 全文哈希），其余用 id。 */
export function transKey(b: Dict | undefined): string {
  return str(b?.["tkey"]) || str(b?.["id"]);
}

export function normalizeTranslations(data: Dict, blocks: Dict[]): Dict {
  const out: Dict = {};
  const known = new Set<string>();
  for (const b of blocks) {
    const id = str(b["id"]);
    if (id) known.add(id);
    const key = transKey(b);
    if (key) known.add(key);
    if (!key || !(key in data)) continue;
    out[id] = normalizeTranslation(b, data[key]);
  }
  // 当前页之外的旧条目原样保留，避免「只翻当前页」时冲掉其它页译文；
  // 当前页块的旧 id / 旧 tkey 不能回灌（否则会覆盖新译文）。
  for (const [bid, txt] of Object.entries(data)) {
    if (!known.has(bid)) out[bid] = str(txt);
  }
  return out;
}

export function loadTranslations(absPath: string, lang: string, blocks: Dict[] = []): Dict {
  const raw = readJsonDict(translationPath(absPath, lang));
  return normalizeTranslations(raw, blocks);
}

// ---------------------------------------------------------------- 模型输出解析

/** 从模型输出里抠出 [{i,t}]：容忍代码块与前后废话。 */
export function parseTranslations(raw: unknown, n: number): Record<number, string> {
  let text = str(raw).trim();
  if (!text) return {};
  text = text.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "");
  const a = text.indexOf("[");
  const b = text.lastIndexOf("]");
  if (a >= 0 && b > a) text = text.slice(a, b + 1);
  let arr: unknown[] = [];
  try {
    const parsed = JSON.parse(text) as unknown;
    arr = Array.isArray(parsed) ? parsed : [];
  } catch {
    arr = [];
    const re = /\{\s*"i"\s*:\s*(\d+)\s*,\s*"t"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/gs;
    for (const m of rawMatches(str(raw), re)) {
      try {
        arr.push({ i: Number(m[1]), t: JSON.parse(`"${m[2]}"`) as string });
      } catch {
        /* 跳过坏对象 */
      }
    }
  }
  const out: Record<number, string> = {};
  for (const it of arr) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
    const row = it as Dict;
    const i = Math.trunc(Number(row["i"]));
    const t = str(row["t"]).trim();
    if (!Number.isFinite(i) || i < 1 || i > n || !t) continue;
    out[i] = t;
  }
  return out;
}

function rawMatches(text: string, re: RegExp): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push(m);
    if (m.index === re.lastIndex) re.lastIndex += 1;
  }
  return out;
}

export function placeholderList(text: unknown): string[] {
  return Array.from(str(text).matchAll(/⟦F\d+⟧/g)).map((m) => m[0]).sort();
}

const CJK_RE = /[\u3400-\u9fff]/;
const META_DST_RE = /根据原文|这句话|以下是|本段译文|译文[:：]\s*$/;
const CITE_RE = /\[\d+(?:\s*[-,–]\s*\d+)*\]|\(\d+(?:\.\d+)+\)|(?:Theorem|Lemma|Corollary|Remark|Proposition)\s+\d+(?:\.\d+)*/i;

/** 硬校验：空译文 / 占位符不一致 / 回显英文 / 解释性废话 / 长度异常。 */
export function validateTranslation(src: unknown, dst: unknown, lang: string): string {
  const s = str(src);
  const d = str(dst);
  if (!d.trim()) return "empty";
  if (JSON.stringify(placeholderList(s)) !== JSON.stringify(placeholderList(d))) return "placeholder";
  if (META_DST_RE.test(d)) return "meta";
  if (lang.startsWith("zh") && /[A-Za-z]/.test(s)) {
    if (!CJK_RE.test(d)) return "untranslated";
    const latin = Array.from(d).filter((c) => /[A-Za-z]/.test(c)).length / Math.max(1, Array.from(d).length);
    if (latin > 0.7 && Array.from(s).length > 60) return "untranslated";
  }
  const sLen = Array.from(s.trim()).length;
  if (sLen <= 8 && Array.from(d).length > Math.max(8, 3 * sLen)) return "length";
  const ratio = Array.from(d).length / Math.max(1, Array.from(s).length);
  if (Array.from(s).length >= 40 && (ratio < 0.3 || ratio > 3.5)) return "length";
  return "";
}

/** 软校验：数字 / 引用编号丢失。只记录，不重试。 */
export function softIssues(src: unknown, dst: unknown): string[] {
  const s = str(src);
  const d = str(dst);
  const bad: string[] = [];
  for (const n of Array.from(s.matchAll(/\d+(?:\.\d+)?/g)).map((m) => m[0])) {
    if (!d.includes(n)) bad.push(n);
  }
  for (const c of Array.from(s.matchAll(new RegExp(CITE_RE.source, "gi"))).map((m) => m[0])) {
    if (!d.includes(c)) bad.push(c);
  }
  return bad.slice(0, 4);
}

function alreadyTarget(text: unknown, lang: string): boolean {
  const t = str(text);
  if (!t.trim()) return true;
  if (lang.startsWith("zh")) {
    const cjk = Array.from(t).filter((c) => CJK_RE.test(c)).length;
    return cjk / Math.max(1, Array.from(t).length) > 0.5;
  }
  return false;
}

// ---------------------------------------------------------------- 章节 / 术语

function srcOf(b: Dict): string {
  return str(b["ttext"] ?? b["text"]);
}

function isTextKind(kind: unknown): boolean {
  const k = str(kind);
  // TS 解析器只产出 paragraph；对齐 Python 的 text / list 口径
  return k === "text" || k === "paragraph" || k === "list";
}

/** 块 → 所属章节标题；返回章节列表与 block_id → 章节标题。 */
function sectionMap(blocks: Dict[]): { sections: Dict[]; mapping: Map<string, string> } {
  const sections: Dict[] = [];
  const mapping = new Map<string, string>();
  let cur = "";
  for (const b of blocks) {
    if (b["kind"] === "heading") {
      const title = str(b["text"]).trim();
      if (Array.from(title).length <= 70) {
        cur = title;
        sections.push({ page: b["page"], title: cur, level: b["level"] ?? 2 });
      }
    }
    if (b["id"]) mapping.set(str(b["id"]), cur);
  }
  return { sections, mapping };
}

function docTitle(blocks: Dict[]): string {
  for (const b of blocks) {
    if (b["kind"] === "heading" && str(b["text"]).trim()) return str(b["text"]).trim();
  }
  return "";
}

const ABSTRACT_RE = /^(?:abstract|摘要)\b/i;

/** 摘要正文（最多 limit 字），给每批翻译提供术语与语气参考。 */
function abstractText(blocks: Dict[], limit = 700): string {
  const out: string[] = [];
  let hit = false;
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const text = str(b["text"]).trim();
    if (!hit) {
      if (ABSTRACT_RE.test(text)) hit = true;
      continue;
    }
    if (b["kind"] === "heading") break;
    if (out.length && Array.from(text).length < 60
      && /^\d+(?:\.\d+)*\.?\s+[A-Z]/.test(text)) {
      break;
    }
    if (isTextKind(b["kind"]) && text) {
      out.push(text);
      if (Array.from(out.join(" ")).length >= limit) break;
    }
  }
  return out.join(" ").replace(/\s+/g, " ").slice(0, limit);
}

const STOPWORDS = new Set(`
a an the and or but if then else for while of in on at to from by with without into over under
is are was were be been being do does did done have has had having can could may might must shall
should will would this that these those it its their there here which who whom whose what when
where why how as such than too very more most less least also only just not no nor so both each
other another any all some many few several much own same different using used use make makes made
give gives given show shows shown see sees seen let lets get gets got take takes taken
we our you your they them he she his her i me my
`.trim().split(/\s+/));

/** 从全文抽取候选术语：频次 × 词数加权，过滤常见虚词。 */
function termCandidates(blocks: Dict[], limit = 40): string[] {
  const cnt = new Map<string, number>();
  for (const b of blocks) {
    if (!isTextKind(b["kind"]) && b["kind"] !== "heading") continue;
    const text = str(b["text"]);
    for (const m of text.matchAll(/[A-Za-z][A-Za-z-]{2,}(?:\s+[A-Za-z][A-Za-z-]{2,}){0,2}/g)) {
      const word = m[0].trim();
      const parts = word.split(/\s+/);
      if (Array.from(word).length < 4 || parts.every((p) => STOPWORDS.has(p.toLowerCase()))) continue;
      cnt.set(word, (cnt.get(word) ?? 0) + 1);
    }
  }
  const ranked = Array.from(cnt.entries())
    .sort((a, b) => {
      const scoreA = -(a[1] * (1 + 0.6 * (a[0].split(/\s+/).length - 1)));
      const scoreB = -(b[1] * (1 + 0.6 * (b[0].split(/\s+/).length - 1)));
      return scoreA - scoreB || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    });
  const out: string[] = [];
  const seen = new Set<string>();
  for (const [word, n] of ranked) {
    if (n < 2) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= limit) break;
  }
  return out;
}

function parseGlossary(raw: unknown): Dict[] {
  let text = str(raw).trim();
  text = text.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "");
  const a = text.indexOf("[");
  const b = text.lastIndexOf("]");
  if (a >= 0 && b > a) text = text.slice(a, b + 1);
  let arr: unknown[] = [];
  try {
    const parsed = JSON.parse(text) as unknown;
    arr = Array.isArray(parsed) ? parsed : [];
  } catch {
    // 模型偶尔不按 JSON 输出：退化为逐对象提取，避免整张术语表丢失
    arr = [];
    const re = /\{\s*"src"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"dst"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/gs;
    for (const m of rawMatches(str(raw), re)) {
      try {
        arr.push({
          src: JSON.parse(`"${m[1]}"`) as string,
          dst: JSON.parse(`"${m[2]}"`) as string,
        });
      } catch {
        /* 跳过坏对象 */
      }
    }
  }
  const out: Dict[] = [];
  const seen = new Set<string>();
  for (const it of arr) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
    const row = it as Dict;
    const src = str(row["src"]).trim();
    const dst = str(row["dst"]).trim();
    if (!src || !dst || seen.has(src.toLowerCase())) continue;
    seen.add(src.toLowerCase());
    out.push({ src: src.slice(0, 80), dst: dst.slice(0, 80) });
    if (out.length >= 40) break;
  }
  return out;
}

/**
 * 文档级术语表：抽取候选 → 一次模型调用生成统一译名 → 按文档缓存。
 * 没有密钥 / 调用失败时返回空表，不拖垮翻译。
 */
export async function ensureGlossary(
  absPath: string,
  blocks: Dict[],
  lang: string,
  langName = "简体中文",
  force = false,
): Promise<Dict> {
  const cfg = loadConfig();
  const model = modelOf(cfg);
  const fp = glossaryPath(absPath, lang);
  if (!force && existsSync(fp)) {
    const cached = readJsonDict(fp);
    if (Array.isArray(cached["terms"]) && (cached["terms"] as unknown[]).length) return cached;
  }
  const candidates = termCandidates(blocks);
  const { sections } = sectionMap(blocks);
  const data: Dict = {
    version: GLOSSARY_VERSION, lang, model, title: docTitle(blocks),
    terms: [] as Dict[], at: Date.now() / 1000,
  };
  if (candidates.length) {
    const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
    if (apiKey) {
      const sysp = "你是学术论文的术语抽取器。根据标题、章节与候选词，输出这篇论文的中文术语表。"
        + "只输出 JSON 数组 [{\"src\":\"...\",\"dst\":\"...\"}]，不要解释。"
        + "只收录真正的领域术语（方法名 / 数学对象 / 专有名词 / 固定搭配），"
        + "不要收普通动词、形容词与泛泛的词；数学符号、缩写、人名保持原样；最多 40 条。";
      const user = `目标语言：${langName}\n标题：${str(data["title"]) || "（未知）"}\n章节：`
        + (sections.slice(0, 12).map((s) => str(s["title"])).join("；") || "（无）")
        + `\n候选：${JSON.stringify(candidates)}`;
      try {
        const raw = await quickChat({
          apiKey, apiUrl, apiModel, source: "reader", maxTokens: 1800,
          useLight: false, timeoutSec: 90,
          messages: [
            { role: "system", content: sysp },
            { role: "user", content: user },
          ],
        });
        data["terms"] = parseGlossary(raw);
      } catch (e) {
        console.log(`[阅读器] 术语表生成失败：${(e as Error).message}`);
      }
    }
  }
  writeJsonDict(fp, data);
  return data;
}

// ---------------------------------------------------------------- 批次翻译

interface TranslateCtx {
  section: string;
  neighbor: string;
  glossary: Dict[];
  lang: string;
  title: string;
  abstract: string;
}

async function translateOne(
  b: Dict, langName: string, cfg: Dict, ctx: TranslateCtx,
): Promise<string> {
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
  let sysp = TRANSLATE_ONE_SYS;
  if (ctx.glossary.length) {
    sysp += "\n术语表（必须遵守）：" + ctx.glossary.slice(0, 40).map(
      (t) => `${str(t["src"])}→${str(t["dst"])}`).join("；");
  }
  if (ctx.title) sysp += `\n论文标题：${ctx.title.slice(0, 200)}`;
  if (ctx.abstract) sysp += `\n摘要参考（不要翻译）：${ctx.abstract.slice(0, 400)}`;
  if (ctx.section) sysp += `\n当前章节：${ctx.section}`;
  const src = srcOf(b);
  const raw = await quickChat({
    apiKey, apiUrl, apiModel, source: "reader",
    maxTokens: Math.min(3000, Math.max(400, Array.from(src).length * 2)),
    useLight: false, timeoutSec: 90,
    messages: [
      { role: "system", content: sysp },
      { role: "user", content: `翻译成${langName}（保留 ⟦F1⟧ 占位符）：\n${src}` },
    ],
  });
  const t = str(raw).replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  if (!t || t.startsWith('{"') || t.startsWith('[{"')) return "";
  return t;
}

/** 翻译一批段落，返回 {block_id: 译文}；失败走三级回退。 */
async function translateBatch(
  blocks: Dict[], langName: string, cfg: Dict, ctx: TranslateCtx,
): Promise<Dict> {
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
  const items = blocks.map((b, i) => ({ i: i + 1, t: srcOf(b) }));
  let sysp = TRANSLATE_SYS;
  if (ctx.glossary.length) {
    sysp += "\n\n术语表（必须逐条遵守，译名要一致）：\n"
      + ctx.glossary.slice(0, 40).map((t) => `- ${str(t["src"])} → ${str(t["dst"])}`).join("\n");
  }
  if (ctx.title) sysp += `\n\n论文标题：${ctx.title.slice(0, 200)}`;
  if (ctx.abstract) sysp += `\n\n摘要（只用于统一术语与语气，不要翻译）：\n${ctx.abstract.slice(0, 600)}`;
  if (ctx.section) sysp += `\n\n当前章节：${ctx.section}`;
  if (ctx.neighbor) sysp += `\n\n上一段原文（只用于理解上下文，不要翻译）：\n${ctx.neighbor.slice(0, 800)}`;
  const prompt = `目标语言：${langName}\n\n段落（JSON）：\n${JSON.stringify(items)}`;
  const totalLen = blocks.reduce((n, b) => n + Array.from(srcOf(b)).length, 0);
  const need = Math.min(8000, Math.max(800, totalLen * 2 + 300));
  let raw = "";
  try {
    raw = await quickChat({
      apiKey, apiUrl, apiModel, source: "reader", maxTokens: need,
      useLight: false, timeoutSec: 120,
      messages: [
        { role: "system", content: sysp },
        { role: "user", content: prompt },
      ],
    });
  } catch (e) {
    console.log(`[阅读器] 批翻译失败，转逐段重试：${(e as Error).message}`);
  }
  const got = parseTranslations(raw, blocks.length);
  const out: Dict = {};
  const retry: Dict[] = [];
  blocks.forEach((b, i) => {
    const t = got[i + 1];
    if (t && !validateTranslation(srcOf(b), t, ctx.lang)) out[str(b["id"])] = t;
    else retry.push(b);
  });
  // 二级：逐段重试
  for (const b of retry) {
    let t = "";
    try {
      t = await translateOne(b, langName, cfg, ctx);
    } catch {
      t = "";
    }
    if (t && !validateTranslation(srcOf(b), t, ctx.lang)) out[str(b["id"])] = t;
  }
  // 三级：未保护原文兜底（占位符可能被改写，但总比整段丢失好）
  for (const b of retry) {
    if (str(b["id"]) in out) continue;
    const src = str(b["text"]).trim();
    if (!src || Array.from(src).length > 1500) continue;
    try {
      const rawOne = await quickChat({
        apiKey, apiUrl, apiModel, source: "reader",
        maxTokens: Math.min(3000, Math.max(400, Array.from(src).length * 2)),
        useLight: false, timeoutSec: 90,
        messages: [
          { role: "system", content: TRANSLATE_ONE_SYS },
          { role: "user", content: `翻译成${langName}：\n${src}` },
        ],
      });
      const t = str(rawOne).replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
      if (t && !t.startsWith('{"') && !t.startsWith('[{"')) out[str(b["id"])] = t;
    } catch {
      /* 单段失败就保留原文 */
    }
  }
  return out;
}

function batchCtx(
  batch: Dict[], corpus: Dict[], pos: Map<string, number>,
  sec: Map<string, string>, terms: Dict[], lang: string,
): TranslateCtx {
  const i0 = pos.get(str(batch[0]?.["id"])) ?? -1;
  let prev = "";
  for (let j = i0 - 1; j >= 0; j -= 1) {
    const kind = corpus[j]?.["kind"];
    if (isTextKind(kind) || kind === "heading") {
      prev = str(corpus[j]["text"]).trim();
      if (prev) break;
    }
  }
  return {
    section: sec.get(str(batch[0]?.["id"])) ?? "",
    neighbor: prev, glossary: terms, lang,
    title: docTitle(corpus), abstract: abstractText(corpus),
  };
}

/** 简易并发池：默认并发数由配置控制，任务取消后不再领新批。 */
async function runPool<T>(
  items: T[], workers: number, fn: (item: T) => Promise<void>, cancelled: () => boolean,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (cancelled()) return;
      const i = next;
      next += 1;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  };
  const n = Math.max(1, Math.min(workers, items.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
}

export interface StartTranslateResult {
  jobId: string;
  total: number;
}

/**
 * 启动（或复用）翻译任务。
 * blocks = 本次范围（可按页过滤）；allBlocks = 全文，用于章节结构与术语表。
 */
export async function startTranslate(
  absPath: string,
  blocks: Dict[],
  lang: string,
  langName: string,
  opts: { force?: boolean; allBlocks?: Dict[] } = {},
): Promise<StartTranslateResult> {
  gcJobs();
  const docId = docKey(absPath);
  const runningId = ACTIVE.get(docId);
  if (runningId) {
    const running = JOBS.get(runningId);
    if (running && !running.done) return { jobId: runningId, total: running.total };
  }
  const cfg = loadConfig();
  const cachePath = translationPath(absPath, lang);
  const cache = opts.force ? {} : readJsonDict(cachePath);
  const corpus = opts.allBlocks?.length ? opts.allBlocks : blocks;
  const { mapping: secMap } = sectionMap(corpus);
  let terms: Dict[] = [];
  try {
    const data = await ensureGlossary(absPath, corpus, lang, langName);
    terms = Array.isArray(data["terms"]) ? data["terms"] as Dict[] : [];
  } catch (e) {
    console.log(`[阅读器] 读取术语表失败：${(e as Error).message}`);
  }
  const todo = blocks.filter((b) => srcOf(b).trim()
    && !SKIP_KINDS.has(str(b["kind"]))
    && !alreadyTarget(srcOf(b), lang)
    && (opts.force || !str(cache[transKey(b)]).trim()));
  const skipped = blocks.filter((b) => SKIP_KINDS.has(str(b["kind"]))).length;
  const jid = `rd_${Date.now()}_${randomBytes(3).toString("hex")}`;
  const job: ReaderJob = {
    id: jid, doc: docId, done: false, cancel: false, ts: Date.now() / 1000,
    seq: 0, events: [], total: todo.length, cachePath,
  };
  JOBS.set(jid, job);
  ACTIVE.set(docId, jid);
  emit(job, { type: "glossary", count: terms.length });
  if (!todo.length) {
    emit(job, { type: "done", ok: 0, failed: 0, cached: true, skipped });
    ACTIVE.delete(docId);
    return { jobId: jid, total: 0 };
  }
  emit(job, { type: "queued", total: todo.length, skipped });

  // 同章节连续段落成一批；跨章节一律切开，保证模型知道自己在翻哪一节
  const batches: Dict[][] = [];
  let cur: Dict[] = [];
  let size = 0;
  let curSec: string | object = {};
  for (const b of todo) {
    const sec = secMap.get(str(b["id"])) ?? "";
    const n = Array.from(srcOf(b)).length;
    if (cur.length && (sec !== curSec || cur.length >= 4 || size + n > 1600)) {
      batches.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(b);
    size += n;
    curSec = sec;
  }
  if (cur.length) batches.push(cur);

  const workers = (() => {
    const n = Math.trunc(Number(cfg["reader_translate_parallel"] ?? 3));
    return Number.isFinite(n) ? Math.max(1, Math.min(4, n)) : 3;
  })();
  const pos = new Map<string, number>();
  corpus.forEach((b, i) => { if (b["id"]) pos.set(str(b["id"]), i); });

  void (async () => {
    let ok = 0;
    let failed = 0;
    const store: Dict = { ...cache };
    try {
      await runPool(batches, workers, async (batch) => {
        const ctx = batchCtx(batch, corpus, pos, secMap, terms, lang);
        let got: Dict;
        try {
          got = await translateBatch(batch, langName, cfg, ctx);
        } catch (e) {
          failed += batch.length;
          emit(job, {
            type: "error", message: str((e as Error).message).slice(0, 300),
            ids: batch.map((b) => b["id"]),
          });
          return;
        }
        if (job.cancel) return;
        for (const b of batch) {
          const t = normalizeTranslation(b, got[str(b["id"])] ?? "");
          if (!t) {
            failed += 1;
            emit(job, { type: "block", id: b["id"], page: b["page"], text: "", failed: true });
            continue;
          }
          ok += 1;
          const warn = softIssues(srcOf(b), t);
          store[transKey(b)] = t;
          const ev: Dict = { type: "block", id: b["id"], page: b["page"], text: t };
          if (warn.length) ev["warn"] = warn;
          emit(job, ev);
        }
        writeJsonDict(cachePath, store);
      }, () => job.cancel);
      emit(job, { type: "done", ok, failed, skipped });
    } finally {
      if (ACTIVE.get(docId) === jid) ACTIVE.delete(docId);
    }
  })();

  return { jobId: jid, total: todo.length };
}
