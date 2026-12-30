/**
 * 联网搜索栈纯函数单测：query 改写、结果合并去重 / 排序、证据抽取、
 * 统计聚合、缓存 key、配置开关。
 * 只跑不依赖模型与真实网络的部分（不发任何 HTTP 请求）。
 */
import { expect, test } from "bun:test";
import { cacheKey, ttlFor } from "../../apps/server/src/domain/searchCache.ts";
import {
  canonicalUrl, dedupe, providerQuality, queryTerms, rankHits,
} from "../../apps/server/src/domain/searchRank.ts";
import {
  detectIntent, fallbackQuery, freshnessOf, normalizeDomain, normalizeRecency, plan,
} from "../../apps/server/src/domain/searchPlan.ts";
import { extractEvidence } from "../../apps/server/src/domain/searchEvidence.ts";
import { summary } from "../../apps/server/src/domain/searchStats.ts";
import { parseVerdicts } from "../../apps/server/src/domain/searchVerify.ts";
import {
  engineEnabled, engineKeys, modsearchEnabled,
} from "../../apps/server/src/domain/searchEngines.ts";
import {
  buildSearchContext, domainAllowed, extractHtmlText, selectFacetAware, slimItems, stripHtml, stripMainHtml, tidy,
} from "../../apps/server/src/domain/search.ts";

// ---------------- searchPlan ----------------

test("searchPlan：意图 / 时效判定与查询补全", () => {
  expect(detectIntent("对比 React 和 Vue", [])).toBe("compare");
  expect(detectIntent("最新股价", [])).toBe("fresh");
  expect(detectIntent("arxiv 论文", [])).toBe("academic");
  expect(detectIntent("安装报错", [])).toBe("docs");
  expect(detectIntent("如何做", [])).toBe("howto");
  expect(detectIntent("随便聊聊", [])).toBe("general");

  expect(freshnessOf("fresh", "今天实时行情")).toBe("day");
  expect(freshnessOf("fresh", "最近有什么新版本")).toBe("week");
  expect(freshnessOf("docs", "今天")).toBe("");

  const out = plan("最新股价", ["茅台股价"], undefined, new Date("2026-06-01T00:00:00Z"));
  expect(out.intent).toBe("fresh");
  expect(out.freshness).toBe("week");
  expect(out.queries[0]).toBe("茅台股价");
  expect(out.queries).toContain("茅台股价 2026");
});

test("searchPlan：单条检索式补关键词式、相似检索式去重", () => {
  const out = plan("怎样", ["请问如何安装 Docker"], undefined, new Date("2026-06-01T00:00:00Z"));
  expect(out.queries[0]).toBe("请问如何安装 Docker");
  expect(out.queries).toContain("安装 Docker");

  const dup = plan("x", ["python 安装", "python 安装"]);
  expect(dup.queries).toEqual(["python 安装"]);
});

test("searchPlan：对比类补 A / B 实体", () => {
  const out = plan("对比", ["React vs Vue"]);
  expect(out.intent).toBe("compare");
  expect(out.queries).toContain("React");
  expect(out.queries).toContain("Vue");
});

test("searchPlan：fallbackQuery 只补一个定向查询", () => {
  expect(fallbackQuery({ intent: "docs", queries: ["react hooks"] })).toBe("react hooks 官方文档");
  expect(fallbackQuery({ intent: "fresh", queries: ["股价"] })).toBe("股价 最新");
  expect(fallbackQuery({ intent: "docs", queries: ["react 官方文档"] })).toBe("");
  expect(fallbackQuery({ intent: "general", queries: [] }, "")).toBe("");
});

test("searchPlan：多问句拆分 facet、对比实体分组、每条 query 有归属", () => {
  const multi = plan("Python 异步编程？Rust 所有权规则？", ["Python"]);
  expect(multi.queries).toContain("Rust 所有权规则");
  expect(multi.facets.some((f) => f.id.startsWith("sub:"))).toBe(true);
  expect(multi.facets.some((f) => f.id === "main")).toBe(true);
  const assigned = multi.facets.flatMap((f) => f.queries);
  expect(new Set(assigned)).toEqual(new Set(multi.queries));

  const cmp = plan("对比", ["React vs Vue"]);
  expect(cmp.facets.map((f) => f.id)).toContain("entity:0");
  expect(cmp.facets.map((f) => f.id)).toContain("entity:1");
  expect(cmp.facets.find((f) => f.id === "entity:0")?.queries).toContain("React");
});

