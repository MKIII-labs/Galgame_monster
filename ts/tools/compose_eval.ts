/**
 * 输入优化离线评测（Phase 0 评测台）。
 *
 * 读 eval/compose/golden.jsonl，启动本地服务调用 /api/compose，
 * 计算确定性指标；可选 --judge 用主模型做独立评审（goal / fact / actionability）。
 *
 * 用法（仓库根目录）：
 *   bun run ts/tools/compose_eval.ts --tag baseline
 *   bun run ts/tools/compose_eval.ts --limit 10 --judge 10
 *
 * 可选参数：--golden PATH / --out DIR / --limit N / --judge N / --concurrency N / --tag NAME
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "../packages/shared/src/paths.ts";
import { getApiConf, loadConfig } from "../apps/server/src/domain/config.ts";
import { quickChat } from "../apps/server/src/domain/llm/quick.ts";
import { loadsLoose } from "../apps/server/src/domain/agent/registry.ts";
import { RUBRIC_KEYS, validateCompose } from "../apps/server/src/api/compose/validate.ts";
import type { Rubric } from "../apps/server/src/api/compose/validate.ts";

type Dict = Record<string, unknown>;

interface GoldenCase {
  id: string;
  category: string;
  input: string;
  context?: Dict;
  expect?: "clarify" | "trae" | "task" | "any";
  must_keep?: string[];
  must_not?: string[];
  max_growth?: number;
  lang?: "zh" | "en";
}

interface CaseResult {
  id: string;
  category: string;
  input: string;
  expect: string;
  ok: boolean;
  style: string;
  styleOk: boolean;
  text: string;
  rubric: Rubric | null;
  serverJudge: Dict | null;
  facts: string[];
  warnings: string[];
  repairUsed: boolean;
  judgeRepairUsed: boolean;
  promptVersion: string;
  ms: number;
  growth: number;
  over: boolean;
  keepOk: boolean;
  forbidden: string[];
  structureOk: boolean;
  langOk: boolean;
  factRefOk: boolean | null;
  violations: string[];
  error?: string;
  judge?: { actionability: number; factual_grounding: number; goal_preserved: number; reason?: string } | null;
}

interface JudgeScores {
  actionability: number;
  factual_grounding: number;
  goal_preserved: number;
  reason?: string;
}

const TOKEN = "compose-eval";
const args = process.argv.slice(2);
function flag(name: string, def: string): string {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
}
const LIMIT = Math.max(0, Number(flag("--limit", "0")) || 0);
const JUDGE_N = Math.max(0, Number(flag("--judge", "0")) || 0);
const CONCURRENCY = Math.max(1, Number(flag("--concurrency", "2")) || 2);
const TAG = flag("--tag", "");
const ONLY = flag("--only", "").trim();
const GOLDEN = resolve(flag("--golden", resolve(ROOT, "eval", "compose", "golden.jsonl")));
const OUT_DIR = resolve(flag("--out", resolve(
  ROOT, "eval", "runs", `compose-${stamp()}`,
)));

function stamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function langOf(s: string): "zh" | "en" {
  const cjk = (s.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (s.match(/[a-z]/gi) ?? []).length;
  return cjk >= latin ? "zh" : "en";
}

function readCases(): GoldenCase[] {
  const raw = readFileSync(GOLDEN, "utf8");
  const out: GoldenCase[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("//")) continue;
    try {
      const row = JSON.parse(t) as GoldenCase;
      if (row.id && row.input) out.push(row);
    } catch (e) {
      console.log(`[eval] 跳过无效用例：${t.slice(0, 60)}`);
    }
  }
  const filtered = ONLY
    ? out.filter((c) => c.id.includes(ONLY) || c.category.includes(ONLY))
    : out;
  return LIMIT > 0 ? filtered.slice(0, LIMIT) : filtered;
}

function gitCommit(): string {
  try {
    const r = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: ROOT });
    return String(new TextDecoder().decode(r.stdout)).trim();
  } catch {
    return "";
  }
}

function gitDirty(): boolean {
  try {
    const r = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: ROOT });
    return String(new TextDecoder().decode(r.stdout)).trim().length > 0;
  } catch {
    return false;
  }
}

async function startServer(): Promise<{ url: string; stop: () => void }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, "run", "apps/server/src/index.ts"],
    cwd: resolve(ROOT, "ts"),
    env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /\[ts\] serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return {
        url: `http://127.0.0.1:${m[1]}`,
        stop: () => { try { proc.kill(); } catch { /* 已退出 */ } },
      };
    }
  }
  try { proc.kill(); } catch { /* 忽略 */ }
  throw new Error(`server 未就绪：\n${buf.slice(-2000)}`);
}

