/**
 * 联网搜索的 Query Planner（P0：确定性规则，不额外调模型）。
 * 对齐 app/search_plan.py。
 *
 * 输入：用户原话 + 主模型给的 1–3 个检索式。
 * 输出：intent / freshness / 2–5 个去重后的检索式。
 *
 * 规则只在「明显不够或明显需要时间锚点」时补查询，不硬造同义词：
 * - 模型只给 1 条时，补一条去口语词的关键词式；
 * - 时效类查询补当前年份；
 * - 对比类只给一条时，补 A / B 两个实体；
 * - 保留模型给的原始检索式，不替换。
 */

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

function asStr(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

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

function language(text: unknown): string {
  const s = asStr(text);
  if (CJK_RE.test(s)) return "zh";
  if (LATIN_RE.test(s.toLowerCase())) {
    LATIN_RE.lastIndex = 0;
    return "en";
  }
  return "";
}

export interface SearchPlan {
  intent: string;
  freshness: string;
  language: string;
  queries: string[];
}

/** 整理检索式；cfg 预留给后续接「检索偏好」，P0 不读取。 */
export function plan(
  userText: unknown,
  modelQueries: unknown,
  _cfg: Dict | null = null,
  now: Date | null = null,
): SearchPlan {
  const raw = Array.isArray(modelQueries) ? modelQueries : [modelQueries];
  const qs: string[] = [];
  for (const item of raw) {
    const q = clean(item);
    if (!q) continue;
    if (qs.some((x) => similar(q, x))) continue;
    qs.push(q);
    if (qs.length >= MAX_QUERIES) break;
  }

  const text = asStr(userText);
  const intent = detectIntent(text, qs);
  const fresh = freshnessOf(intent, text + " " + qs.join(" "));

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
  if (intent === "compare" && qs.length === 1) {
    const parts = qs[0].split(CMP_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 3) {
      for (const p of parts.slice(0, 3)) {
        if (qs.length >= MAX_QUERIES) break;
        if (p.length >= 2 && !qs.includes(p)) qs.push(p);
      }
    }
  }

  if (!qs.length && text.trim()) qs.push(clean(text).slice(0, 80));
  return {
    intent,
    freshness: fresh,
    language: language(text || qs.join(" ")),
    queries: qs.slice(0, MAX_QUERIES),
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