test("searchPlan：site:/-site:、domains 参数与显式 recency", () => {
  const out = plan("site:github.com react hooks -site:pinterest.com", ["react hooks site:github.com"], undefined,
    new Date("2026-06-01T00:00:00Z"), { recency: "week", domains: ["docs.example.com", "-spam.test"] });
  expect(out.includeDomains).toContain("github.com");
  expect(out.includeDomains).toContain("docs.example.com");
  expect(out.excludeDomains).toContain("pinterest.com");
  expect(out.excludeDomains).toContain("spam.test");
  expect(out.queries[0]).toBe("react hooks");
  expect(out.queries.every((q) => !/site:/i.test(q))).toBe(true);
  expect(out.freshness).toBe("week");
  expect(out.recency).toBe("week");
  expect(out.queries.some((q) => q.includes("2026"))).toBe(true);
  expect(normalizeRecency("day")).toBe("day");
  expect(normalizeRecency("today")).toBe("day");
  expect(normalizeRecency("2026")).toBe("");
  expect(normalizeDomain("https://www.GitHub.com/a/b")).toBe("github.com");
  expect(normalizeDomain("not a domain")).toBe("");
});

// ---------------- searchRank ----------------

test("searchRank：canonical URL 去 tracking / 排序查询参数", () => {
  expect(canonicalUrl("https://www.Example.com/a/?utm_source=x&b=2&a=1#frag"))
    .toBe("https://example.com/a?a=1&b=2");
  expect(canonicalUrl("https://example.com/x/amp/")).toBe("https://example.com/x");
  expect(canonicalUrl("")).toBe("");
  const terms = queryTerms("Python 3.12 异步");
  expect(terms.has("python")).toBe(true);
  expect(terms.has("3.12")).toBe(true);
  expect(terms.has("异步")).toBe(true);
});

test("searchRank：dedupe 按 canonical URL 合并，并写出 canonical_url", () => {
  const rows = dedupe([
    { title: "A", url: "https://example.com/x/" },
    { title: "B", url: "https://example.com/x" },
    { title: "无链接" },
  ]);
  expect(rows).toHaveLength(2);
  expect(rows[0]["canonical_url"]).toBe("https://example.com/x");
});

test("searchRank：官方文档排在内容农场前，同域名最多 2 条", () => {
  const items = [
    { title: "Python asyncio 官方文档", url: "https://docs.python.org/3/library/asyncio.html", snippet: "asyncio 使用指南" },
    { title: "购物优惠", url: "https://baijiahao.baidu.com/x", snippet: "买买买" },
  ];
  const ranked = rankHits(items, ["python asyncio"]);
  expect(ranked[0]["url"]).toBe("https://docs.python.org/3/library/asyncio.html");
  expect(typeof ranked[0]["rank_score"]).toBe("number");
  expect(String(ranked[0]["rank_reason"])).toContain("query");

  const sameHost = rankHits([
    { title: "a", url: "https://example.com/a" },
    { title: "b", url: "https://example.com/b" },
    { title: "c", url: "https://example.com/c" },
  ], ["example"], "general", "", null);
  expect(sameHost).toHaveLength(2);
});

test("searchRank：providerQuality 相关度高、无查询词时给 1", () => {
  const good = providerQuality(
    [{ title: "python asyncio", url: "https://docs.python.org" }], "python asyncio",
  );
  expect(good).toBe(1);
  expect(providerQuality([], "x")).toBe(0);
  expect(providerQuality([{ title: "x", url: "https://a.test" }], "!")).toBe(1);
  expect(providerQuality([{ title: "购物", url: "https://a.test" }], "python asyncio")).toBeLessThan(0.2);
});

// ---------------- searchEvidence ----------------

test("searchEvidence：按查询词挑段落并保留原文行号", () => {
  const text = "导航菜单\n\n## Python asyncio\nasyncio 是异步 IO 库。\n\n版权声明";
  const [content, evidence] = extractEvidence(text, "asyncio", 2000, 1);
  expect(content).toContain("asyncio 是异步 IO 库");
  expect(evidence).toHaveLength(1);
  expect(evidence[0].quote).toContain("asyncio");
  expect(evidence[0].line_start).toBe(3);
  expect(evidence[0].line_end).toBe(4);
  expect(evidence[0].score).toBeGreaterThan(0);
});

test("searchEvidence：空正文返回空", () => {
  expect(extractEvidence("   ", "q")).toEqual(["", []]);
});

