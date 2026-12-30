/**
 * 联网搜索的一次完整执行流水线。
 *
 * 规划（searchPlan）→ 多检索式检索（searchMulti）→ 深度检索档的弱结果补搜
 * → 抓正文（fetchPages，逐页发 search_read）→ 指标（searchStats）
 * → 研究台账编号 → sources 事件 + 给模型的参考资料。
 *
 * 主聊天、子代理、工作流共用这一条链路；事件由调用方提供的 emit 推给前端。
 */
import { getSearchConf, searchMulti, fetchPages, buildSearchContext, slimItems, selectFacetAware } from "./search.ts";
import { fallbackQuery, plan as planQueries } from "./searchPlan.ts";
import { rankHits, semanticScoresAsync } from "./searchRank.ts";
import * as searchStats from "./searchStats.ts";
import { get as researchGet } from "./research.ts";
import { asStr as strOf, intOf } from "@gm/shared/util";
type Dict = Record<string, unknown>;
interface SearchFlowCtx {
  sid?: string;
  cfg?: Dict;
  emit?: (ev: Dict) => void;
  stop?: { isSet(): boolean } | null;
  /** 本轮用户原话（Query Planner 输入）。 */
  userText?: string;
  /** 深度检索档：放宽合并条数 / 正文字数，并在弱结果时补搜一次。 */
  researchMode?: boolean;
  /** 研究闸门任务用 agent_research_fetch_count；缺省用 search_fetch_count。 */
  fetchLimit?: number | null;
  /** 可选：显式时效过滤 day / week / month / year（工具参数传入）。 */
  recency?: unknown;
  /** 可选：限定/排除域名（工具参数传入，如 ["github.com", "-pinterest.com"]）。 */
  domains?: unknown;
}
interface SearchFlowResult {
  ok: boolean;
  /** 给模型的参考资料；失败/空结果时是明确说明。 */
  text: string;
  /** 台账编号后的来源（带 n）。 */
  items: Dict[];
  /** 原始命中（抓过正文的带 content / evidence）。 */
  hits: Dict[];
  /** 实际使用的检索式（规划 + 补搜）。 */
  queries: string[];
  /** 真正抓过正文的页面，用于落库 search.pages。 */
  pages: Array<{ title: string; url: string }>;
}
/** 首轮结果很弱：无结果，或前 8 条最高分 < 0.32 且总数 < 6（对齐 _hits_weak）。 */
function hitsWeak(hits: Dict[]): boolean {
  if (!hits.length) return true;
  const top = hits.slice(0, 8).map((it) => Number(it["rank_score"]) || 0);
  return Math.max(...top) < 0.32 && hits.length < 6;
}
export async function runSearchFlow(queries: unknown[], ctx: SearchFlowCtx,): Promise<SearchFlowResult> {
  const emit = (ev: Dict): void => {
    try {
      ctx.emit?.(ev);
    } catch {
      /* 推流失败不影响检索 */
    }
  };
  const cfg = ctx.cfg ?? {};
  const stopped = (): boolean => Boolean(ctx.stop?.isSet());
  const research = ctx.researchMode
    ?? (cfg["search_research_enabled"] === undefined ? true : Boolean(cfg["search_research_enabled"]));
  const conf = getSearchConf(cfg);
  const t0 = Date.now();
  // 1) Query Planner：用规划后的检索式替换模型原始输入（可扩到 5 条），并带上 facet / 域名 / recency
  const plan = planQueries(ctx.userText ?? "", queries, cfg, null, { recency: ctx.recency, domains: ctx.domains });
  let qs = plan.queries.length ? plan.queries : queries.map((q) => strOf(q)).filter(Boolean);
  if (!qs.length) {
    return { ok: false, text: "缺少 queries：请给 1–3 个关键词式检索式。", items: [], hits: [], queries: [], pages: [] };
  }
  const mergedMax = research
    ? intOf(cfg["search_research_merged_max"], 20)
    : intOf(cfg["search_merged_max"], 12);
  const searchOpts = {
    facets: plan.facets,
    includeDomains: plan.includeDomains,
    excludeDomains: plan.excludeDomains,
  };
  emit({ type: "searching" });
  emit({
    type: "search_queries", queries: qs, intent: plan.intent, freshness: plan.freshness,
    facets: plan.facets, include_domains: plan.includeDomains, exclude_domains: plan.excludeDomains,
  });
  // 2) 检索
  let hits: Dict[] = [];
  try {
    hits = await searchMulti(qs, conf.provider, conf.url, conf.key, conf.count,
      stopped, mergedMax, plan.intent, plan.freshness, searchOpts,);
  } catch (e) {
    const msg = strOf((e as Error)?.message ?? e) || "联网搜索失败";
    if (!stopped()) emit({ type: "search_error", message: "联网搜索失败：" + msg });
    return { ok: false, text: "❌ 联网搜索失败：" + msg, items: [], hits: [], queries: qs, pages: [] };
  }
  if (stopped()) {
    return { ok: false, text: "已停止本轮搜索。", items: [], hits: [], queries: qs, pages: [] };
  }
  // 3) 深度检索档：结果偏弱，或某个子问题 / 对比实体没有任何命中时，定向补搜一次
  const covered = new Set(hits.map((h) => strOf(h["facet"]) || "main"));
  const uncovered = plan.facets.filter((f) => !covered.has(f.id));
  if (research && (hitsWeak(hits) || uncovered.length > 0)) {
    const targetFacet = uncovered[0] || null;
    const fq = targetFacet
      ? fallbackQuery({ ...plan, queries: targetFacet.queries.slice(0, 1) }, ctx.userText ?? "")
      : fallbackQuery(plan, ctx.userText ?? "");
    if (fq && !qs.includes(fq)) {
      emit({ type: "search_queries", queries: [fq] });
      try {
        const extra = await searchMulti([fq], conf.provider, conf.url, conf.key, conf.count,
          stopped, mergedMax, plan.intent, plan.freshness, {
            ...searchOpts,
            facets: targetFacet ? [{ id: targetFacet.id, queries: [fq] }] : undefined,
          },);
        if (extra.length) {
          for (const row of extra) if (targetFacet) row["facet"] = targetFacet.id;
          const merged = [...hits, ...extra];
          const sem = await semanticScoresAsync([...qs, fq], merged);
          const mergedFacets = plan.facets.map((f) => (targetFacet && f.id === targetFacet.id
            ? { ...f, queries: [...f.queries, fq] } : f));
          const ranked = rankHits(merged, [...qs, fq], plan.intent, plan.freshness, null, sem);
          hits = selectFacetAware(ranked, Math.max(1, mergedMax), mergedFacets);
          qs = [...qs, fq];
        }
      } catch {
        /* 补搜失败不影响首轮结果 */
      }
    }
  }
  emit({ type: "search_hits", count: hits.length });
  if (!hits.length) {
    emit({ type: "search_error", message: "未搜索到相关结果。" });
    searchStats.record({
      provider: conf.provider, queries: qs.length, hits: 0, fetched: 0, research, ms: Date.now() - t0,
    });
    return {
      ok: false, text: "没有搜到相关结果；请如实说明没查到，不要凭记忆编造。", items: [], hits: [], queries: qs, pages: [],
    };
  }
  // 4) 抓正文（只用于本轮注入提示；逐页推进度）
  let nfetch = 0;
  if (cfg["search_fetch"] !== false) {
    const want = ctx.fetchLimit !== null && ctx.fetchLimit !== undefined
      ? ctx.fetchLimit : cfg["search_fetch_count"] ?? 4;
    nfetch = Math.max(0, Math.min(intOf(want, 4), hits.length));
  }
  const pages: Array<{ title: string; url: string }> = [];
  if (nfetch) {
    emit({ type: "search_fetching", total: nfetch });
    let done = 0;
    const chars = research
      ? cfg["search_research_fetch_chars"] ?? 4000
      : cfg["search_fetch_chars"] ?? 2500;
    try {
      hits = await fetchPages(hits, nfetch, strOf(cfg["search_fetch_reader"]) || "jina", (it, text, reason) => {
          if (stopped()) return;
          done += 1;
          const why = String(reason || "").trim().slice(0, 200);
          emit({
            type: "search_read", title: strOf(it["title"]) || strOf(it["url"]), url: strOf(it["url"]), ok: Boolean(text),
            done, total: nfetch, ...(why && !text ? { reason: why } : {}),
          });
        }, stopped, qs.join(" "), chars,);
    } catch (e) {
      console.log(`[搜索] 抓正文失败：${(e as Error).message}`);
    }
  }
  for (const it of hits.slice(0, nfetch)) {
    // 与 Python 一致：只登记真正抓到正文 / 证据的页面
    const hasBody = Boolean(strOf(it["content"]).trim())
      || (Array.isArray(it["evidence"]) && (it["evidence"] as unknown[]).length > 0);
    if (!hasBody) continue;
    const title = strOf(it["title"]) || strOf(it["url"]);
    const url = strOf(it["url"]);
    if (title || url) pages.push({ title, url });
  }
  searchStats.record({
    provider: conf.provider, queries: qs.length, hits: hits.length, fetched: nfetch, research, ms: Date.now() - t0,
  });
  // 5) 研究台账编号 + sources 事件
  const numbered = researchGet(ctx.sid).addSources(hits, qs.join(" "));
  const items = numbered.map(([n, it]) => ({...(it && typeof it === "object" && !Array.isArray(it) ? (it as Dict) : {}), n,
  }));
  if (!items.length) {
    // 有命中却没有可编号的来源（URL 缺失 / 非法）：明确失败，不给"看起来搜到了"的空壳
    emit({ type: "search_error", message: "检索到结果，但来源缺少可引用的 URL。" });
    return {
      ok: false, text: "检索到结果，但来源缺少可引用的 URL，无法给出引用编号；请如实说明未核实，不要编造来源。", items: [], hits, queries: qs, pages,
    };
  }
  emit({ type: "sources", items: slimItems(items) });
  return {
    ok: true, text: buildSearchContext(qs[0], items), items, hits, queries: qs, pages,
  };
}
