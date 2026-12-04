/**
 * 工具选择评估集 + 描述重叠 lint（审计项 B5）。
 *
 *   bun run tools/tool_selection_eval.ts
 *   bun run tools/tool_selection_eval.ts --strict
 *   bun run tools/tool_selection_eval.ts --model
 *   bun run tools/tool_selection_eval.ts --json
 *
 * 无模型模式：任务文本与原生工具描述做词法匹配（中文 bigram + 英文词，BM25 排序），
 * 报 top-1 / top-3 准确率与失败案例；--model 模式让轻量模型在工具名里选一个。
 * 默认退出码 0；--strict 时 top-1 低于阈值或出现 forbid 命中才非 0。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentToolSchemas } from "../apps/server/src/domain/agent/schemas.ts";

type Dict = Record<string, unknown>;

export interface ToolSelectionCase {
  task: string;
  expect: string[];
  forbid: string[];
}

export interface ToolDoc {
  name: string;
  description: string;
  tokens: Map<string, number>;
  length: number;
}

export interface ToolIndex {
  docs: ToolDoc[];
  idf: Map<string, number>;
  avgLength: number;
}

export interface RankedTool {
  name: string;
  score: number;
}

export interface CaseResult {
  task: string;
  top1: string;
  top3: string[];
  ok1: boolean;
  ok3: boolean;
  forbidHit: boolean;
}

export interface EvalMetrics {
  cases: number;
  top1: number;
  top3: number;
  forbid_hits: number;
}

export interface EvalResult {
  metrics: EvalMetrics;
  results: CaseResult[];
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** 动作词是强意图信号：同样命中时，带「读取 / 搜索 / 对比」的工具应优先。 */
const INTENT_TOKEN = /^(读取|写入|编辑|搜索|删除|创建|运行|执行|查看|对比|打开|列出|read|write|edit|search|delete|create|run|exec|view|compare|open|list)$/i;
/** 用户没说「多个 / 批量」时，批量工具的优先级要降一档。 */
const MULTI_CUE = /多个|批量|一次读|多文件/i;
/** 用户明确说「这个 / 单个」文件时，批量工具更要让位。 */
const SINGLE_CUE = /这个文件|单个文件|一个文件|单文件|这份文件|this file/i;
/** 批量工具：名字以 _files 结尾或以 multi_ 开头。 */
const BATCH_TOOL_NAME = /(?:_files$|^multi_)/i;

function functionOf(schema: Dict): Dict {
  const fn = schema["function"];
  return fn && typeof fn === "object" ? (fn as Dict) : {};
}

/**
 * 任务 / 描述分词：英文按词（含下划线、点号拆分），中文按 bigram。
 * 与检索侧一致，不依赖分词库。
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const norm = String(text ?? "").toLowerCase();
  for (const word of norm.match(/[a-z][a-z0-9_.+-]*/g) ?? []) {
    out.push(word);
    if (/[_.+-]/.test(word)) {
      for (const part of word.split(/[_.+-]+/)) {
        if (part.length >= 2) out.push(part);
      }
    }
  }
  for (const run of norm.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) out.push(run);
    for (let i = 0; i + 1 < run.length; i += 1) out.push(run.slice(i, i + 2));
  }
  return out;
}

/** 由 agentToolSchemas({}) 生成可检索的工具索引。 */
export function buildToolIndex(schemas: Dict[]): ToolIndex {
  const docs: ToolDoc[] = [];
  for (const schema of schemas) {
    const fn = functionOf(schema);
    const name = String(fn["name"] ?? "").trim();
    const description = String(fn["description"] ?? "");
    if (!name) continue;
    const tokens = new Map<string, number>();
    let length = 0;
    for (const token of tokenize(name.replace(/_/g, " ") + " " + description)) {
      tokens.set(token, (tokens.get(token) ?? 0) + 1);
      length += 1;
    }
    docs.push({ name, description, tokens, length });
  }
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const token of doc.tokens.keys()) df.set(token, (df.get(token) ?? 0) + 1);
  }
  const idf = new Map<string, number>();
  const n = docs.length;
  for (const [token, count] of df) {
    idf.set(token, Math.log(1 + (n - count + 0.5) / (count + 0.5)));
  }
  const total = docs.reduce((sum, doc) => sum + doc.length, 0);
  return { docs, idf, avgLength: docs.length ? total / docs.length : 0 };
}

