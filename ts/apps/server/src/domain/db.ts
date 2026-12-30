/**
 * SQLite 存储（表结构 / 迁移 / 连接策略）。
 *
 * Bun 内置 bun:sqlite；这里用单连接（Bun 的同步 API 在单线程事件循环里即可）。
 * 任务、日程、记忆索引、批注等表一次建全，供后续模块逐步接入。
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DATA_DIR } from "@gm/shared";
type Dict = Record<string, unknown>;
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL DEFAULT '',
  scene       TEXT NOT NULL DEFAULT 'general',
  title       TEXT NOT NULL,
  intent      TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'pending',
  priority    INTEGER NOT NULL DEFAULT 0,
  tags        TEXT NOT NULL DEFAULT '',
  due_at      REAL NOT NULL DEFAULT 0,
  parent_id   TEXT NOT NULL DEFAULT '',
  depends_on  TEXT NOT NULL DEFAULT '',
  repeat_rule TEXT NOT NULL DEFAULT '',
  estimate_min INTEGER NOT NULL DEFAULT 0,
  sort_order  REAL NOT NULL DEFAULT 0,
  created_at  REAL NOT NULL,
  updated_at  REAL NOT NULL,
  started_at  REAL NOT NULL DEFAULT 0,
  finished_at REAL NOT NULL DEFAULT 0,
  error       TEXT NOT NULL DEFAULT '',
  meta        TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS task_steps (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  idx         INTEGER NOT NULL,
  title       TEXT NOT NULL,
  tool        TEXT NOT NULL DEFAULT '',
  args        TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'pending',
  confirmed   INTEGER NOT NULL DEFAULT 0,
  result      TEXT NOT NULL DEFAULT '',
  error       TEXT NOT NULL DEFAULT '',
  retry       INTEGER NOT NULL DEFAULT 0,
  started_at  REAL NOT NULL DEFAULT 0,
  finished_at REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_steps_task ON task_steps(task_id, idx);

CREATE TABLE IF NOT EXISTS artifacts (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL DEFAULT '',
  kind       TEXT NOT NULL DEFAULT 'file',
  name       TEXT NOT NULL,
  path       TEXT NOT NULL DEFAULT '',
  size       INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  meta       TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_artifacts_created ON artifacts(created_at DESC);

CREATE TABLE IF NOT EXISTS task_templates (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  title       TEXT NOT NULL,
  steps       TEXT NOT NULL DEFAULT '[]',
  tags        TEXT NOT NULL DEFAULT '',
  priority    INTEGER NOT NULL DEFAULT 0,
  estimate_min INTEGER NOT NULL DEFAULT 0,
  created_at  REAL NOT NULL,
  updated_at  REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS focus_sessions (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL DEFAULT '',
  title      TEXT NOT NULL DEFAULT '',
  start_at   REAL NOT NULL,
  end_at     REAL NOT NULL,
  minutes    INTEGER NOT NULL DEFAULT 0,
  kind       TEXT NOT NULL DEFAULT 'focus',
  created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_focus_start ON focus_sessions(start_at DESC);

CREATE TABLE IF NOT EXISTS events (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  notes         TEXT NOT NULL DEFAULT '',
  start_at      REAL NOT NULL,
  end_at        REAL NOT NULL,
  all_day       INTEGER NOT NULL DEFAULT 0,
  location      TEXT NOT NULL DEFAULT '',
  rrule         TEXT NOT NULL DEFAULT '',
  remind_before INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'active',
  source        TEXT NOT NULL DEFAULT 'calendar',
  source_id     TEXT NOT NULL DEFAULT '',
  session_id    TEXT NOT NULL DEFAULT '',
  created_at    REAL NOT NULL,
  updated_at    REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_start ON events(status, start_at);

CREATE TABLE IF NOT EXISTS event_exdates (
  event_id      TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  occurrence_at REAL NOT NULL,
  PRIMARY KEY (event_id, occurrence_at)
);

CREATE TABLE IF NOT EXISTS event_fired (
  event_id      TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  occurrence_at REAL NOT NULL,
  fired_at      REAL NOT NULL,
  PRIMARY KEY (event_id, occurrence_at)
);

CREATE TABLE IF NOT EXISTS workflows (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  trigger_type     TEXT NOT NULL DEFAULT 'manual',
  trigger_at       TEXT NOT NULL DEFAULT '',
  trigger_weekdays TEXT NOT NULL DEFAULT '',
  trigger_event    TEXT NOT NULL DEFAULT '',
  actions          TEXT NOT NULL DEFAULT '[]',
  enabled          INTEGER NOT NULL DEFAULT 1,
  last_run         REAL NOT NULL DEFAULT 0,
  next_run         REAL NOT NULL DEFAULT 0,
  created_at       REAL NOT NULL,
  updated_at       REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflows_due ON workflows(enabled, trigger_type, next_run);

CREATE TABLE IF NOT EXISTS workflow_runs (
  id          TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  started_at  REAL NOT NULL,
  finished_at REAL NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'running',
  detail      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_runs_wf ON workflow_runs(workflow_id, started_at DESC);

CREATE TABLE IF NOT EXISTS memory_items (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL DEFAULT 'global',
  source      TEXT NOT NULL DEFAULT 'manual',
  source_id   TEXT NOT NULL DEFAULT '',
  type        TEXT NOT NULL DEFAULT 'fact',
  title       TEXT NOT NULL DEFAULT '',
  text        TEXT NOT NULL,
  tags        TEXT NOT NULL DEFAULT '',
  importance  REAL NOT NULL DEFAULT 0.5,
  created_at  REAL NOT NULL,
  updated_at  REAL NOT NULL,
  last_used_at REAL NOT NULL DEFAULT 0,
  use_count   INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_dedupe
  ON memory_items(source, source_id, text);
CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory_items(scope, updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS observations (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'chat',
  subject     TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL DEFAULT 'attempt',
  topic       TEXT NOT NULL DEFAULT '',
  value       TEXT NOT NULL DEFAULT '{}',
  evidence    TEXT NOT NULL DEFAULT '',
  created_at  REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_obs_created ON observations(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_obs_topic ON observations(subject, topic, created_at DESC);

CREATE TABLE IF NOT EXISTS annotations (
  id          TEXT PRIMARY KEY,
  doc_key     TEXT NOT NULL DEFAULT '',
  doc_type    TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL DEFAULT 'note',
  anchor      TEXT NOT NULL DEFAULT '{}',
  quote       TEXT NOT NULL DEFAULT '',
  prefix      TEXT NOT NULL DEFAULT '',
  suffix      TEXT NOT NULL DEFAULT '',
  color       TEXT NOT NULL DEFAULT 'yellow',
  tags        TEXT NOT NULL DEFAULT '[]',
  comment     TEXT NOT NULL DEFAULT '',
  question    TEXT NOT NULL DEFAULT '',
  answer      TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'user',
  citation    TEXT NOT NULL DEFAULT '{}',
  created_at  REAL NOT NULL,
  updated_at  REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_anno_doc ON annotations(doc_key, created_at);
CREATE INDEX IF NOT EXISTS idx_anno_kind ON annotations(kind, created_at DESC);

CREATE TABLE IF NOT EXISTS documents (
  doc_key     TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  authors     TEXT NOT NULL DEFAULT '',
  year        INTEGER NOT NULL DEFAULT 0,
  venue       TEXT NOT NULL DEFAULT '',
  doi         TEXT NOT NULL DEFAULT '',
  abstract    TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '[]',
  status      TEXT NOT NULL DEFAULT 'unread',
  extra       TEXT NOT NULL DEFAULT '{}',
  created_at  REAL NOT NULL,
  updated_at  REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         REAL NOT NULL,
  source     TEXT NOT NULL DEFAULT 'chat',
  session_id TEXT NOT NULL DEFAULT '',
  model      TEXT NOT NULL DEFAULT '',
  prompt     INTEGER NOT NULL DEFAULT 0,
  completion INTEGER NOT NULL DEFAULT 0,
  total      INTEGER NOT NULL DEFAULT 0,
  cached     INTEGER NOT NULL DEFAULT 0,
  api        TEXT NOT NULL DEFAULT '',
  endpoint   TEXT NOT NULL DEFAULT '',
  data       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_events(ts);
CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_usage_model ON usage_events(model, ts);
CREATE INDEX IF NOT EXISTS idx_usage_source ON usage_events(source, ts);

CREATE TABLE IF NOT EXISTS usage_archive (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket TEXT NOT NULL DEFAULT '',
  data   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_archive_bucket ON usage_archive(bucket);

CREATE TABLE IF NOT EXISTS usage_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

/* 使用时长：按「本地日期 + 小时 + 界面分类」聚合。
   只累计前台活跃秒数，不保存任何操作内容。 */