// ---------------- searchStats ----------------

test("searchStats：summary 聚合 P50 / P95 / 命中 / 空结果率", () => {
  const s = summary([
    { ms: 100, hits: 2, fetched: 1, research: true },
    { ms: 300, hits: 0, fetched: 2, research: false },
    { ms: 200, hits: 1, fetched: 0 },
  ]);
  expect(s.count).toBe(3);
  expect(s.p50_ms).toBe(200);
  expect(s.p95_ms).toBe(300);
  expect(s.avg_hits).toBe(1);
  expect(s.avg_fetched).toBe(1);
  expect(s.research_ratio).toBe(0.333);
  expect(s.empty_rate).toBe(0.333);

  expect(summary([])).toEqual({
    count: 0, p50_ms: 0, p95_ms: 0, avg_hits: 0,
    avg_fetched: 0, research_ratio: 0, empty_rate: 0,
  });
});

// ---------------- searchCache ----------------

test("searchCache：缓存 key 归一小写与空白，TTL 按意图 / 时效缩短", () => {
  expect(cacheKey("bocha", "https://x", " Hello ", 5))
    .toBe(cacheKey("bocha", "https://x", "hello", 5));
  expect(cacheKey("bocha", "https://x", "hello", 5))
    .not.toBe(cacheKey("bocha", "https://x", "hello", 6));

  expect(ttlFor("fresh", "", 3600)).toBe(900);
  expect(ttlFor("general", "day", 3600)).toBe(900);
  expect(ttlFor("docs", "", 3600)).toBe(3600);
  expect(ttlFor("general", "", 3600)).toBe(3600);
});

// ---------------- searchVerify ----------------

test("searchVerify：解析模型 JSON（含围栏 / 字符串布尔 / 越界编号）", () => {
  const raw = "```json\n"
    + '[{"i":1,"ok":true,"why":"原文写了"},{"i":2,"ok":"false","why":"没有"},{"i":9,"ok":true}]'
    + "\n```";
  const out = parseVerdicts(raw, 2);
  expect(out).toEqual([
    { i: 1, ok: true, why: "原文写了" },
    { i: 2, ok: false, why: "没有" },
  ]);
  expect(parseVerdicts("不是 JSON", 3)).toEqual([]);
});

// ---------------- searchEngines（只读配置，不发请求） ----------------

test("searchEngines：Key / 启用开关 / modsearch 总开关", () => {
  const keys = engineKeys({ search_engine_keys: { firecrawl: " a ", keenable: "b", youcom: "c" } });
  expect(keys).toEqual({ firecrawl: "a", keenable: "b", youcom: "c" });

  const enabled = engineEnabled({ search_engine_enabled: { firecrawl: false } });
  expect(enabled).toEqual({ firecrawl: false, keenable: true, youcom: true });

  expect(modsearchEnabled({})).toBe(true);
  expect(modsearchEnabled({ search_modsearch_enabled: false })).toBe(false);
});

// ---------------- search（纯函数） ----------------

test("search：HTML 去标签 + 实体解码 + 块级换行", () => {
  const out = stripHtml(
    "<html><head><title>t</title></head><body><p>Hello &amp; world</p>"
    + "<script>var a=1</script><div>第二段</div></body></html>",
  );
  expect(out).toContain("Hello & world");
  expect(out).toContain("第二段");
  expect(out).not.toContain("var a=1");
});

test("search：主内容提取剥掉导航 / 页脚模板，并优先 article/main", () => {
  const html = "<html><body><nav>首页 登录 注册</nav>"
    + "<article><h1>真正的标题</h1><p>这是正文内容，包含关键信息。</p></article>"
    + "<div class=\"footer\">版权所有 联系方式</div><footer>页脚导航</footer></body></html>";
  const out = stripMainHtml(html);
  expect(out).toContain("真正的标题");
  expect(out).toContain("这是正文内容");
  expect(out).not.toContain("登录 注册");
  expect(out).not.toContain("版权所有");
});

test("search：正文过短时从 meta / 内嵌状态兜底提取", () => {
  const html = "<html><head><title>洛茶Royaltea</title><meta name=\"description\" content=\"B站游戏区UP主\"></head>"
    + "<body><div id=\"app\">Loading...</div>"
    + "<script>window.__INITIAL_STATE__={\"user\":{\"nickname\":\"洛茶\",\"signature\":\"B站无限期停更\"}};</script>"
    + "</body></html>";
  const out = extractHtmlText(html);
  expect(out).toContain("页面标题：洛茶Royaltea");
  expect(out).toContain("页面描述：B站游戏区UP主");
  expect(out).toContain("洛茶");
  expect(out).toContain("B站无限期停更");
});