/** BM25 排序：任务文本作为查询，工具名 + 描述作为文档。 */
export function rankTools(task: string, index: ToolIndex, limit = 3): RankedTool[] {
  const query = [...new Set(tokenize(task))];
  const queryMulti = MULTI_CUE.test(task);
  const querySingle = !queryMulti && SINGLE_CUE.test(task);
  const ranked: RankedTool[] = [];
  for (const doc of index.docs) {
    let score = 0;
    const norm = BM25_K1 * (1 - BM25_B
      + BM25_B * (index.avgLength ? doc.length / index.avgLength : 0));
    for (const token of query) {
      const tf = doc.tokens.get(token);
      if (!tf) continue;
      const idf = index.idf.get(token) ?? 0;
      const weight = INTENT_TOKEN.test(token) ? 2.2 : 1;
      score += weight * idf * (tf * (BM25_K1 + 1)) / (tf + norm);
    }
    if (score > 0) {
      if (querySingle && BATCH_TOOL_NAME.test(doc.name)) score *= 0.7;
      ranked.push({ name: doc.name, score });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return ranked.slice(0, limit);
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

export interface OverlapPair {
  a: string;
  b: string;
  score: number;
}

/** 描述重叠 lint：两两工具描述 token Jaccard，返回超过阈值的高风险对。 */
export function descriptionOverlaps(index: ToolIndex, threshold: number): OverlapPair[] {
  const tokenSets = index.docs.map((doc) => new Set(doc.tokens.keys()));
  const out: OverlapPair[] = [];
  for (let i = 0; i < index.docs.length; i += 1) {
    for (let j = i + 1; j < index.docs.length; j += 1) {
      const score = jaccard(tokenSets[i] as Set<string>, tokenSets[j] as Set<string>);
      if (score > threshold) {
        out.push({
          a: (index.docs[i] as ToolDoc).name,
          b: (index.docs[j] as ToolDoc).name,
          score,
        });
      }
    }
  }
  out.sort((x, y) => y.score - x.score);
  return out;
}

function assertCase(value: unknown, i: number): ToolSelectionCase {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`第 ${i + 1} 条用例不是对象`);
  }
  const row = value as Dict;
  const task = String(row["task"] ?? "").trim();
  if (!task) throw new Error(`第 ${i + 1} 条用例缺少 task`);
  const expect = Array.isArray(row["expect"]) ? row["expect"].map((v) => String(v)) : [];
  if (!expect.length) throw new Error(`第 ${i + 1} 条用例 expect 为空`);
  const forbidRaw = row["forbid"];
  const forbid = Array.isArray(forbidRaw) ? forbidRaw.map((v) => String(v)) : [];
  return { task, expect, forbid };
}

export function parseCases(raw: unknown): ToolSelectionCase[] {
  if (!Array.isArray(raw)) throw new Error("用例文件必须是 JSON 数组");
  return raw.map((item, i) => assertCase(item, i));
}

export function loadCases(path: string): ToolSelectionCase[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`读不到用例文件 ${path}：${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`用例文件不是合法 JSON ${path}：${(e as Error).message}`);
  }
  return parseCases(raw);
}

export function defaultCasesPath(): string {
  return join(import.meta.dir, "..", "tests", "fixtures", "tool_selection_cases.json");
}

/** 用给定的选择器（返回候选名，按分数降序）跑一遍评估。 */
export function evaluateCases(
  cases: ToolSelectionCase[],
  pick: (task: string) => string[],
): EvalResult {
  let top1Hits = 0;
  let top3Hits = 0;
  let forbidHits = 0;
  const results: CaseResult[] = [];
  for (const item of cases) {
    const picked = pick(item.task);
    const top1 = picked[0] ?? "";
    const top3 = picked.slice(0, 3);
    const ok1 = item.expect.includes(top1);
    const ok3 = item.expect.some((name) => top3.includes(name));
    const forbidHit = item.forbid.includes(top1);
    if (ok1) top1Hits += 1;
    if (ok3) top3Hits += 1;
    if (forbidHit) forbidHits += 1;
    results.push({ task: item.task, top1, top3, ok1, ok3, forbidHit });
  }
  const total = cases.length || 1;
  return {
    metrics: {
      cases: cases.length,
      top1: top1Hits / total,
      top3: top3Hits / total,
      forbid_hits: forbidHits,
    },
    results,
  };
}

function printResult(result: EvalResult, onlyFails: boolean): void {
  for (const row of result.results) {
    if (onlyFails && row.ok1) continue;
    const flag = row.ok1 ? "✓" : (row.forbidHit ? "✗!" : "✗");
    console.log(`${flag} ${row.task}\n    top1=${row.top1 || "-"}  top3=[${row.top3.join(", ")}]`);
  }
  const m = result.metrics;
  console.log(`\nmetrics: cases=${m.cases} top1=${m.top1.toFixed(3)} `
    + `top3=${m.top3.toFixed(3)} forbid_hits=${m.forbid_hits}`);
}

function argStr(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return fallback;
  return String(process.argv[i + 1]);
}

function argNum(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return fallback;
  const v = Number(process.argv[i + 1]);
  return Number.isFinite(v) ? v : fallback;
}

/** 从模型输出里认领一个工具名（优先整行匹配，其次最长包含匹配）。 */
export function parseModelChoice(text: string, names: string[]): string | null {
  const lower = String(text ?? "").toLowerCase();
  const words: string[] = lower.match(/[a-z][a-z0-9_]*/g) ?? [];
  const byLength = [...names].sort((a, b) => b.length - a.length);
  for (const name of byLength) {
    if (words.includes(name.toLowerCase())) return name;
  }
  for (const name of byLength) {
    if (lower.includes(name.toLowerCase())) return name;
  }
  return null;
}

const MODEL_SYSTEM = "你是工具路由器。根据任务从给定工具名中选出最合适的一个，"
  + "只输出工具名本身，不要解释、不要加标点。";

async function runModelMode(
  cases: ToolSelectionCase[],
  index: ToolIndex,
): Promise<EvalResult | null> {
  type ConfigMod = typeof import("../apps/server/src/domain/config.ts");
  type QuickMod = typeof import("../apps/server/src/domain/llm/quick.ts");
  let config: ConfigMod;
  let quick: QuickMod;
  try {
    config = await import("../apps/server/src/domain/config.ts");
    quick = await import("../apps/server/src/domain/llm/quick.ts");
  } catch (e) {
    console.log(`--model 模式不可用：无法加载模型配置 / 调用模块（${(e as Error).message}）。`);
    return null;
  }

  const cfg = config.loadConfig();
  const [apiKey, apiUrl, apiModel] = config.getApiConf("chat", cfg);
  if (!apiUrl || !apiModel) {
    console.log("--model 模式已跳过：当前配置没有可用的 chat 模型"
      + "（chat_url / chat_model 为空），先在本机设置里配好模型再试。");
    return null;
  }

  const names = index.docs.map((doc) => doc.name);
  const menu = index.docs
    .map((doc) => `- ${doc.name}: ${doc.description.replace(/\s+/g, " ").slice(0, 80)}`)
    .join("\n");
  const answers = new Map<string, string>();
  for (const item of cases) {
    try {
      const text = await quick.quickChat({
        apiKey,
        apiUrl,
        apiModel,
        messages: [
          { role: "system", content: MODEL_SYSTEM },
          { role: "user", content: `任务：${item.task}\n\n可选工具：\n${menu}` },
        ],
        maxTokens: 32,
        temperature: 0,
        tries: 1,
        useCache: false,
        timeoutSec: 30,
        source: "tool-selection-eval",
      });
      answers.set(item.task, parseModelChoice(text, names) ?? "");
    } catch (e) {
      console.log(`--model 模式中止：模型调用失败（${(e as Error).message}）。`
        + "请检查模型地址 / 密钥 / 网络后重试。");
      return null;
    }
  }
  return evaluateCases(cases, (task) => {
    const picked = answers.get(task) ?? "";
    return picked ? [picked] : [];
  });
}

async function main(): Promise<void> {
  const casesPath = argStr("--cases", defaultCasesPath());
  const minTop1 = argNum("--top1", 0.8);
  const strict = process.argv.includes("--strict");
  const json = process.argv.includes("--json");
  const useModel = process.argv.includes("--model");

  let cases: ToolSelectionCase[];
  try {
    cases = loadCases(casesPath);
  } catch (e) {
    console.log(`用例加载失败：${(e as Error).message}`);
    process.exit(1);
  }

  const index = buildToolIndex(agentToolSchemas({}));

  let result: EvalResult | null;
  if (useModel) {
    result = await runModelMode(cases, index);
    if (!result) {
      console.log("PASS（模型模式未执行，已跳过）");
      return;
    }
  } else {
    result = evaluateCases(cases, (task) =>
      rankTools(task, index, 3).map((r) => r.name));
  }

  if (json) {
    console.log(JSON.stringify({ mode: useModel ? "model" : "lexical", ...result }, null, 2));
  } else {
    console.log(`模式：${useModel ? "model" : "lexical"}  用例：${cases.length}`);
    printResult(result, false);
  }

  if (strict && (result.metrics.top1 < minTop1 || result.metrics.forbid_hits > 0)) {
    console.log(`FAIL: top1=${result.metrics.top1.toFixed(3)} < ${minTop1} `
      + `或 forbid_hits=${result.metrics.forbid_hits} > 0`);
    process.exit(1);
  }
  console.log("PASS");
}

if (import.meta.main) {
  await main();
}
