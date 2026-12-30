/**
 * 用量统计查询：范围 / 过滤 / 分页排序 / 异常标注 / 导出 / 预测预警 / 历史补全。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

type Dict = Record<string, unknown>;
const dataDir = mkdtempSync(join(tmpdir(), "gm-usage-query-"));
process.env.GM_DATA_DIR = dataDir;
mkdirSync(dataDir, { recursive: true });

const dbMod = await import("../../apps/server/src/domain/db.ts");
const prevDb = dbMod.databaseFile();
const mainDb = join(dataDir, "assistant.db");
dbMod.configureDatabase(mainDb);
const usage = await import("../../apps/server/src/domain/usage.ts");

const NOW = new Date(2026, 11, 30, 12, 30, 0).getTime();
const DAY = 86400 * 1000;
const today0 = new Date(2026, 11, 30).getTime();
const pad = (n: number): string => String(n).padStart(2, "0");
const ymd = (ms: number): string => `${new Date(ms).getFullYear()}-${pad(new Date(ms).getMonth() + 1)}-${pad(new Date(ms).getDate())}`;
const ts = (dayOffset: number, hour: number): number => (today0 - dayOffset * DAY) / 1000 + hour * 3600;

const base = (extra: Dict = {}): Dict => ({
  source: "chat", api: "chat", endpoint: "api.test", model: "m1",
  prompt: 100, completion: 20, total: 120, cached: 50, ...extra,
});
// 今天：m1(s1) + m2(s2) + 两个异常
usage.recordUsage(base({ ts: ts(0, 10), session_id: "s1", model: "m1", prompt: 100, completion: 20, total: 120, cached: 50 }));
usage.recordUsage(base({ ts: ts(0, 11), session_id: "s2", model: "m2", prompt: 200, completion: 30, total: 230, cached: 0 }));
usage.recordUsage(base({ ts: ts(0, 12), session_id: "s2", model: "m2", prompt: 300000, completion: 50000, total: 350000, cached: 0 }));
usage.recordUsage(base({ ts: ts(0, 12), session_id: "s1", model: "m1", prompt: 10, completion: 5, total: 48, cached: 0 }));
usage.recordUsage(base({ ts: ts(0, 12), session_id: "s2", model: "m2", prompt: 100, completion: 5, total: 105, cached: 999 }));
usage.recordUsage(base({ ts: ts(0, 12), source: "compose", session_id: "", model: "m1", endpoint: "", prompt: 60, completion: 10, total: 70, cached: 0 }));
// 昨天：m1(s1)
usage.recordUsage(base({ ts: ts(1, 9), session_id: "s1", model: "m1", prompt: 80, completion: 10, total: 90, cached: 0 }));
// 2 天前（本周一）：m1(s1) light
usage.recordUsage(base({ ts: ts(2, 9), session_id: "s1", model: "m1", api: "light", endpoint: "e2", prompt: 300, completion: 40, total: 340, cached: 100 }));
// 8 天前：上一周期（上周）
usage.recordUsage(base({ ts: ts(8, 9), session_id: "s1", model: "m1", prompt: 500, completion: 0, total: 500, cached: 0 }));
// 40 天前：范围外
usage.recordUsage(base({ ts: ts(40, 9), session_id: "s1", model: "m1", prompt: 500, completion: 0, total: 500, cached: 0 }));

afterAll(() => {
  try {
    dbMod.closeCurrent();
    dbMod.configureDatabase(prevDb);
  } catch { /* ignore */ }
  try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
});

test("今日范围按小时补全 24 桶并正确汇总", () => {
  const out = usage.queryUsage({ range: "day", now_ms: NOW });
  const summary = out["summary"] as Dict;
  expect(out["granularity"]).toBe("hour");
  expect((out["labels"] as string[]).length).toBe(24);
  // 今天 6 条：120+230+350000+48+105+70
  expect(summary["calls"]).toBe(6);
  expect(summary["total"]).toBe(120 + 230 + 350000 + 48 + 105 + 70);
  expect(summary["prompt"]).toBe(100 + 200 + 300000 + 10 + 100 + 60);
  const daily = out["daily"] as Dict[];
  expect(daily.length).toBe(24);
  expect(daily[10]["total"]).toBe(120);
  expect(daily[11]["total"]).toBe(230);
  expect(daily[12]["total"]).toBe(350000 + 48 + 105 + 70);
  expect(daily[0]["calls"]).toBe(0);
});

