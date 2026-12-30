/**
 * 联网搜索的 Query Planner（P0：确定性规则，不额外调模型）。
 *
 * 输入：用户原话 + 主模型给的 1–3 个检索式 + 可选的 recency / domains 过滤参数。
 * 输出：intent / freshness / 2–5 个去重后的检索式 / facets（子问题分组）/ 域名过滤。
 *
 * 规则只在「明显不够或明显需要时间锚点」时补查询，不硬造同义词：
 * - 模型只给 1 条时，补一条去口语词的关键词式；
 * - 时效类查询补当前年份；显式 recency 覆盖检测值；
 * - 对比类只给一条时，补 A / B 两个实体；
 * - 用户写了多个问句 / 分点问题时，拆成对应 facet 的检索式（STORM 式多视角覆盖）；
 * - 支持 site:example.com / -site:example.com 域名过滤；
 * - 保留模型给的原始检索式，不替换。
 */
import { asStr } from "@gm/shared/util";
type Dict = Record<string, unknown>;
export const MAX_QUERIES = 5;
const STOP_ZH = /(请问|帮我|麻烦|一下|怎么样|怎么|如何|为什么|是什么|有哪些|能不能|可不可以|可以|需要|想要|我想|的|了|吗|呢|吧|啊|呀|和|与|及|或)/g;
const SPLIT_RE = /[\s,，。;；、/|()（）[\]【】]+/g;
const FRESH_RE = /(最新|今天|今日|昨天|本周|这周|最近|目前|现在|实时|新闻|股价|汇率|价格|天气|比分|赛况|版本|发布|更新|release|changelog|latest|today|news|price|weather)/i;
const DOCS_RE = /(api|文档|doc|docs|documentation|报错|error|异常|安装|install|配置|config|github|版本|version|sdk|接口)/i;
const CMP_RE = /(对比|区别|差异|哪个好|vs\.?|versus|compare)/i;
const HOWTO_RE = /(怎么|如何|教程|步骤|how\s*to|tutorial|guide|指南)/i;
const ACADEMIC_RE = /(论文|paper|arxiv|学术|研究|实验|journal|conference)/i;
const CMP_SPLIT_RE = /\s*(?:vs\.?|versus|对比|和|与)\s*/i;
const YEAR_RE = /(19|20)\d{2}/;
const CJK_RE = /[\u4e00-\u9fff]/;
const LATIN_RE = /[a-z0-9][a-z0-9_+.#-]{1,}/g;
const SITE_RE = /(?:^|\s)(-?)(?:site|domain):([^\s"'，。；;)\]]+)/gi;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
function clean(q: unknown): string {
  let s = asStr(q).trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "");
  s = s.replace(/\s+/g, " ");
  return s.replace(/^[ ，。；;、/|]+|[ ，。；;、/|]+$/g, "").slice(0, 120);
}
/** 去掉口语 / 疑问词，留下关键词式。 */
function compact(q: unknown): string {
  let s = asStr(q).replace(STOP_ZH, " ");
  s = s.replace(SPLIT_RE, " ").trim();
  return s || asStr(q).trim();
}
/** 去重用的轻量 token：拉丁词 + 中文二字片段。 */
function tokens(q: unknown): Set<string> {
  const s = asStr(q).toLowerCase();
  const out = new Set<string>();
  for (const m of s.matchAll(LATIN_RE)) out.add(m[0]);
  for (const m of s.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0];
    for (let i = 0; i < seg.length - 1; i += 1) out.add(seg.slice(i, i + 2));
  }
  return out;
}
function similar(a: unknown, b: unknown): boolean {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return false;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  return inter / Math.max(1, ta.size + tb.size - inter) >= 0.8;
}
export function detectIntent(text: unknown, queries: unknown[]): string {
  const s = [asStr(text), ...(queries ?? []).map((q) => asStr(q))].join(" ");
  if (CMP_RE.test(s)) return "compare";
  if (FRESH_RE.test(s)) return "fresh";
  if (ACADEMIC_RE.test(s)) return "academic";
  if (DOCS_RE.test(s)) return "docs";
  if (HOWTO_RE.test(s)) return "howto";
  return "general";
}
export function freshnessOf(intent: string, text: unknown): string {
  if (intent !== "fresh" && intent !== "news") return "";
  const s = asStr(text);
  if (/(今天|今日|实时|刚刚|now|breaking)/i.test(s)) return "day";
  if (/(昨天|本周|这周|最近|最新|latest|week)/i.test(s)) return "week";
  if (/(本月|这个月|month)/i.test(s)) return "month";
  return "year";
}
/** 把用户 / 工具传入的 recency 归一成 day / week / month / year。 */
export function normalizeRecency(v: unknown): string {
  const s = asStr(v).trim().toLowerCase();
  if (!s) return "";
  if (["day", "today", "24h", "1d", "oneday", "一天", "今天", "今日", "日"].includes(s)) return "day";
  if (["week", "7d", "oneweek", "一周", "本周", "这周", "周"].includes(s)) return "week";
  if (["month", "30d", "onemonth", "一个月", "本月", "这个月", "月"].includes(s)) return "month";
  if (["year", "365d", "oneyear", "一年", "今年", "年"].includes(s)) return "year";
  return "";
}
/** 域名归一：小写、去协议 / 路径 / 通配前缀；不合法返回空串。 */
export function normalizeDomain(v: unknown): string {
  let s = asStr(v).trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^[a-z]+:\/\//i, "");
  s = s.split(/[/?#]/)[0];
  s = s.replace(/^\*\./, "").replace(/^\.+/, "").replace(/\.+$/, "");
  if (s.startsWith("www.")) s = s.slice(4);
  if (!s || s.length > 253 || !s.includes(".") || !DOMAIN_RE.test(s)) return "";
  return s;
}
/** 从文本中抽取 site:example.com / -site:example.com 并返回去掉操作符后的文本。 */
export function extractSiteOperators(text: unknown): { text: string; include: string[]; exclude: string[] } {
  const src = asStr(text);
  const include: string[] = [];
  const exclude: string[] = [];
  const out = src.replace(SITE_RE, (_m, neg: string, host: string) => {
    const d = normalizeDomain(host);
    if (d) (neg ? exclude : include).push(d);
    return " ";
  });
  return { text: out.replace(/\s+/g, " ").trim(), include, exclude };
}
function consumeDomains(list: string[], exclude: string[], raw: unknown): void {
  if (raw === undefined || raw === null) return;
  const rows = Array.isArray(raw) ? raw : String(raw).split(/[,\s]+/);
  for (const row of rows) {
    const s = asStr(row).trim();
    if (!s) continue;
    const neg = s.startsWith("-") || s.startsWith("!");
    const d = normalizeDomain(neg ? s.slice(1) : s);
    if (!d) continue;
    if (neg) { if (!exclude.includes(d)) exclude.push(d); }
    else if (!list.includes(d)) list.push(d);
  }
}
function language(text: string): string {
  const s = asStr(text);
  if (CJK_RE.test(s)) return "zh";
  if (LATIN_RE.test(s.toLowerCase())) {
    LATIN_RE.lastIndex = 0;
    return "en";
  }
  return "";
}
export interface SearchFacet {
  id: string;
  label: string;
  queries: string[];
}
export interface SearchPlan {
  intent: string;
  freshness: string;
  language: string;
  queries: string[];
  /** 子问题 / 对比实体分组；每条 query 至少归入一个 facet（没被分组的进 main）。 */
  facets: SearchFacet[];
  includeDomains: string[];
  excludeDomains: string[];
  recency: string;
}
/** 把用户原话拆成多个子问题（问号 / 分号 / 换行 / 句号 / 编号列表）。 */
function splitSubQuestions(text: string): string[] {
  const raw = asStr(text).trim();
  if (!raw) return [];
  let parts = raw.split(/[?？；;\n]+/).map((s) => s.trim()).filter((s) => s.length >= 4);
  if (parts.length < 2) {
    parts = raw.split(/(?<=[。！!])\s*/).map((s) => s.trim()).filter((s) => s.length >= 6);
  }
  if (parts.length < 2) {
    const numbered = raw.split(/\n+/).map((s) => s.replace(/^\s*(?:\d+[.、)．]|[-*•])\s*/, "").trim())
      .filter((s) => s.length >= 4);
    if (numbered.length >= 2) parts = numbered;
  }
  const out: string[] = [];
  for (const p of parts) {
    const q = clean(compact(p)).slice(0, 80);
    if (q.length < 2) continue;
    if (out.some((x) => similar(x, q))) continue;
    out.push(q);
    if (out.length >= 4) break;
  }
  return out;
}
export interface PlanOptions {
  recency?: unknown;
  domains?: unknown;
}
/** 整理检索式；cfg 预留给后续接「检索偏好」，P0 不读取。 */
export function plan(userText: unknown, modelQueries: unknown, _cfg: Dict | null = null, now: Date | null = null,
  opts: PlanOptions = {}): SearchPlan {
  const includeDomains: string[] = [];
  const excludeDomains: string[] = [];
  const userParsed = extractSiteOperators(userText);
  userParsed.include.forEach((d) => { if (!includeDomains.includes(d)) includeDomains.push(d); });
  userParsed.exclude.forEach((d) => { if (!excludeDomains.includes(d)) excludeDomains.push(d); });
  consumeDomains(includeDomains, excludeDomains, opts.domains);
  const raw = Array.isArray(modelQueries) ? modelQueries : [modelQueries];
  const base: string[] = [];
  for (const item of raw) {
    const parsed = extractSiteOperators(item);
    parsed.include.forEach((d) => { if (!includeDomains.includes(d)) includeDomains.push(d); });
    parsed.exclude.forEach((d) => { if (!excludeDomains.includes(d)) excludeDomains.push(d); });
    const q = clean(parsed.text) || clean(item);
    if (!q) continue;
    if (base.some((x) => similar(q, x))) continue;
    base.push(q);
    if (base.length >= MAX_QUERIES) break;
  }
  const qs: string[] = base.slice();
  const addQuery = (q: unknown): string => {
    const val = clean(q).slice(0, 120);
    if (!val || qs.length >= MAX_QUERIES) return "";
    if (qs.some((x) => similar(val, x))) return "";
    qs.push(val);
    return val;
  };
  const text = userParsed.text || asStr(userText);
  const intent = detectIntent(text, qs);
  const explicitRecency = normalizeRecency(opts.recency);
  const fresh = explicitRecency || freshnessOf(intent, text + " " + qs.join(" "));
  // 只有一条：补一条关键词式（不动原检索式）
  if (qs.length > 0 && qs.length < 2) {
    const cmp = compact(qs[0]);
    if (cmp && cmp !== qs[0] && cmp.length >= 2 && !similar(cmp, qs[0])) qs.push(cmp);
  }
  // 时效类：补当前年份，避免模型给「最新价格」却不带时间锚点。
  // 最多补前两条，控制检索次数与额度消耗。
  if (fresh) {
    const year = String((now ?? new Date()).getFullYear());
    for (const q of [...qs].slice(0, 2)) {
      if (qs.length >= MAX_QUERIES) break;
      if (YEAR_RE.test(q)) continue;
      const cand = (q + " " + year).trim();
      if (!qs.includes(cand)) qs.push(cand);
    }
  }
  // 对比类只有一条：补 A / B 两个实体
  const facetQueries = new Map<string, string[]>(); // facetId -> queries
  const facetLabels = new Map<string, string>();
  if (intent === "compare" && qs.length === 1) {
    const parts = qs[0].split(CMP_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 3) {
      parts.slice(0, 3).forEach((p, i) => {
        if (p.length >= 2 && !qs.includes(p)) {
          const added = addQuery(p);
          if (added) {
            const id = "entity:" + i;
            facetQueries.set(id, [added]);
            facetLabels.set(id, p.slice(0, 40));
          }
        }
      });
    }
  }
  // 多问句 / 分点问题：拆成子问题 facet（多视角覆盖，最多 4 条）
  if (qs.length < MAX_QUERIES) {
    const subs = splitSubQuestions(text);
    if (subs.length >= 2) {
      subs.forEach((sub, i) => {
        const added = addQuery(sub);
        if (added) {
          const id = "sub:" + i;
          facetQueries.set(id, [added]);
          facetLabels.set(id, sub.slice(0, 40));
        }
      });
    }
  }
  if (!qs.length && text.trim()) qs.push(clean(text).slice(0, 80));
  // 组装 facets：特殊分组在前，未被分组的查询进 main，保证每条 query 都有归属。
  const assigned = new Set<string>();
  const facets: SearchFacet[] = [];
  for (const [id, list] of facetQueries.entries()) {
    const hit = list.filter((q) => qs.includes(q));
    if (!hit.length) continue;
    hit.forEach((q) => assigned.add(q));
    facets.push({ id, label: facetLabels.get(id) || id, queries: hit });
  }
  const mainQs = qs.filter((q) => !assigned.has(q));
  if (mainQs.length) facets.push({ id: "main", label: "主问题", queries: mainQs });
  return {
    intent,
    freshness: fresh,
    language: language(text || qs.join(" ")),
    queries: qs.slice(0, MAX_QUERIES),
    facets,
    includeDomains,
    excludeDomains,
    recency: explicitRecency,
  };
}
/** 首轮结果很弱时的补搜式：只加一个定向查询，返回空串表示不补。 */
export function fallbackQuery(planData: unknown, userText = ""): string {
  const p = planData && typeof planData === "object" && !Array.isArray(planData)
    ? (planData as Dict) : {};
  const qs = Array.isArray(p["queries"]) ? (p["queries"] as unknown[]) : [];
  const intent = asStr(p["intent"]) || "general";
  const base = qs.length ? clean(qs[0]) : clean(userText).slice(0, 80);
  if (!base) return "";
  const low = base.toLowerCase();
  let cand: string;
  if (intent === "docs" && !/(文档|docs|documentation|api|github)/.test(low)) {
    cand = base + " 官方文档";
  } else if ((intent === "fresh" || intent === "news") && !/(最新|latest|20\d\d)/.test(low)) {
    cand = base + " 最新";
  } else {
    cand = compact(base);
  }
  cand = clean(cand);
  if (!cand || cand === base || qs.map((q) => asStr(q)).includes(cand)) return "";
  return cand;
}
