/**
 * 联网搜索流水线（runSearchFlow）的行为测试：
 * 事件顺序、Query Planner 扩写、深度检索补搜、失败提示、来源编号。
 * 搜索服务用本地 stub；抓正文在单测里关闭（SSRF 校验不允许本机地址）。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

const dataDir = mkdtempSync(join(tmpdir(), "gm-search-flow-"));
process.env.GM_DATA_DIR = dataDir;

interface Call { url: string; body: Dict }
const calls: Call[] = [];
let mode: "ok" | "fail" | "weak" = "ok";

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json().catch(() => ({}))) as Dict;
    calls.push({ url: new URL(req.url).pathname, body });
    if (mode === "fail") return new Response("boom", { status: 500 });
    const q = String(body["query"] ?? "");
    const rows = mode === "weak"
      ? [1, 2, 3].map((i) => ({ name: `x${i}`, url: `https://weak.example/${i}`, snippet: "z" }))
      : [
        { name: `${q} 官方文档`, url: "https://docs.example/a", snippet: `${q} 文档说明 API 用法` },
        { name: `${q} 教程`, url: "https://guide.example/b", snippet: `${q} 教程步骤与示例` },
        { name: `${q} 参考`, url: "https://ref.example/c", snippet: `${q} 参考手册与配置` },
      ];
    return Response.json({ code: 200, data: { webPages: { value: rows } } });
  },
});

function cfg(): Dict {
  return {
    search_provider: "bocha",
    search_url: `http://127.0.0.1:${stub.port}/search`,
    search_api_key: "test",
    search_count: 3,
    search_fetch: false,
    search_merged_max: 12,
    search_research_merged_max: 20,
    search_research_enabled: true,
  };
}

function collector(): { events: Dict[]; emit: (ev: Dict) => void } {
  const events: Dict[] = [];
  return { events, emit: (ev) => { events.push(ev); } };
}

let runSearchFlow: typeof import("../../apps/server/src/domain/searchFlow.ts")["runSearchFlow"];

beforeAll(async () => {
  ({ runSearchFlow } = await import("../../apps/server/src/domain/searchFlow.ts"));
});

afterAll(() => {
  stub.stop(true);
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test("正常检索：事件顺序 + 来源编号 + 参考资料", async () => {
  mode = "ok";
  calls.length = 0;
  const { events, emit } = collector();
  const r = await runSearchFlow(["科技新闻"], {
    sid: "s_flow_ok", cfg: cfg(), emit, userText: "今天的科技新闻",
  });
  expect(r.ok).toBe(true);
  expect(events.map((e) => e["type"])).toEqual(["searching", "search_queries", "search_hits", "sources"]);
  expect(events[2]["count"]).toBe(3);
  const items = events[3]["items"] as Dict[];
  expect(items.length).toBe(3);
  expect(items.map((x) => x["n"])).toEqual([1, 2, 3]);
  expect(r.text).toContain("参考资料");
  expect(r.text).toContain("[1]");
  // 时效类检索式补了年份（Query Planner）
  const qs = events[1]["queries"] as string[];
  expect(qs.length).toBeGreaterThan(1);
  // 指标准确落盘（search_stats.jsonl）
  const stats = await import("../../apps/server/src/domain/searchStats.ts");
  expect(stats.load().length).toBeGreaterThan(0);
});

test("弱结果补搜：research 档追加一次定向检索", async () => {
  mode = "weak";
  calls.length = 0;
  const weakCfg = { ...cfg(), search_count: 2 };
  const { events, emit } = collector();
  const r = await runSearchFlow(["系统复刻"], {
    sid: "s_flow_weak", cfg: weakCfg, emit, userText: "最新版本怎么复刻",
  });
  expect(r.ok).toBe(true);
  const qEvents = events.filter((e) => e["type"] === "search_queries");
  // 首轮 + 补搜各一条
  expect(qEvents.length).toBe(2);
  expect(calls.length).toBeGreaterThanOrEqual(2);
});

test("recency / domains：传给服务商 freshness，客户端按域名过滤", async () => {
  mode = "ok";
  calls.length = 0;
  const { events, emit } = collector();
  const r = await runSearchFlow(["唯一查询xyz"], {
    sid: "s_flow_filter", cfg: cfg(), emit, userText: "最新科技新闻",
    recency: "day", domains: ["docs.example"],
  });
  expect(r.ok).toBe(true);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls[0].body["freshness"]).toBe("oneDay");
  expect(r.hits.map((x) => x["url"])).toEqual(["https://docs.example/a"]);
  const planEvent = events.find((e) => e["type"] === "search_queries");
  expect(planEvent?.["freshness"]).toBe("day");
  expect(planEvent?.["include_domains"]).toEqual(["docs.example"]);
});

test("搜索服务失败：search_error + 明确文本", async () => {
  mode = "fail";
  calls.length = 0;
  const { events, emit } = collector();
  const r = await runSearchFlow(["任意"], {
    sid: "s_flow_fail", cfg: cfg(), emit, userText: "任意",
  });
  expect(r.ok).toBe(false);
  expect(events.map((e) => e["type"])).toEqual(["searching", "search_queries", "search_error"]);
  expect(String(events[2]["message"])).toContain("联网搜索失败");
  expect(r.text.startsWith("❌")).toBe(true);
});

test("空 queries：不发请求，直接提示", async () => {
  const { events, emit } = collector();
  const r = await runSearchFlow([], { sid: "s_flow_empty", cfg: cfg(), emit });
  expect(r.ok).toBe(false);
  expect(events.length).toBe(0);
  expect(r.text).toContain("缺少 queries");
});
