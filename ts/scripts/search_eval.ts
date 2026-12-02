/**
 * 离线检索评测入口（对齐 scripts/search_eval.py）。
 *
 *   bun run scripts/search_eval.ts
 *   bun run scripts/search_eval.ts --json
 *   bun run scripts/search_eval.ts --golden tests/search_eval/golden.jsonl
 *
 * 默认阈值：domain_hit >= 0.8、citation_ok == 1.0、unsupported_ok >= 0.9。
 * 不联网、不调模型；用于改排序 / 引用校验后的快速回归。
 */
import { defaultGoldenPath, evaluate, loadCases } from "../apps/server/src/domain/searchEval.ts";

function argNum(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return fallback;
  const v = Number(process.argv[i + 1]);
  return Number.isFinite(v) ? v : fallback;
}

function argStr(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return fallback;
  return String(process.argv[i + 1]);
}

const golden = argStr("--golden", defaultGoldenPath());
const json = process.argv.includes("--json");
const minDomain = argNum("--min-domain-hit", 0.8);
const minCite = argNum("--min-citation-ok", 1.0);
const minUnsupported = argNum("--min-unsupported-ok", 0.9);

const result = evaluate(loadCases(golden));
if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  for (const r of result.cases) {
    const flag = r.domain_ok && r.bad_ok && r.unsupported_ok ? "✓" : "✗";
    console.log(`${flag} ${r.id.padEnd(22)} top=${(r.top_host || "-").padEnd(28)} `
      + `div=${r.diversity.toFixed(2)} bad=[${r.bad.join(", ")}] unsupported=${r.unsupported}`);
  }
  const m = result.metrics;
  console.log(`\nmetrics: cases=${m.cases} domain_hit=${m.domain_hit.toFixed(3)} `
    + `citation_ok=${m.citation_ok.toFixed(3)} unsupported_ok=${m.unsupported_ok.toFixed(3)} `
    + `avg_diversity=${m.avg_diversity.toFixed(2)}`);
}

const m = result.metrics;
const failed: string[] = [];
if (m.domain_hit < minDomain) failed.push("domain_hit");
if (m.citation_ok < minCite) failed.push("citation_ok");
if (m.unsupported_ok < minUnsupported) failed.push("unsupported_ok");
if (failed.length) {
  console.log("FAIL: " + failed.join("、"));
  process.exit(1);
}
console.log("PASS");
