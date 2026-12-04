/**
 * 记忆检索倒排索引与暴力全量过滤的一致性：
 * 同一批数据、多组查询下，两者返回的 id 顺序必须完全一致。
 * 用临时 GM_DATA_DIR + 动态 import，避免碰真实 data/ 与其它测试的库。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

const dataDir = mkdtempSync(join(tmpdir(), "gm-memory-index-"));
process.env.GM_DATA_DIR = dataDir;

const dbModule = await import("../../apps/server/src/domain/db.ts");
const prevDbFile = dbModule.databaseFile();
dbModule.configureDatabase(join(dataDir, "assistant.db"));

const memory = await import("../../apps/server/src/domain/memory.ts");
const { tokens } = await import("../../apps/server/src/domain/textmatch.ts");

afterAll(() => {
  try {
    dbModule.closeCurrent();
    dbModule.configureDatabase(prevDbFile);
  } catch {
    /* 恢复失败不影响本文件已经跑完的断言 */
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 上 SQLite 句柄偶尔未释放，残留临时目录不影响结果 */
  }
});

const WINDOW = 3000;

interface Fixture {
  id: string;
  scope: string;
  source: string;
  text: string;
  tags: string;
  importance: number;
  useCount: number;
}

const FIXTURES: Fixture[] = [
  { id: "mi_01", scope: "global", source: "manual", text: "Alpha beta release notes about the project rules", tags: "release docs", importance: 0.8, useCount: 2 },
  { id: "mi_02", scope: "global", source: "manual", text: "start the engine before driving", tags: "", importance: 0.3, useCount: 0 },
  { id: "mi_03", scope: "global", source: "manual", text: "partial migration finished", tags: "migration", importance: 0.5, useCount: 1 },
  { id: "mi_04", scope: "session:s1", source: "task", text: "用户偏好：喜欢深色主题", tags: "偏好", importance: 0.9, useCount: 3 },
  { id: "mi_05", scope: "kb:kb1", source: "manual", text: "项目规则：提交前跑全量测试", tags: "规则 项目", importance: 0.7, useCount: 0 },
  { id: "mi_06", scope: "session:s2", source: "task", text: "每周整理笔记并归档", tags: "笔记", importance: 0.6, useCount: 2 },
  { id: "mi_07", scope: "global", source: "manual", text: "猫在家里睡觉", tags: "宠物", importance: 0.4, useCount: 0 },
  { id: "mi_08", scope: "global", source: "manual", text: "nothing matches here", tags: "misc", importance: 0.2, useCount: 0 },
  { id: "mi_09", scope: "session:s1", source: "task", text: "release checklist for beta", tags: "release", importance: 0.5, useCount: 1 },
  { id: "mi_10", scope: "global", source: "manual", text: "engine start procedure", tags: "engine", importance: 0.3, useCount: 0 },
  { id: "mi_11", scope: "global", source: "manual", text: "用户 偏好 记录：偏好深色主题与简洁界面", tags: "偏好 用户", importance: 0.65, useCount: 1 },
  { id: "mi_12", scope: "kb:kb1", source: "manual", text: "笔记迁移说明：把旧笔记归档到知识库", tags: "笔记", importance: 0.55, useCount: 0 },
];

function seed(): void {
  const db = dbModule.getDb();
  const base = 1_700_000_000;
  const stmt = db.query(
    "INSERT INTO memory_items (id,scope,source,source_id,type,title,text,tags,"
    + "importance,created_at,updated_at,last_used_at,use_count) "
    + "VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?)",
  );
  FIXTURES.forEach((f, i) => {
    const ts = base - i; // 每条 updated_at 不同，避免并列顺序不确定
    stmt.run(
      f.id, f.scope, f.source, f.id, "fact", "", f.text, f.tags,
      f.importance, ts, ts, f.useCount,
    );
  });
}

// ---------------- 暴力全量过滤（与 memory.search 的过滤 / 评分语义一致） ----------------

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i >= 0) {
    n += 1;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

function scoreRow(row: Dict, toks: string[], now: number, scope: string): number {
  const text = String(row["text"] ?? "").toLowerCase();
  const tags = String(row["tags"] ?? "").toLowerCase();
  let score = Number(row["importance"] ?? 0) * 2.0;
  for (const t of toks) {
    score += countOccurrences(text, t) * 1.6;
    if (tags.includes(t)) score += 1.0;
  }
  if (scope && row["scope"] === scope) score += 1.5;
  const ageDays = Math.max(0, (now - Number(row["updated_at"] ?? now)) / 86400);
  score += Math.max(0, 1.0 - ageDays / 90.0);
  score += Math.min(Number(row["use_count"] ?? 0), 5) * 0.1;
  return score;
}

interface QueryOptions {
  scope?: string;
  sources?: string[];
  limit?: number;
}

function bruteForce(query: string, opts: QueryOptions = {}): string[] {
  const db = dbModule.getDb();
  let items = (db.query(
    `SELECT * FROM memory_items ORDER BY updated_at DESC LIMIT ${WINDOW}`,
  ).all() as Dict[]).map((r) => ({ ...r }));
  if (opts.sources && opts.sources.length) {
    items = items.filter((x) => opts.sources!.includes(String(x["source"] ?? "")));
  }
  const toks = tokens(query);
  const now = Date.now() / 1000;
  if (toks.length) {
    const ql = query.toLowerCase();
    items = items.filter((x) => {
      const text = String(x["text"] ?? "").toLowerCase();
      const tags = String(x["tags"] ?? "").toLowerCase();
      return toks.some((t) => text.includes(t) || tags.includes(t))
        || text.includes(ql) || tags.includes(ql);
    });
  }
  const scope = String(opts.scope ?? "");
  items.sort((a, b) => scoreRow(b, toks, now, scope) - scoreRow(a, toks, now, scope));
  return items.slice(0, Math.max(1, opts.limit ?? 20)).map((x) => String(x["id"] ?? ""));
}

const CASES: Array<{ q: string; opts?: QueryOptions }> = [
  { q: "alpha beta" },
  { q: "art" }, // 子串命中 start / partial，验证倒排候选不改变语义
  { q: "项目 规则" },
  { q: "用户偏好" },
  { q: "笔记" },
  { q: "zzz不存在zzz" },
  { q: "猫" }, // 单字符 token：索引无法安全缩小候选集，走全量兜底
  { q: "release", opts: { sources: ["task"], limit: 5 } },
  { q: "笔记", opts: { scope: "session:s2", limit: 10 } },
  { q: "" },
];

test("倒排索引检索与暴力全量过滤返回相同的 id 顺序", () => {
  seed();
  memory.reindex();
  // 临时目录可能被其它测试/默认目录污染：只保留本用例的夹具，再重建索引
  dbModule.getDb().query(
    "DELETE FROM memory_items WHERE id LIKE 'm_%' AND id NOT LIKE 'mi_%'",
  ).run();
  memory.rebuildSearchIndex();

  for (const c of CASES) {
    const expected = bruteForce(c.q, c.opts);
    const got = memory.search(c.q, c.opts).map((x) => String(x["id"] ?? ""));
    expect(got).toEqual(expected);
  }
});