CREATE TABLE IF NOT EXISTS activity_buckets (
  day        TEXT NOT NULL,
  hour       INTEGER NOT NULL,
  category   TEXT NOT NULL DEFAULT 'other',
  seconds    REAL NOT NULL DEFAULT 0,
  updated_at REAL NOT NULL,
  PRIMARY KEY (day, hour, category)
);
CREATE INDEX IF NOT EXISTS idx_activity_day ON activity_buckets(day);

CREATE TABLE IF NOT EXISTS trajectory_events (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  sid  TEXT NOT NULL,
  seq  TEXT NOT NULL,
  ts   INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_traj_sid ON trajectory_events(sid, id);

CREATE TABLE IF NOT EXISTS trajectory_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS tool_trace (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  sid      TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  ts       REAL NOT NULL DEFAULT 0,
  tool     TEXT NOT NULL DEFAULT '',
  ok       INTEGER NOT NULL DEFAULT 1,
  ms       INTEGER NOT NULL DEFAULT 0,
  data     TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_trace_sid ON tool_trace(sid, trace_id);

CREATE TABLE IF NOT EXISTS tool_trace_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
`;
let DB_FILE = resolve(DATA_DIR, "assistant.db");
let conn: Database | null = null;
let inited = false;
function columns(db: Database, table: string): Set<string> {
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<Dict>;
  return new Set(rows.map((r) => String(r["name"] ?? "")));
}
function ensureEventColumns(db: Database): void {
  const cols = columns(db, "events");
  const add: Array<[string, string]> = [["source", "TEXT NOT NULL DEFAULT 'calendar'"],
    ["source_id", "TEXT NOT NULL DEFAULT ''"], ["session_id", "TEXT NOT NULL DEFAULT ''"], ];
  for (const [name, ddl] of add) {
    if (!cols.has(name)) db.exec(`ALTER TABLE events ADD COLUMN ${name} ${ddl}`);
  }
}
function ensureMemoryColumns(db: Database): void {
  const cols = columns(db, "memory_items");
  if (!cols.has("title")) db.exec("ALTER TABLE memory_items ADD COLUMN title TEXT NOT NULL DEFAULT ''");
}
function ensureUsageColumns(db: Database): void {
  const cols = columns(db, "usage_events");
  const add: Array<[string, string]> = [
    ["prompt", "INTEGER NOT NULL DEFAULT 0"], ["completion", "INTEGER NOT NULL DEFAULT 0"],
    ["total", "INTEGER NOT NULL DEFAULT 0"], ["cached", "INTEGER NOT NULL DEFAULT 0"],
    ["api", "TEXT NOT NULL DEFAULT ''"], ["endpoint", "TEXT NOT NULL DEFAULT ''"],
  ];
  let added = false;
  for (const [name, ddl] of add) {
    if (!cols.has(name)) {
      db.exec(`ALTER TABLE usage_events ADD COLUMN ${name} ${ddl}`);
      added = true;
    }
  }
  if (added) {
    const countSql = "SELECT COUNT(*) AS n FROM usage_events WHERE CASE WHEN json_valid(data) THEN COALESCE(CAST(json_extract(data,'$.api') AS TEXT),'') ELSE '' END = ''";
    const missingApi = Number((db.query(countSql).get() as Dict | null)?.["n"] ?? 0);
    const totalRows = Number((db.query("SELECT COUNT(*) AS n FROM usage_events").get() as Dict | null)?.["n"] ?? 0);
    db.exec(`UPDATE usage_events SET
      prompt = COALESCE(CASE WHEN json_valid(data) THEN CAST(json_extract(data,'$.prompt') AS INTEGER) END, 0),
      completion = COALESCE(CASE WHEN json_valid(data) THEN CAST(json_extract(data,'$.completion') AS INTEGER) END, 0),
      cached = COALESCE(CASE WHEN json_valid(data) THEN CAST(json_extract(data,'$.cached') AS INTEGER) END, 0),
      total = COALESCE(CASE WHEN json_valid(data) THEN CAST(json_extract(data,'$.total') AS INTEGER) END, 0),
      api = COALESCE(NULLIF(CASE WHEN json_valid(data) THEN json_extract(data,'$.api') END, ''),
        CASE WHEN source='vision' THEN 'vision' ELSE 'chat' END),
      endpoint = COALESCE(CASE WHEN json_valid(data) THEN json_extract(data,'$.endpoint') END, '')`);
    db.exec("UPDATE usage_events SET total = prompt + completion WHERE COALESCE(total,0) <= 0 AND (prompt + completion) > 0");
    db.exec("UPDATE usage_events SET session_id = COALESCE(NULLIF(session_id,''), CASE WHEN json_valid(data) THEN json_extract(data,'$.session_id') END, '') WHERE COALESCE(session_id,'') = ''");
    db.exec("UPDATE usage_events SET model = COALESCE(NULLIF(model,''), NULLIF(CASE WHEN json_valid(data) THEN json_extract(data,'$.model') END,''), '未知模型') WHERE COALESCE(model,'') = ''");
    try {
      db.query("INSERT OR REPLACE INTO usage_meta(key,value) VALUES(?,?)").run("usage_backfill_v1", JSON.stringify({
        at: Date.now(), rows: totalRows, missing_api: missingApi,
      }));
    } catch {
      /* meta 表缺失时忽略，统计仍可正常使用 */
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_usage_api ON usage_events(api, ts)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_usage_endpoint ON usage_events(endpoint, ts)");
}
function ensureTaskColumns(db: Database): void {
  const cols = columns(db, "tasks");
  let added = false;
  const add: Array<[string, string]> = [["priority", "INTEGER NOT NULL DEFAULT 0"], ["tags", "TEXT NOT NULL DEFAULT ''"],
    ["due_at", "REAL NOT NULL DEFAULT 0"], ["parent_id", "TEXT NOT NULL DEFAULT ''"],
    ["depends_on", "TEXT NOT NULL DEFAULT ''"], ["repeat_rule", "TEXT NOT NULL DEFAULT ''"],
    ["estimate_min", "INTEGER NOT NULL DEFAULT 0"], ["sort_order", "REAL NOT NULL DEFAULT 0"], ];
  for (const [name, ddl] of add) {
    if (!cols.has(name)) {
      db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${ddl}`);
      added = true;
    }
  }
  if (added) {
    const rows = db.query("SELECT id, meta, updated_at, due_at, sort_order FROM tasks",).all() as Array<Dict>;
    for (const r of rows) {
      let due = Number(r["due_at"] ?? 0) || 0;
      if (!due) {
        try {
          const meta = JSON.parse(String(r["meta"] || "{}")) as Dict;
          due = Number(meta["due_at"] ?? 0) || 0;
        } catch {
          due = 0;
        }
      }
      const order = Number(r["sort_order"] ?? 0) || Number(r["updated_at"] ?? 0) || 0;
      db.query("UPDATE tasks SET due_at=?, sort_order=? WHERE id=?").run(due, order, String(r["id"] ?? ""));
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(status, due_at)");
}
export function initDb(): void {
  if (inited) return;
  const db = getDb();
  db.exec(SCHEMA);
  ensureEventColumns(db);
  ensureMemoryColumns(db);
  ensureUsageColumns(db);
  ensureTaskColumns(db);
  inited = true;
}
export function getDb(): Database {
  if (conn) return conn;
  mkdirSync(dirname(DB_FILE), { recursive: true });
  conn = new Database(DB_FILE, { create: true });
  conn.exec("PRAGMA journal_mode=WAL");
  conn.exec("PRAGMA synchronous=NORMAL");
  conn.exec("PRAGMA foreign_keys=ON");
  return conn;
}
/** 确保表结构已初始化并返回共享连接（各 domain 模块常用入口）。 */
export function db(): Database {
  initDb();
  return getDb();
}
export function closeCurrent(): void {
  try {
    conn?.close();
  } catch {
    /* ignore */
  }
  conn = null;
}
/** 当前数据库文件路径（备份 / 快照用）。 */
export function databaseFile(): string {
  return DB_FILE;
}
/** 用另一份数据库文件整体替换当前库（恢复备份用）。 */
export function replaceDatabase(srcFile: string): void {
  closeCurrent();
  const tmp = DB_FILE + ".restore.tmp";
  const bak = DB_FILE + ".restore.bak";
  try {
    copyFileSync(srcFile, tmp);
    rmSync(bak, { force: true });
    const had = existsSync(DB_FILE);
    if (had) renameSync(DB_FILE, bak);
    for (const suffix of ["-wal", "-shm"]) {
      try {
        rmSync(DB_FILE + suffix, { force: true });
      } catch {
        /* ignore */
      }
    }
    try {
      renameSync(tmp, DB_FILE);
    } catch (err) {
      if (had) {
        try {
          renameSync(bak, DB_FILE);
        } catch {
          /* ignore：安全备份仍在 backups/ 下 */
        }
      }
      throw err;
    }
    if (had) {
      try {
        rmSync(bak, { force: true });
      } catch {
        /* ignore */
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    inited = false;
    initDb();
  }
}
/** 把数据库指向另一个文件（仅供测试）。 */
export function configureDatabase(path: string): void {
  closeCurrent();
  DB_FILE = resolve(path);
  inited = false;
  initDb();
}
