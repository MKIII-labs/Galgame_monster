#!/usr/bin/env bun
/**
 * 语音 AI 矫正评测脚本（Phase 0 基线 / 后续回归）。
 *
 * 用法（仓库根目录）：
 *   bun run ts/scripts/eval-stt-polish.ts --cases resources/eval/speech-polish/cases.sample.jsonl
 *   bun run ts/scripts/eval-stt-polish.ts --api v2 --cases data/eval/stt-polish/cases.jsonl
 *
 * 默认读取 data/server.json（或 GM_DATA_DIR/server.json）拿到正在运行的应用地址与 token。
 * --api v1：只发送 {text}，用于评测当前旧实现；
 * --api v2：发送 raw_text/context/mode 等新契约字段，用于 Phase 1 后的回归。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const TS_DIR = resolve(import.meta.dir, "..");
const ROOT = resolve(TS_DIR, "..");

interface EvalCase {
  id: string;
  category: string;
  raw: string;
  expected: string;
  acceptable?: string[];
  protected_spans?: string[];
  must_include?: string[];
  mode?: string;
  context?: Record<string, unknown>;
  notes?: string;
}

interface BestMatch {
  exact: boolean;
  dist: number;
  cer: number;
  target: string;
}

interface CaseResult {
  id: string;
  category: string;
  raw: string;
  predicted: string;
  expected: string;
  exact: boolean;
  raw_exact: boolean;
  raw_cer: number;
  pred_cer: number;
  raw_dist: number;
  pred_dist: number;
  classification: string;
  over_edit_chars: number;
  protected_checked: number;
  protected_preserved: number;
  must_include_checked: number;
  must_include_hit: number;
  latency_ms: number;
  server_latency_ms: number | null;
  status: string;
  fallback_reason: string;
  suggested: boolean;
  suggestion_text: string;
  suggestion_exact: boolean;
  suggestion_cer: number | null;
  error: string;
  note: string;
}

function usage(): void {
  console.log(`用法：bun run scripts/eval-stt-polish.ts [选项]

选项：
  --cases <path>       用例 JSONL（默认 data/eval/stt-polish/cases.jsonl）
  --api v1|v2          接口模式（默认 v1：当前旧 /api/stt/polish 只发 {text}）
  --base-url <url>     显式服务地址（默认读 data/server.json）
  --token <token>      显式服务 token（默认读 data/server.json）
  --out-dir <dir>      报告输出目录（默认 data/eval/stt-polish/reports）
  --timeout-ms <ms>    单条请求超时（默认 60000）
  --limit <n>          只跑前 n 条（调试用）
  --mode <m>           覆盖所有用例的模式（light / standard，用于 A/B 对比）
  --label <name>       报告文件名前缀（默认 eval-v2 / baseline-v1）
  --help               显示帮助`);
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    if (a === "--help" || a === "-h") { out["help"] = "1"; continue; }
    if (!a.startsWith("--")) throw new Error(`未知参数：${a}`);
    const key = a.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith("--")) throw new Error(`参数 ${a} 缺少值`);
    out[key] = val;
    i += 1;
  }
  return out;
}

function readRuntime(): { baseUrl: string; token: string } {
  const dataDir = process.env["GM_DATA_DIR"] || join(ROOT, "data");
  const file = join(dataDir, "server.json");
  let st: Record<string, unknown>;
  try {
    st = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`应用没有在运行：找不到或无法读取 ${file}（可显式传 --base-url 与 --token）`);
  }
  const port = Number(st["port"] || 0);
  const token = String(st["token"] || "");
  if (!port) throw new Error("server.json 缺少 port");
  return { baseUrl: `http://127.0.0.1:${port}`, token };
}

function readCases(file: string): EvalCase[] {
  const text = readFileSync(file, "utf8");
  const cases: EvalCase[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (e) {
      throw new Error(`${file}:${i + 1} JSON 解析失败：${(e as Error).message}`);
    }
    const o = raw as Partial<EvalCase>;
    if (!o || typeof o.id !== "string" || typeof o.raw !== "string" || typeof o.expected !== "string") {
      throw new Error(`${file}:${i + 1} 缺少 id/raw/expected`);
    }
    cases.push({
      id: o.id,
      category: String(o.category || "uncategorized"),
      raw: o.raw,
      expected: o.expected,
      acceptable: Array.isArray(o.acceptable) ? o.acceptable.map(String) : [],
      protected_spans: Array.isArray(o.protected_spans) ? o.protected_spans.map(String) : [],
      must_include: Array.isArray(o.must_include) ? o.must_include.map(String) : [],
      mode: o.mode || "standard",
      context: o.context && typeof o.context === "object" ? o.context : {},
      notes: String(o.notes || ""),
    });
  }
  return cases;
}

function chars(s: string): string[] {
  return Array.from(s);
}

function levenshtein(a: string, b: string): number {
  const x = chars(a);
  const y = chars(b);
  if (x.length === 0) return y.length;
  if (y.length === 0) return x.length;
  let prev = new Array<number>(y.length + 1);
  let cur = new Array<number>(y.length + 1);
  for (let j = 0; j <= y.length; j += 1) prev[j] = j;
  for (let i = 1; i <= x.length; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= y.length; j += 1) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[y.length] ?? 0;
}

function bestMatch(text: string, expectedList: string[]): BestMatch {
  const t = text.trim();
  let best: BestMatch = { exact: false, dist: Number.POSITIVE_INFINITY, cer: Number.POSITIVE_INFINITY, target: "" };
  for (const target of expectedList) {
    const tt = target.trim();
    const dist = levenshtein(t, tt);
    const denom = Math.max(1, chars(tt).length);
    const cer = dist / denom;
    const exact = t === tt;
    if (exact || cer < best.cer || (cer === best.cer && dist < best.dist)) {
      best = { exact, dist, cer, target: tt };
    }
  }
  return best;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? null;
}

function round(n: number, digits = 2): number {
  const k = 10 ** digits;
  return Math.round(n * k) / k;
}

function pct(n: number, d: number): string {
  if (!d) return "—";
  return `${round((n / d) * 100, 1)}%`;
}

async function callPolish(
  baseUrl: string,
  token: string,
  api: "v1" | "v2",
  c: EvalCase,
  timeoutMs: number,
  modeOverride: string,
): Promise<{
  ok: boolean; predicted: string; suggestion: string; status: string; fallbackReason: string;
  serverLatency: number | null; error: string; latency: number;
}> {
  const payload: Record<string, unknown> = api === "v2"
    ? {
        request_id: `eval_${c.id}`,
        mode: modeOverride || c.mode || "standard",
        raw_text: c.raw,
        segments: [{ text: c.raw, start_ms: 0, end_ms: 0 }],
        context: {
          app_mode: "solo",
          language: "zh",
          input_before: "",
          input_after: "",
          selected_text: "",
          recent_messages: [],
          glossary: [],
          ...(c.context ?? {}),
        },
        options: { show_diff: true, allow_context: true, verify: true, log: true },
      }
    : { text: c.raw };
  const t0 = performance.now();
  try {
    const res = await fetch(`${baseUrl}/api/stt/polish`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Auth-Token": token },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latency = performance.now() - t0;
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try { data = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 JSON */ }
    if (!res.ok) {
      return {
        ok: false, predicted: c.raw, suggestion: "", status: "http_error", fallbackReason: "",
        serverLatency: null, error: `HTTP ${res.status} ${text.slice(0, 120)}`, latency,
      };
    }
    const status = String(data["status"] || (api === "v1" ? "legacy-v1" : "ok"));
    const correctedText = typeof data["corrected"] === "string" ? data["corrected"] as string
      : (typeof data["text"] === "string" ? data["text"] as string : null);
    if (correctedText === null) {
      return {
        ok: false, predicted: c.raw, suggestion: "", status: "bad_response", fallbackReason: "",
        serverLatency: null, error: text.slice(0, 160), latency,
      };
    }
    // suggest 不自动改正文：自动应用结果按原文计；建议文本单独评估
    const suggested = status === "suggest" && correctedText !== c.raw;
    const predicted = suggested ? c.raw : correctedText;
    return {
      ok: true,
      predicted,
      suggestion: suggested ? correctedText : "",
      status,
      fallbackReason: String(data["fallback_reason"] || ""),
      serverLatency: typeof data["latency_ms"] === "number" ? data["latency_ms"] as number : null,
      error: "",
      latency,
    };
  } catch (e) {
    return {
      ok: false, predicted: c.raw, suggestion: "", status: "timeout_or_network", fallbackReason: "",
      serverLatency: null, error: (e as Error)?.message || String(e), latency: performance.now() - t0,
    };
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args["help"]) { usage(); return; }
  const api = args["api"] === "v2" ? "v2" : "v1";
  const casesFile = resolve(ROOT, args["cases"] || join("data", "eval", "stt-polish", "cases.jsonl"));
  let baseUrl = args["base-url"] || "";
  let token = args["token"] || "";
  if (!baseUrl || !token) {
    const rt = readRuntime();
    baseUrl = baseUrl || rt.baseUrl;
    token = token || rt.token;
  }
  baseUrl = baseUrl.replace(/\/+$/, "");
  const timeoutMs = Math.max(1000, Number.parseInt(args["timeout-ms"] || "60000", 10) || 60000);
  const outDir = resolve(ROOT, args["out-dir"] || join("data", "eval", "stt-polish", "reports"));
  const modeOverride = args["mode"] || "";
  const label = args["label"] || "";
  let cases = readCases(casesFile);
  const limit = Number.parseInt(args["limit"] || "0", 10);
  if (limit > 0) cases = cases.slice(0, limit);

  console.log(`评测：api=${api} cases=${cases.length} mode=${modeOverride || "case"} file=${casesFile}`);
  const results: CaseResult[] = [];
  for (const c of cases) {
    const expectedList = [c.expected, ...(c.acceptable ?? [])];
    const r = await callPolish(baseUrl, token, api, c, timeoutMs, modeOverride);
    const rawBest = bestMatch(c.raw, expectedList);
    const predBest = bestMatch(r.predicted, expectedList);
    let classification: string;
    let overEditChars = 0;
    if (!r.ok) {
      classification = "request_error";
    } else if (rawBest.exact && predBest.exact) {
      classification = "clean_ok";
    } else if (rawBest.exact && !predBest.exact) {
      classification = "over_edit";
      overEditChars = r.predicted === c.raw ? 0 : levenshtein(c.raw, r.predicted);
    } else if (!rawBest.exact && predBest.exact) {
      classification = "fixed";
    } else if (predBest.cer < rawBest.cer - 1e-9) {
      classification = "improved_partial";
    } else if (predBest.cer > rawBest.cer + 1e-9) {
      classification = "worsened";
    } else {
      classification = "unchanged";
    }
    let protectedChecked = 0;
    let protectedPreserved = 0;
    for (const span of c.protected_spans ?? []) {
      if (!span || !c.raw.includes(span)) continue;
      protectedChecked += 1;
      if (countOccurrences(r.predicted, span) >= countOccurrences(c.raw, span)) protectedPreserved += 1;
    }
    let mustChecked = 0;
    let mustHit = 0;
    for (const term of c.must_include ?? []) {
      if (!term) continue;
      mustChecked += 1;
      if (r.predicted.includes(term)) mustHit += 1;
    }
    const suggested = r.status === "suggest" && !!r.suggestion;
    const suggestionBest = suggested ? bestMatch(r.suggestion, expectedList) : null;
    results.push({
      id: c.id,
      category: c.category,
      raw: c.raw,
      predicted: r.predicted,
      expected: c.expected,
      exact: r.ok && predBest.exact,
      raw_exact: rawBest.exact,
      raw_cer: round(rawBest.cer, 4),
      pred_cer: round(predBest.cer, 4),
      raw_dist: rawBest.dist,
      pred_dist: predBest.dist,
      classification,
      over_edit_chars: overEditChars,
      protected_checked: protectedChecked,
      protected_preserved: protectedPreserved,
      must_include_checked: mustChecked,
      must_include_hit: mustHit,
      latency_ms: round(r.latency, 1),
      server_latency_ms: r.serverLatency === null ? null : round(r.serverLatency, 1),
      status: r.status,
      fallback_reason: r.fallbackReason,
      suggested,
      suggestion_text: r.suggestion,
      suggestion_exact: suggestionBest ? suggestionBest.exact : false,
      suggestion_cer: suggestionBest ? round(suggestionBest.cer, 4) : null,
      error: r.error,
      note: c.notes ?? "",
    });
  }

  const n = results.length;
  const okCount = results.filter((r) => r.classification !== "request_error").length;
  const rawExactCount = results.filter((r) => r.raw_exact).length;
  const errorCases = results.filter((r) => !r.raw_exact);
  const fixed = results.filter((r) => r.classification === "fixed").length;
  const improvedPartial = results.filter((r) => r.classification === "improved_partial").length;
  const worsened = results.filter((r) => r.classification === "worsened").length;
  const unchanged = results.filter((r) => r.classification === "unchanged").length;
  const cleanCases = results.filter((r) => r.raw_exact);
  const overEdits = results.filter((r) => r.classification === "over_edit");
  const overEditChars = overEdits.reduce((s, x) => s + x.over_edit_chars, 0);
  const protectedChecked = results.reduce((s, x) => s + x.protected_checked, 0);
  const protectedPreserved = results.reduce((s, x) => s + x.protected_preserved, 0);
  const mustChecked = results.reduce((s, x) => s + x.must_include_checked, 0);
  const mustHit = results.reduce((s, x) => s + x.must_include_hit, 0);
  const avgRawCer = errorCases.length ? errorCases.reduce((s, x) => s + x.raw_cer, 0) / errorCases.length : 0;
  const avgPredCer = errorCases.length ? errorCases.reduce((s, x) => s + x.pred_cer, 0) / errorCases.length : 0;
  const latencies = results.map((x) => x.latency_ms);
  const fallbackCount = results.filter((x) => x.status === "fallback").length;
  const degradedCount = results.filter((x) => x.status === "fallback" || !!x.fallback_reason).length;
  const requestErrors = results.filter((x) => x.classification === "request_error").length;
  const affected = results.filter((x) => x.status === "applied" || x.status === "suggest").length;
  const suggestRows = results.filter((x) => x.suggested);
  const suggestPotentialFixed = suggestRows.filter((x) => x.suggestion_exact).length;
  const suggestPotentialImproved = suggestRows.filter((x) => !x.raw_exact
    && x.suggestion_cer !== null && x.suggestion_cer < x.raw_cer - 1e-9).length;
  const statusCounts: Record<string, number> = {};
  for (const x of results) statusCounts[x.status] = (statusCounts[x.status] || 0) + 1;

  const categories = [...new Set(results.map((x) => x.category))].sort();
  const byCategory = categories.map((cat) => {
    const rows = results.filter((x) => x.category === cat);
    const errs = rows.filter((x) => !x.raw_exact);
    return {
      category: cat,
      total: rows.length,
      raw_exact: rows.filter((x) => x.raw_exact).length,
      fixed: rows.filter((x) => x.classification === "fixed").length,
      improved_partial: rows.filter((x) => x.classification === "improved_partial").length,
      worsened: rows.filter((x) => x.classification === "worsened").length,
      over_edit: rows.filter((x) => x.classification === "over_edit").length,
      avg_raw_cer: errs.length ? round(errs.reduce((s, x) => s + x.raw_cer, 0) / errs.length, 4) : 0,
      avg_pred_cer: errs.length ? round(errs.reduce((s, x) => s + x.pred_cer, 0) / errs.length, 4) : 0,
    };
  });

  const summary = {
    generated_at: new Date().toISOString(),
    api,
    mode_override: modeOverride || null,
    cases_file: casesFile,
    base_url: baseUrl,
    total: n,
    ok: okCount,
    request_errors: requestErrors,
    raw_exact: rawExactCount,
    error_cases: errorCases.length,
    fixed,
    improved_partial: improvedPartial,
    worsened,
    unchanged,
    clean_cases: cleanCases.length,
    over_edit: overEdits.length,
    over_edit_chars: overEditChars,
    fixed_rate_on_error_cases: errorCases.length ? round(fixed / errorCases.length, 4) : null,
    improved_or_fixed_rate_on_error_cases: errorCases.length ? round((fixed + improvedPartial) / errorCases.length, 4) : null,
    worsened_rate_on_error_cases: errorCases.length ? round(worsened / errorCases.length, 4) : null,
    over_edit_rate_on_clean_cases: cleanCases.length ? round(overEdits.length / cleanCases.length, 4) : null,
    avg_raw_cer_error_cases: round(avgRawCer, 4),
    avg_pred_cer_error_cases: round(avgPredCer, 4),
    protected_checked: protectedChecked,
    protected_preserved: protectedPreserved,
    protected_preservation_rate: protectedChecked ? round(protectedPreserved / protectedChecked, 4) : null,
    must_include_checked: mustChecked,
    must_include_hit: mustHit,
    must_include_hit_rate: mustChecked ? round(mustHit / mustChecked, 4) : null,
    fallback_count: fallbackCount,
    degraded_count: degradedCount,
    status_counts: statusCounts,
    applied_or_suggest_count: affected,
    suggest_count: suggestRows.length,
    suggest_potential_fixed: suggestPotentialFixed,
    suggest_potential_improved: suggestPotentialImproved,
    latency_client_ms: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      min: latencies.length ? Math.min(...latencies) : null,
      max: latencies.length ? Math.max(...latencies) : null,
    },
    by_category: byCategory,
    results,
  };

  const md: string[] = [];
  md.push("# 语音 AI 矫正评测报告", "");
  md.push(`- 时间：${summary.generated_at}`);
  md.push(`- 接口：${summary.api}${modeOverride ? ` · 模式覆盖：${modeOverride}` : ""}（${summary.base_url}）`);
  md.push(`- 用例：${summary.cases_file}`);
  md.push(`- 总数 ${n}，成功 ${okCount}，请求错误 ${requestErrors}，原始已正确 ${rawExactCount}，有错误 ${errorCases.length}`);
  md.push("", "## 汇总指标", "");
  md.push("| 指标 | 值 |", "|---|---|");
  md.push(`| 错误用例修正率（fixed / error） | ${pct(fixed, errorCases.length)}（${fixed}/${errorCases.length}） |`);
  md.push(`| 修正或部分改善率（fixed+improved / error） | ${pct(fixed + improvedPartial, errorCases.length)}（${fixed + improvedPartial}/${errorCases.length}） |`);
  md.push(`| 错误用例变差率（worsened / error） | ${pct(worsened, errorCases.length)}（${worsened}/${errorCases.length}） |`);
  md.push(`| 正确原文被改率（over_edit / clean） | ${pct(overEdits.length, cleanCases.length)}（${overEdits.length}/${cleanCases.length}） |`);
  md.push(`| 正确原文被改字符数 | ${overEditChars} |`);
  md.push(`| 错误用例平均 CER：raw → pred | ${round(avgRawCer * 100, 2)}% → ${round(avgPredCer * 100, 2)}% |`);
  md.push(`| 保护片段保持率 | ${pct(protectedPreserved, protectedChecked)}（${protectedPreserved}/${protectedChecked}） |`);
  md.push(`| must_include 命中率 | ${pct(mustHit, mustChecked)}（${mustHit}/${mustChecked}） |`);
  md.push(`| 延迟（client）p50 / p95 / max | ${percentile(latencies, 50) ?? "—"}ms / ${percentile(latencies, 95) ?? "—"}ms / ${latencies.length ? Math.max(...latencies) : "—"}ms |`);
  md.push(`| 状态分布 | ${Object.entries(statusCounts).map(([k, v]) => `${k}:${v}`).join(" / ") || "—"} |`);
  md.push(`| 仅建议（suggest，不自动改正文） | ${suggestRows.length} 条；其中建议正确 ${suggestPotentialFixed} 条、建议有改善 ${suggestPotentialImproved} 条 |`);
  md.push(`| fallback 数量 | ${fallbackCount}（含模型失败但确定性兜底：${degradedCount}） |`);
  md.push("", "## 分类统计", "");
  md.push("| 类别 | 总数 | 原文正确 | 修正 | 部分改善 | 变差 | 过度改写 | 平均 CER raw→pred |");
  md.push("|---|---:|---:|---:|---:|---:|---:|---|");
  for (const row of byCategory) {
    md.push(`| ${row.category} | ${row.total} | ${row.raw_exact} | ${row.fixed} | ${row.improved_partial} | ${row.worsened} | ${row.over_edit} | ${round(row.avg_raw_cer * 100, 2)}% → ${round(row.avg_pred_cer * 100, 2)}% |`);
  }
  md.push("", "## 逐条结果", "");
  md.push("| id | 类别 | 判定 | 状态 | 原文 CER→预测 CER | 延迟 | 保护 | 预测结果（截断） |");
  md.push("|---|---|---|---|---|---:|---|---|");
  for (const r of results) {
    const shown = r.suggested ? `建议：${r.suggestion_text}` : r.predicted;
    const predShort = shown.replace(/\s+/g, " ").slice(0, 80).replace(/\|/g, "\\|");
    const guard = r.protected_checked ? `${r.protected_preserved}/${r.protected_checked}` : "—";
    md.push(`| ${r.id} | ${r.category} | ${r.classification}${r.error ? " (" + r.error.slice(0, 40).replace(/\|/g, "/") + ")" : ""} | ${r.status} | ${round(r.raw_cer * 100, 1)}%→${round(r.pred_cer * 100, 1)}% | ${r.latency_ms}ms | ${guard} | ${predShort} |`);
  }
  md.push("");

  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const defaultPrefix = api === "v2" ? `eval-v2${modeOverride ? `-${modeOverride}` : ""}` : "baseline-v1";
  const baseName = `${label || defaultPrefix}-${stamp}`;
  const jsonPath = join(outDir, `${baseName}.json`);
  const mdPath = join(outDir, `${baseName}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  writeFileSync(mdPath, md.join("\n"), "utf8");
  console.log(md.join("\n"));
  console.log(`\n报告已写入：\n  ${mdPath}\n  ${jsonPath}`);
  if (n === 0) {
    throw new Error("用例为空");
  }
}

main().catch((e) => {
  console.error(`评测失败：${(e as Error)?.message || e}`);
  process.exit(1);
});
