/**
 * 联网搜索指标看板（对齐 scripts/search_stats_report.py）。
 *
 *   bun run scripts/search_stats_report.ts
 *   bun run scripts/search_stats_report.ts --json
 *
 * 读取 data/cache/search_stats.jsonl，输出次数 / P50 / P95 / 平均命中 / 平均抓取 / 空结果率。
 */
import { summary } from "../apps/server/src/domain/searchStats.ts";

const s = summary();
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(s, null, 2));
  process.exit(0);
}
if (!s.count) {
  console.log("还没有搜索指标（data/cache/search_stats.jsonl 为空）。");
  process.exit(0);
}
console.log(`搜索次数：${s.count}`);
console.log(`延迟：P50 ${s.p50_ms} ms / P95 ${s.p95_ms} ms`);
console.log(`平均命中：${s.avg_hits.toFixed(2)} 条 · 平均抓取：${s.avg_fetched.toFixed(2)} 页`);
console.log(`深度检索占比：${(s.research_ratio * 100).toFixed(1)}% · `
  + `空结果率：${(s.empty_rate * 100).toFixed(1)}%`);