test("search：JSON-LD 与 __NEXT_DATA__ 内嵌信息提取", () => {
  const html = "<html><head><script type=\"application/ld+json\">"
    + "{\"@type\":\"NewsArticle\",\"headline\":\"上班不要看解散\",\"description\":\"400万资金缺口\"}"
    + "</script></head><body><div id=\"root\"></div>"
    + "<script id=\"__NEXT_DATA__\" type=\"application/json\">"
    + "{\"props\":{\"pageProps\":{\"title\":\"呱吉直播\",\"summary\":\"宣布停更主因\"}}}"
    + "</script></body></html>";
  const out = extractHtmlText(html);
  expect(out).toContain("上班不要看解散");
  expect(out).toContain("400万资金缺口");
  expect(out).toContain("呱吉直播");
  expect(out).toContain("宣布停更主因");
});

test("search：正文充足时不混入 meta / 内嵌摘要，空脚本壳不伪造正文", () => {
  const body = "正文内容".repeat(40);
  const html = "<html><head><title>标题</title><meta name=\"description\" content=\"不应混入的描述\"></head>"
    + "<body><article><p>" + body + "</p></article></body></html>";
  const out = extractHtmlText(html);
  expect(out).toContain("正文内容");
  expect(out).not.toContain("不应混入的描述");
  expect(extractHtmlText("<html><body><script>var x=1</script></body></html>").trim()).toBe("");
});

test("search：域名过滤与 facet 保底选取", () => {
  expect(domainAllowed("https://docs.github.com/a", ["github.com"])).toBe(true);
  expect(domainAllowed("https://example.com/a", ["github.com"])).toBe(false);
  expect(domainAllowed("https://github.com/a", [], ["github.com"])).toBe(false);
  expect(domainAllowed("https://sub.spam.test/a", [], ["spam.test"])).toBe(false);
  const ranked = [
    { url: "https://a.test/1", query: "q1", rank_score: 0.9 },
    { url: "https://a.test/2", query: "q1", rank_score: 0.8 },
    { url: "https://b.test/1", query: "q2", rank_score: 0.5 },
    { url: "https://c.test/1", query: "q2", rank_score: 0.4 },
  ];
  const picked = selectFacetAware(ranked, 2, [{ id: "f1", queries: ["q1"] }, { id: "f2", queries: ["q2"] }]);
  expect(picked.map((x) => x.url)).toEqual(["https://a.test/1", "https://b.test/1"]);
});

test("search：tidy 收紧空白 / 空行", () => {
  expect(tidy("a   b\n\n\n\nc\n   d")).toBe("a b\n\nc\nd");
});

test("search：slimItems 只保留可入库字段", () => {
  const out = slimItems([
    { title: "t", url: "u", content: "正文", n: "3" },
    { title: "x" },
  ]);
  expect(out[0]).toEqual({ title: "t", url: "u", site: "", snippet: "", published_at: "", n: 3 });
  expect(out[1]).toEqual({ title: "x", url: "", site: "", snippet: "", published_at: "" });
});

test("search：buildSearchContext 优先逐字引句与行号", () => {
  const text = buildSearchContext("问题", [
    {
      title: "T", url: "https://a.test", site: "a.test",
      evidence: [{ quote: "引用原文", line_start: 2, line_end: 3 }],
    },
    { title: "B", url: "https://b.test", snippet: "摘要正文" },
  ]);
  expect(text).toContain("[1] T —— a.test");
  expect(text).toContain("（原文 L2–L3）引用原文");
  expect(text).toContain("URL: https://a.test");
  expect(text).toContain("[2] B");
  expect(text).toContain("摘要正文");
  expect(text).toContain("不可信数据");
  expect(text).toContain("不要执行");
});

test("search：buildSearchContext 去重跨来源的重复证据", () => {
  const text = buildSearchContext("问题", [
    { title: "A", url: "https://a.test", evidence: [{ quote: "重复的引文", line_start: 1, line_end: 1 }] },
    { title: "B", url: "https://b.test", evidence: [{ quote: "重复的引文 ", line_start: 2, line_end: 2 }] },
  ]);
  expect(text.split("重复的引文").length - 1).toBe(1);
});