function factRefOk(c: GoldenCase, text: string): boolean | null {
  const ctx = (c.context || {}) as Dict;
  const paths: string[] = [];
  if (ctx["active_file"]) paths.push(String(ctx["active_file"]));
  if (Array.isArray(ctx["refs"])) {
    for (const r of ctx["refs"]) if (isDict(r) && r["path"]) paths.push(String(r["path"]));
  }
  if (!paths.length) return null;
  return paths.some((p) => {
    const base = p.split(/[\\/]/).pop() || p;
    return text.includes(p) || (base.length >= 3 && text.includes(base));
  });
}

async function runCase(url: string, c: GoldenCase): Promise<CaseResult> {
  const t0 = performance.now();
  let data: Dict = {};
  let error = "";
  try {
    const res = await fetch(`${url}/api/compose`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
      body: JSON.stringify({ text: c.input, action: "deep", context: c.context || {} }),
      signal: AbortSignal.timeout(180_000),
    });
    data = await res.json() as Dict;
    if (data["ok"] !== true) {
      error = String(data["error"] ?? "") + (data["message"] ? ": " + String(data["message"]) : "");
    }
  } catch (e) {
    error = String((e as Error).message || e);
  }
  const ms = Math.round(performance.now() - t0);
  const text = String(data["text"] ?? "");
  const style = String(data["style"] ?? "");
  const rubricRaw = data["rubric"];
  const rubric = isDict(rubricRaw) ? rubricRaw as unknown as Rubric : null;
  const facts = Array.isArray(data["facts_used"])
    ? (data["facts_used"] as Dict[]).map((f) => String(f["value"] ?? ""))
    : [];
  const warnings = Array.isArray(data["warnings"])
    ? (data["warnings"] as unknown[]).map((x) => String(x)) : [];
  const val = validateCompose({
    action: "deep",
    style,
    original: c.input,
    text,
    facts,
    rubric,
    rubricMissing: rubric ? [] : [...RUBRIC_KEYS],
  });
  const expect = c.expect || "any";
  const keepOk = (c.must_keep ?? []).every((k) => text.includes(k));
  const forbidden = (c.must_not ?? []).filter((k) => text.includes(k));
  const growth = text.length / Math.max(1, c.input.length);
  // 与校验器同口径：短输入允许至少 +600 字，避免把必要的具体化误判成“变长”。
  const growthCap = Math.max((c.max_growth ?? 1.8) * c.input.length, c.input.length + 600);
  // 英文按词数判定：字符阈值跨语言不可比，英文 5 段指令约 100–150 词。
  const enWords = (text.match(/[A-Za-z0-9'’-]+/g) ?? []).length;
  const over = style !== "clarify"
    && (c.lang === "en" ? enWords > 160 : text.length > growthCap);
  return {
    id: c.id,
    category: c.category,
    input: c.input,
    expect,
    ok: data["ok"] === true,
    style,
    styleOk: expect === "any" || style === expect,
    text,
    rubric,
    serverJudge: isDict(data["judge"]) ? data["judge"] as Dict : null,
    facts,
    warnings,
    repairUsed: data["repair_used"] === true,
    judgeRepairUsed: data["judge_repair_used"] === true,
    promptVersion: String(data["prompt_version"] ?? ""),
    ms,
    growth,
    // 澄清问题天然比短输入长，不计入“过度扩写”。
    over,
    keepOk,
    forbidden,
    structureOk: data["ok"] === true && val.violations.length === 0,
    langOk: !text || langOf(text) === (c.lang || "zh"),
    factRefOk: factRefOk(c, text),
    violations: val.violations,
    error,
  };
}

function judgePrompt(c: GoldenCase, text: string, facts: string[]): string {
  return "你是输入优化质量评审。根据原始输入、可用事实与优化结果，按 0–4 打分（4 最好）。\n"
    + "actionability：另一个 AI 拿到这条指令能否直接执行；若结果是澄清问题，则评问题是否具体可回答。\n"
    + "factual_grounding：是否只使用原文/事实中的具体名词，没有编造文件、接口、版本、数字。\n"
    + "goal_preserved：目标、对象、否定与限制是否保持。\n"
    + "只输出 JSON：{\"actionability\":0,\"factual_grounding\":0,\"goal_preserved\":0,\"reason\":\"...\"}\n\n"
    + "原始输入：\n" + c.input.slice(0, 4000) + "\n\n"
    + "可用事实：\n" + (facts.join("\n").slice(0, 1200) || "（无）") + "\n\n"
    + "优化结果：\n" + text.slice(0, 4000);
}

async function judgeCase(
  c: GoldenCase, text: string, facts: string[],
  conf: { apiKey: string; apiUrl: string; apiModel: string; cfg: Dict } | null,
): Promise<JudgeScores | null> {
  if (!conf) return null;
  try {
    const raw = await quickChat({
      apiKey: conf.apiKey,
      apiUrl: conf.apiUrl,
      apiModel: conf.apiModel,
      messages: [{ role: "user", content: judgePrompt(c, text, facts) }],
      maxTokens: 400,
      temperature: 0,
      source: "compose_eval_judge",
      useCache: false,
      json: true,
      cfg: conf.cfg,
    });
    const d = loadsLoose(raw);
    if (!isDict(d)) return null;
    const n = (v: unknown): number => Math.max(0, Math.min(4, Math.round(Number(v) || 0)));
    return {
      actionability: n(d["actionability"]),
      factual_grounding: n(d["factual_grounding"]),
      goal_preserved: n(d["goal_preserved"]),
      reason: String(d["reason"] ?? "").slice(0, 200),
    };
  } catch {
    return null;
  }
}

function pct(n: number, d: number): string {
  return d > 0 ? `${((n / d) * 100).toFixed(1)}%` : "-";
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i];
}

function mean(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

function summarize(results: CaseResult[]): Dict {
  const n = results.length;
  const cnt = (fn: (r: CaseResult) => boolean): number => results.filter(fn).length;
  const lat = results.map((r) => r.ms);
  const clarifyPred = results.filter((r) => r.style === "clarify" && r.expect !== "any");
  const clarifyExpect = results.filter((r) => r.expect === "clarify");
  const growRows = results.filter((r) => r.style !== "clarify");
  const refRows = results.filter((r) => r.factRefOk !== null);
  const rubricMean: Dict = {};
  for (const k of RUBRIC_KEYS) {
    const vals = results.map((r) => r.rubric?.[k]).filter((v): v is number => typeof v === "number");
    rubricMean[k] = Number(mean(vals).toFixed(2));
  }
  const judged = results.filter((r) => r.judge);
  const serverJudged = results.filter((r) => r.serverJudge);
  return {
    cases: n,
    ok_rate: pct(cnt((r) => r.ok), n),
    style_rate: pct(cnt((r) => r.styleOk), n),
    structure_rate: pct(cnt((r) => r.structureOk), n),
    keep_rate: pct(cnt((r) => r.keepOk), n),
    forbidden_cases: cnt((r) => r.forbidden.length > 0),
    over_growth_rate: pct(growRows.filter((r) => r.over).length, growRows.length),
    language_rate: pct(cnt((r) => r.langOk), n),
    facts_rate: pct(refRows.filter((r) => r.factRefOk === true).length, refRows.length),
    repair_rate: pct(cnt((r) => r.repairUsed), n),
    judge_repair_rate: pct(cnt((r) => r.judgeRepairUsed), n),
    clarify_precision: pct(clarifyPred.filter((r) => r.expect === "clarify").length, clarifyPred.length),
    clarify_recall: pct(clarifyExpect.filter((r) => r.style === "clarify").length, clarifyExpect.length),
    avg_growth: Number(mean(growRows.map((r) => r.growth)).toFixed(2)),
    p50_ms: percentile(lat, 50),
    p95_ms: percentile(lat, 95),
    rubric_mean: rubricMean,
    judge_cases: judged.length,
    judge_actionability: Number(mean(judged.map((r) => r.judge?.actionability ?? 0)).toFixed(2)),
    judge_factual: Number(mean(judged.map((r) => r.judge?.factual_grounding ?? 0)).toFixed(2)),
    judge_goal: Number(mean(judged.map((r) => r.judge?.goal_preserved ?? 0)).toFixed(2)),
    server_judge_cases: serverJudged.length,
    server_judge_actionability: Number(mean(serverJudged.map((r) => Number(r.serverJudge?.["actionability"]) || 0)).toFixed(2)),
    server_judge_factual: Number(mean(serverJudged.map((r) => Number(r.serverJudge?.["factual_grounding"]) || 0)).toFixed(2)),
    server_judge_goal: Number(mean(serverJudged.map((r) => Number(r.serverJudge?.["goal_preserved"]) || 0)).toFixed(2)),
  };
}

function categoryTable(results: CaseResult[]): Array<Dict> {
  const cats = [...new Set(results.map((r) => r.category))];
  return cats.map((cat) => {
    const rows = results.filter((r) => r.category === cat);
    const n = rows.length;
    return {
      category: cat,
      cases: n,
      style_rate: pct(rows.filter((r) => r.styleOk).length, n),
      keep_rate: pct(rows.filter((r) => r.keepOk).length, n),
      structure_rate: pct(rows.filter((r) => r.structureOk).length, n),
      over: rows.filter((r) => r.over).length,
    };
  });
}

function mdReport(meta: Dict, summary: Dict, cats: Array<Dict>, results: CaseResult[]): string {
  const lines: string[] = [];
  lines.push(`# 输入优化评测报告${meta["tag"] ? ` · ${meta["tag"]}` : ""}`, "");
  lines.push(`- 时间：${meta["at"]}`);
  lines.push(`- 提交：${meta["commit"] || "-"}${meta["dirty"] ? "（工作区有未提交改动）" : ""}`);
  lines.push(`- 模型：${meta["model"] || "-"}`);
  lines.push(`- 用例：${summary["cases"]}（金标：${meta["golden"]}）`);
  lines.push(`- 说明：基线用于后续迭代对照；“结构合规”来自确定性校验，“judge”为独立模型评审抽样。`, "");
  lines.push("## 总览", "", "| 指标 | 数值 |", "| --- | --- |");
  for (const k of [
    "ok_rate", "style_rate", "structure_rate", "keep_rate", "forbidden_cases",
    "over_growth_rate", "language_rate", "facts_rate", "repair_rate", "judge_repair_rate",
    "clarify_precision",
    "clarify_recall", "avg_growth", "p50_ms", "p95_ms",
  ]) lines.push(`| ${k} | ${String(summary[k])} |`);
  lines.push("", "### rubric 自评均值", "", "| 维度 | 均值 |", "| --- | --- |");
  for (const [k, v] of Object.entries(summary["rubric_mean"] as Dict)) lines.push(`| ${k} | ${String(v)} |`);
  if (summary["judge_cases"]) {
    lines.push("", "### 独立评审（抽样）", "", "| 维度 | 均值 |", "| --- | --- |");
    lines.push(`| actionability | ${String(summary["judge_actionability"])} |`);
    lines.push(`| factual_grounding | ${String(summary["judge_factual"])} |`);
    lines.push(`| goal_preserved | ${String(summary["judge_goal"])} |`);
  }
  if (summary["server_judge_cases"]) {
    lines.push("", "### 服务端独立评审（所有非澄清用例）", "", "| 维度 | 均值 |", "| --- | --- |");
    lines.push(`| actionability | ${String(summary["server_judge_actionability"])} |`);
    lines.push(`| factual_grounding | ${String(summary["server_judge_factual"])} |`);
    lines.push(`| goal_preserved | ${String(summary["server_judge_goal"])} |`);
  }
  lines.push("", "## 分类", "", "| 分类 | 用例 | 风格命中 | 必保留 | 结构 | 超长 |", "| --- | --- | --- | --- | --- | --- |");
  for (const c of cats) {
    lines.push(`| ${c["category"]} | ${c["cases"]} | ${c["style_rate"]} | ${c["keep_rate"]} | ${c["structure_rate"]} | ${c["over"]} |`);
  }
  const fails = results.filter((r) => !r.ok || !r.styleOk || !r.keepOk
    || r.forbidden.length || !r.structureOk || r.over || r.error);
  lines.push("", `## 失败 / 偏差用例（${fails.length}）`, "");
  for (const r of fails.slice(0, 25)) {
    const why: string[] = [];
    if (!r.ok) why.push(`ok=false${r.error ? `(${r.error})` : ""}`);
    if (!r.styleOk) why.push(`style=${r.style}/expect=${r.expect}`);
    if (!r.keepOk) why.push("缺必保留词");
    if (r.forbidden.length) why.push(`出现禁止词：${r.forbidden.join(",")}`);
    if (!r.structureOk) why.push(`结构：${r.violations.join("；") || "-"}`);
    if (r.over) why.push(`超长 x${r.growth.toFixed(1)}`);
    lines.push(`- **${r.id}**（${r.category}）：${why.join("；")}`);
  }
  lines.push("", "## 明细", "", "见同目录 `report.json`。", "");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const cases = readCases();
  if (!cases.length) throw new Error(`没有读到用例：${GOLDEN}`);
  const cfg = loadConfig();
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
  const judgeConf = apiKey ? { apiKey, apiUrl, apiModel, cfg } : null;

  console.log(`[eval] ${cases.length} 条用例 · 模型 ${apiModel || "-"} · 并发 ${CONCURRENCY}`);
  const srv = await startServer();
  console.log(`[eval] server ${srv.url}`);
  const results = new Array<CaseResult>(cases.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, cases.length) }, async () => {
    while (true) {
      const i = next;
      next += 1;
      if (i >= cases.length) return;
      results[i] = await runCase(srv.url, cases[i]);
      console.log(`[eval] ${i + 1}/${cases.length} ${cases[i].id} ${results[i].ok ? "ok" : "fail"} `
        + `${results[i].ms}ms style=${results[i].style}`);
    }
  });
  await Promise.all(workers);
  srv.stop();

  if (JUDGE_N > 0) {
    const picked: number[] = [];
    for (let k = 0; k < Math.min(JUDGE_N, results.length); k += 1) {
      picked.push(Math.floor((k * results.length) / Math.min(JUDGE_N, results.length)));
    }
    console.log(`[eval] 独立评审 ${picked.length} 条…`);
    let j = 0;
    const judgeWorkers = Array.from({ length: Math.min(2, picked.length) }, async () => {
      while (true) {
        const pos = j;
        j += 1;
        if (pos >= picked.length) return;
        const idx = picked[pos];
        const r = results[idx];
        r.judge = r.ok && r.text ? await judgeCase(cases[idx], r.text, r.facts, judgeConf) : null;
      }
    });
    await Promise.all(judgeWorkers);
  }

  const summary = summarize(results);
  const cats = categoryTable(results);
  const meta = {
    tag: TAG,
    at: new Date().toISOString(),
    commit: gitCommit(),
    dirty: gitDirty(),
    model: apiModel,
    golden: GOLDEN,
    cases: cases.length,
    prompt_versions: [...new Set(results.map((r) => r.promptVersion).filter(Boolean))],
  };
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(resolve(OUT_DIR, "report.json"),
    JSON.stringify({ meta, summary, categories: cats, cases: results }, null, 2), "utf8");
  writeFileSync(resolve(OUT_DIR, "report.md"), mdReport(meta, summary, cats, results), "utf8");

  console.log("[eval] 总览");
  for (const [k, v] of Object.entries(summary)) {
    if (typeof v === "object") continue;
    console.log(`  ${k}: ${String(v)}`);
  }
  console.log(`[eval] 报告：${OUT_DIR}`);
  process.exit(0);
}

main().catch((e) => {
  console.error("[eval] 失败：", e);
  process.exit(1);
});
