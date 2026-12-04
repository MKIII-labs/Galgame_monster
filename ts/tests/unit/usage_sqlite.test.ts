/**
 * 用量流水 SQLite 迁移：
 * 旧 JSONL / 归档首次读取时导入一次，重复调用不重复；recordUsage 写库后立即可查；
 * roundsForTurn 走索引找回逐轮明细；aggregateUsage 合并归档与流水。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

const dataDir = mkdtempSync(join(tmpdir(), "gm-usage-sqlite-"));
process.env.GM_DATA_DIR = dataDir;
mkdirSync(dataDir, { recursive: true });

const dbMod = await import("../../apps/server/src/domain/db.ts");
const prevDb = dbMod.databaseFile();
dbMod.configureDatabase(join(dataDir, "assistant.db"));
const usage = await import("../../apps/server/src/domain/usage.ts");

const LIVE = join(dataDir, "token_usage.jsonl");
const ARCHIVE = join(dataDir, "token_usage.archive.jsonl");
const NOW = Math.trunc(Date.now() / 1000);

function ymd(ts: number): string {
  const d = new Date(ts * 1000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function line(ts: number, model: string, total: number, cached = 0): string {
  return JSON.stringify({
    ts, source: "chat", api: "chat", endpoint: "api.test", model,
    prompt: total, completion: 0, total, cached,
  });
}

// 首次读取前写好旧 JSONL，验证迁移路径。
writeFileSync(LIVE, [
  line(NOW - 100, "m1", 10, 2),
  line(NOW - 50, "m2", 20),
  line(NOW - 10, "m1", 30),
].join("\n") + "\n", "utf8");
writeFileSync(ARCHIVE, JSON.stringify({
  bucket: ymd(NOW), source: "chat", api: "chat", endpoint: "api.test",
  model: "m1", prompt: 5, completion: 0, total: 5, cached: 0, calls: 2,
}) + "\n", "utf8");

afterAll(() => {
  try {
    dbMod.closeCurrent();
    dbMod.configureDatabase(prevDb);
  } catch {
    /* ignore */
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 上 SQLite 句柄偶尔未释放，残留临时目录不影响结果 */
  }
});

test("首次读取把旧 JSONL 流水与归档导入 SQLite", () => {
  const rows = usage.loadUsage();
  expect(rows.length).toBe(3);
  expect(rows.map((r) => r["model"])).toEqual(["m1", "m2", "m1"]);

  const archived = usage.loadArchivedUsage();
  expect(archived.length).toBe(1);
  expect(archived[0]?.["calls"]).toBe(2);
});

test("重复迁移不产生重复行", () => {
  usage.importLegacyUsage();
  expect(usage.loadUsage().length).toBe(3);
  expect(usage.loadArchivedUsage().length).toBe(1);
});

test("recordUsage 写入后立即可查", () => {
  usage.recordUsage({
    ts: NOW + 5, source: "chat", api: "chat", endpoint: "api.test",
    model: "probe", prompt: 2, completion: 0, total: 2, cached: 0,
  });
  const rows = usage.loadUsage();
  expect(rows.length).toBe(4);
  expect(rows.some((r) => r["model"] === "probe")).toBe(true);
});

test("roundsForTurn 从索引找回逐轮明细", () => {
  const done = NOW + 60;
  const detail = [{ prompt: 7, attempts: 2 }];
  usage.recordUsage({
    ts: done, source: "chat", session_id: "s_rounds", model: "m1",
    prompt: 7, completion: 0, total: 7, cached: 0,
    timing: { rounds: 2, rounds_detail: detail },
  });
  expect(usage.roundsForTurn(done, 2, { sessionId: "s_rounds" })).toEqual(detail);
  expect(usage.roundsForTurn(done, 3, { sessionId: "s_rounds" })).toEqual([]);
});

test("aggregateUsage 合并归档与流水", () => {
  const agg = usage.aggregateUsage("day", 30);
  const summary = agg["summary"] as Dict;
  expect(summary["calls"]).toBe(7);
  expect(summary["total"]).toBe(74);
  const m1 = (agg["by_model"] as Dict[]).find((r) => r["model"] === "m1");
  expect(m1?.["calls"]).toBe(5);
});
