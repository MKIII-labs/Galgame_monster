/**
 * 离线检索评测（P2）：金标 query + 候选结果 + 示例回答，算排序 / 引用指标。
 * 对齐 app/search_eval.py；不联网、不调模型。
 *
 * - 排序指标：top1 是否命中期望域名、top3 域名多样性
 * - 引用指标：编号是否都存在、数字 / 标识符是否能在被引来源的逐字证据里找到
 *
 * 金标文件在 tests/search_eval/golden.jsonl；CLI 入口是 scripts/search_eval.ts。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "@gm/shared";
import { Ledger } from "./research.ts";
import { rankHits } from "./searchRank.ts";

type Dict = Record<string, unknown>;

export interface EvalCase {
  id?: string;
  query?: string;
  intent?: string;
  freshness?: string;
  results?: Dict[];
  expect_domains?: string[];
  answer?: string;
  expect_bad?: number[];
  expect_unsupported?: boolean;
}

export interface EvalRow {
  id: string;
  top_host: string;
  domain_ok: boolean;
  diversity: number;
  bad: number[];
  unsupported: number;
  bad_ok: boolean;
  unsupported_ok: boolean;
}

export interface EvalMetrics {
  cases: number;
  domain_hit: number;
  citation_ok: number;
  unsupported_ok: number;
  avg_diversity: number;
}

export interface EvalResult {
  cases: EvalRow[];
  metrics: EvalMetrics;
}

function hostOf(url: unknown): string {
  try {
    return (new URL(String(url ?? "")).hostname || "").toLowerCase();
  } catch {
    return "";
  }
}

/** 读 JSONL 金标；空行与 # 注释跳过。 */
export function loadCases(path: string): EvalCase[] {
  const out: EvalCase[] = [];
  const text = readFileSync(path, "utf8");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    try {
      out.push(JSON.parse(line) as EvalCase);
    } catch {
      /* 单行坏数据跳过，不影响其它用例 */
    }
  }
  return out;
}

function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}

/** 返回 { cases, metrics }；dataDir 为空时用临时目录（跑完清理）。 */
export function evaluate(cases: EvalCase[], dataDir?: string | null): EvalResult {
  const tmp = dataDir || mkdtempSync(join(tmpdir(), "gm_search_eval_"));
  const rows: EvalRow[] = [];
  try {
    cases.forEach((c) => {
      const query = String(c.query ?? "");
      const intent = String(c.intent ?? "general");
      const freshness = String(c.freshness ?? "");
      const ranked = rankHits(
        Array.isArray(c.results) ? c.results : [], [query], intent, freshness, null, false,
      );
      const topHost = ranked.length ? hostOf(ranked[0]["url"]) : "";
      const expectDomains = (c.expect_domains ?? []).map((x) => String(x).toLowerCase());
      const domainOk = Boolean(topHost) && expectDomains.some((d) => topHost.includes(d));
      const hosts = ranked.slice(0, 3).map((it) => hostOf(it["url"])).filter(Boolean);
      const diversity = hosts.length
        ? new Set(hosts).size / Math.min(3, hosts.length) : 0;

      const ledger = new Ledger(`eval_${String(c.id ?? rows.length)}`, tmp);
      for (const it of ranked.slice(0, 6)) {
        const row: Dict = { ...it };
        if (!row["evidence"] && row["content"]) {
          row["evidence"] = [{
            quote: String(row["content"]).slice(0, 600), line_start: 1, line_end: 1,
          }];
        }
        ledger.addSources([row], query);
      }
      const audit = ledger.auditCitations(String(c.answer ?? ""));
      const expectBad = (c.expect_bad ?? []).map((x) => Math.trunc(Number(x)))
        .filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
      const bad = [...(audit.bad ?? [])].sort((a, b) => a - b);
      const badOk = bad.length === expectBad.length && bad.every((n, k) => n === expectBad[k]);
      const unsupportedOk = Boolean(audit.unsupported?.length) === Boolean(c.expect_unsupported);
      rows.push({
        id: String(c.id ?? ""),
        top_host: topHost,
        domain_ok: domainOk,
        diversity: Math.round(diversity * 1000) / 1000,
        bad: audit.bad ?? [],
        unsupported: audit.unsupported?.length ?? 0,
        bad_ok: badOk,
        unsupported_ok: unsupportedOk,
      });
    });
  } finally {
    if (!dataDir) {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* 临时目录清不掉不影响评测结果 */
      }
    }
  }
  const n = Math.max(1, rows.length);
  const metrics: EvalMetrics = {
    cases: rows.length,
    domain_hit: round4(rows.filter((r) => r.domain_ok).length / n),
    citation_ok: round4(rows.filter((r) => r.bad_ok).length / n),
    unsupported_ok: round4(rows.filter((r) => r.unsupported_ok).length / n),
    avg_diversity: round4(rows.reduce((s, r) => s + r.diversity, 0) / n),
  };
  return { cases: rows, metrics };
}

export function defaultGoldenPath(): string {
  const local = join(ROOT, "tests", "search_eval", "golden.jsonl");
  if (existsSync(local)) return local;
  // 测试 / 打包时 GM_ROOT 可能被改到临时目录：回落到代码所在仓库根
  return resolve(import.meta.dir, "../../../../../tests/search_eval/golden.jsonl");
}