test("本周 / 自定义区间跨周期补全与过滤", () => {
  const week = usage.queryUsage({ range: "week", now_ms: NOW });
  expect(week["granularity"]).toBe("day");
  const labels = week["labels"] as string[];
  expect(labels.length).toBe(7);
  const monday = new Date(NOW);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  expect(labels[0]).toBe(ymd(monday.getTime()));
  expect(labels).toContain("2026-12-30");

  const custom = usage.queryUsage({ range: "custom", from: "2026-12-28", to: "2026-12-30", now_ms: NOW });
  expect(custom["range"]).toMatchObject({ key: "custom", from: "2026-12-28", to: "2026-12-30", granularity: "day" });
  expect((custom["labels"] as string[]).length).toBe(3);
  const filtered = usage.queryUsage({ range: "week", now_ms: NOW, model: "m1", session_id: "s1" });
  const fs = filtered["summary"] as Dict;
  expect(fs["calls"]).toBe(4);        // 今天 120 + 48 + 昨天 90 + 3 天前 340
  expect(fs["total"]).toBe(120 + 48 + 90 + 340);
  const emptySession = usage.queryUsage({ range: "day", now_ms: NOW, session_id: "__empty__" });
  expect((emptySession["summary"] as Dict)["calls"]).toBe(1);
  expect((emptySession["summary"] as Dict)["total"]).toBe(70);
});

test("分页 / 排序 / 过滤与异常标注", () => {
  const page1 = usage.usageCallsPage({ range: "week", now_ms: NOW, sort: "total", order: "desc", page: 1, page_size: 2 });
  expect(page1["total"]).toBe(8);
  expect(page1["pages"]).toBe(4);
  const rows = page1["calls"] as Dict[];
  expect(rows.length).toBe(2);
  expect(rows[0]["total"]).toBe(350000);
  const flags = rows[0]["flags"] as Array<{ code: string }>;
  expect(flags.some((f) => f.code === "outlier")).toBe(true);

  const asc = usage.usageCallsPage({ range: "week", now_ms: NOW, sort: "total", order: "asc", page: 1, page_size: 20 });
  const totals = (asc["calls"] as Dict[]).map((r) => Number(r["total"]));
  expect(totals[0]).toBeLessThanOrEqual(totals[totals.length - 1]);
  const allFlags = (asc["calls"] as Dict[]).flatMap((r) => (r["flags"] as Array<{ code: string }>).map((f) => f.code));
  expect(allFlags).toContain("inconsistent");
  expect(allFlags).toContain("cached_over");
  expect(allFlags).toContain("missing_meta");

  const sess = usage.usageCallsPage({ range: "week", now_ms: NOW, session_id: "s2", page: 1, page_size: 20 });
  expect(sess["total"]).toBe(3);
  expect((sess["calls"] as Dict[]).every((r) => r["session_id"] === "s2")).toBe(true);
});

test("预测 / 峰值预警 / 对比与 CSV 导出", () => {
  const out = usage.queryUsage({ range: "week", now_ms: NOW, daily_budget: 1000 });
  const derived = out["derived"] as Dict;
  const alert = derived["peak_alert"] as Dict;
  expect(alert["level"]).toBe("danger");
  expect(Number(alert["today_total"])).toBe(350573);
  const forecast = derived["forecast"] as Dict;
  expect(forecast["month"]).toBe("2026-12");
  expect(forecast["mtd_total"]).toBeGreaterThan(0);
  expect(forecast["projected"]).toBeGreaterThanOrEqual(forecast["mtd_total"] as number);
  const compare = out["compare"] as Dict;
  expect((compare["current"] as number[]).length).toBe(7);
  expect((compare["previous"] as number[]).length).toBe(7);
  expect(compare["total"]).toBe(500);        // 40 天前那条约上一周期
  const csv = usage.usageExportCsv({ range: "week", now_ms: NOW, model: "m2" });
  expect(csv.startsWith("\uFEFF")).toBe(true);
  const lines = csv.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  expect(lines[0]).toContain("时间,来源/任务,会话,模型,接入通道,端点");
  expect(lines.length - 1).toBe(3);          // m2 的 3 条
  expect(lines.slice(1).every((l) => l.includes("m2"))).toBe(true);
});

test("旧库表结构迁移：补列并回填历史记录", () => {
  const oldPath = join(dataDir, "legacy.db");
  const oldDb = new Database(oldPath);
  oldDb.exec("CREATE TABLE usage_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, source TEXT NOT NULL DEFAULT 'chat', session_id TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', data TEXT NOT NULL)");
  const t = ts(0, 10);
  oldDb.query("INSERT INTO usage_events(ts,source,session_id,model,data) VALUES(?,?,?,?,?)").run(
    t, "chat", "s_old", "m_old", JSON.stringify({ ts: t, source: "chat", model: "m_old", prompt: 11, completion: 4, cached: 2 }),
  );
  oldDb.close();
  dbMod.configureDatabase(oldPath);
  usage.importLegacyUsage();
  const out = usage.queryUsage({ range: "day", now_ms: NOW });
  const summary = out["summary"] as Dict;
  expect(summary["calls"]).toBe(1);
  expect(summary["total"]).toBe(15);         // 缺 total 时用 输入 + 输出 补齐
  expect((out["data_quality"] as Dict)["legacy_missing_api"]).toBeGreaterThanOrEqual(1);
  const page = usage.usageCallsPage({ range: "day", now_ms: NOW });
  const call = (page["calls"] as Dict[])[0];
  expect(call["api"]).toBe("chat");
  expect(call["total"]).toBe(15);
  expect((call["flags"] as Array<{ code: string }>).some((f) => f.code === "missing_meta")).toBe(true);
  dbMod.configureDatabase(mainDb);
});
