/**
 * 模拟股市的数据层：SQLite schema + 只读查询（对齐 app/stock.py 的 SQL）。
 *
 * 迁移范围（第一片）：只读接口用到的表与查询；撮合 / 下单 / 推进日 / AI 决策
 * 仍在 Python 侧，TS 先只接管读侧。全文检索退化为 LIKE（engine 固定 "like"）。
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { StockError } from "./errors.ts";
import {
  BENCHMARK_NAME, BENCHMARK_SYMBOL, CRYPTO_BENCHMARK_NAME, calcFee, isCrypto,
  normalizeSymbol,
} from "./rules.ts";

type Dict = Record<string, unknown>;

/** Python round(x, n) 的近似（极少数 .5 边界可能与银行家舍入差 1 分）。 */
export function round(v: number, digits = 2): number {
  const m = 10 ** digits;
  return Math.round(v * m) / m;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS games (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL DEFAULT '',
  mode          TEXT NOT NULL DEFAULT 'replay',
  market        TEXT NOT NULL DEFAULT 'stock',
  status        TEXT NOT NULL DEFAULT 'running',
  created_at    REAL NOT NULL,
  start_date    TEXT NOT NULL,
  end_date      TEXT NOT NULL DEFAULT '',
  cursor_date   TEXT NOT NULL,
  initial_cash  REAL NOT NULL,
  commission    REAL NOT NULL,
  min_commission REAL NOT NULL,
  stamp_duty    REAL NOT NULL,
  transfer_fee  REAL NOT NULL,
  slippage      REAL NOT NULL,
  benchmark     TEXT NOT NULL DEFAULT 'sh000300'
);
CREATE TABLE IF NOT EXISTS players (
  id            TEXT NOT NULL,
  game_id       TEXT NOT NULL,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL,
  persona       TEXT NOT NULL DEFAULT '',
  cash          REAL NOT NULL,
  initial_cash  REAL NOT NULL,
  realized_pnl  REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (game_id, id)
);
CREATE INDEX IF NOT EXISTS idx_stock_players_game ON players(game_id);
CREATE TABLE IF NOT EXISTS symbols (
  game_id       TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'stock',
  tradable      INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (game_id, symbol)
);
CREATE TABLE IF NOT EXISTS bars (
  game_id       TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  date          TEXT NOT NULL,
  open          REAL NOT NULL,
  high          REAL NOT NULL,
  low           REAL NOT NULL,
  close         REAL NOT NULL,
  volume        REAL NOT NULL DEFAULT 0,
  amount        REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (game_id, symbol, date)
);
CREATE INDEX IF NOT EXISTS idx_stock_bars_date ON bars(game_id, date);
CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,
  game_id       TEXT NOT NULL,
  player_id     TEXT NOT NULL,
  created_date  TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  side          TEXT NOT NULL,
  qty           INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  reason        TEXT NOT NULL DEFAULT '',
  reject        TEXT NOT NULL DEFAULT '',
  fill_date     TEXT NOT NULL DEFAULT '',
  fill_price    REAL NOT NULL DEFAULT 0,
  fee           REAL NOT NULL DEFAULT 0,
  created_at    REAL NOT NULL,
  limit_price   REAL NOT NULL DEFAULT 0,
  filled_qty    REAL NOT NULL DEFAULT 0,
  pending_days  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_stock_orders_game ON orders(game_id, status);
CREATE TABLE IF NOT EXISTS positions (
  game_id       TEXT NOT NULL,
  player_id     TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  qty           INTEGER NOT NULL DEFAULT 0,
  available_qty INTEGER NOT NULL DEFAULT 0,
  avg_cost      REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (game_id, player_id, symbol)
);
CREATE TABLE IF NOT EXISTS trades (
  id            TEXT PRIMARY KEY,
  game_id       TEXT NOT NULL,
  player_id     TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  side          TEXT NOT NULL,
  date          TEXT NOT NULL,
  qty           INTEGER NOT NULL,
  price         REAL NOT NULL,
  fee           REAL NOT NULL,
  amount        REAL NOT NULL,
  realized_pnl  REAL NOT NULL DEFAULT 0,
  created_at    REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_trades_game ON trades(game_id, date);
CREATE TABLE IF NOT EXISTS snapshots (
  game_id       TEXT NOT NULL,
  player_id     TEXT NOT NULL,
  date          TEXT NOT NULL,
  cash          REAL NOT NULL,
  market_value  REAL NOT NULL,
  equity        REAL NOT NULL,
  pnl           REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (game_id, player_id, date)
);
CREATE TABLE IF NOT EXISTS journals (
  game_id       TEXT NOT NULL,
  player_id     TEXT NOT NULL,
  date          TEXT NOT NULL,
  text          TEXT NOT NULL DEFAULT '',
  created_at    REAL NOT NULL,
  PRIMARY KEY (game_id, player_id, date)
);
CREATE TABLE IF NOT EXISTS analyses (
  id            TEXT PRIMARY KEY,
  game_id       TEXT NOT NULL,
  player_id     TEXT NOT NULL,
  date          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT '复盘',
  text          TEXT NOT NULL DEFAULT '',
  keywords      TEXT NOT NULL DEFAULT '',
  created_at    REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_analyses_date ON analyses(game_id, date);
CREATE INDEX IF NOT EXISTS idx_stock_analyses_kind ON analyses(game_id, kind, date);
CREATE TABLE IF NOT EXISTS analysis_symbols (
  game_id       TEXT NOT NULL,
  analysis_id   TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  PRIMARY KEY (analysis_id, symbol)
);
CREATE INDEX IF NOT EXISTS idx_stock_ansym ON analysis_symbols(game_id, symbol);
CREATE TABLE IF NOT EXISTS analyses_cold (
  id            TEXT PRIMARY KEY,
  game_id       TEXT NOT NULL,
  player_id     TEXT NOT NULL,
  date          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT '复盘',
  text          TEXT NOT NULL DEFAULT '',
  keywords      TEXT NOT NULL DEFAULT '',
  created_at    REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_analyses_cold_date ON analyses_cold(game_id, date);
CREATE INDEX IF NOT EXISTS idx_stock_analyses_cold_kind ON analyses_cold(game_id, kind, date);
CREATE TABLE IF NOT EXISTS analysis_symbols_cold (
  game_id       TEXT NOT NULL,
  analysis_id   TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  PRIMARY KEY (analysis_id, symbol)
);
CREATE INDEX IF NOT EXISTS idx_stock_ansym_cold ON analysis_symbols_cold(game_id, symbol);
CREATE INDEX IF NOT EXISTS idx_stock_orders_player
  ON orders(game_id, player_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_stock_trades_player
  ON trades(game_id, player_id, created_at);
CREATE TABLE IF NOT EXISTS predictions (
  id            TEXT NOT NULL UNIQUE,
  game_id       TEXT NOT NULL,
  player_id     TEXT NOT NULL DEFAULT 'you',
  created_date  TEXT NOT NULL,
  target        TEXT NOT NULL,
  horizon       INTEGER NOT NULL,
  direction     TEXT NOT NULL,
  base_close    REAL NOT NULL,
  threshold     REAL NOT NULL,
  due_date      TEXT NOT NULL DEFAULT '',
  settle_close  REAL NOT NULL DEFAULT 0,
  actual_pct    REAL NOT NULL DEFAULT 0,
  hit           INTEGER NOT NULL DEFAULT -1,
  created_at    REAL NOT NULL,
  settled_at    REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (game_id, player_id, target, created_date, horizon)
);
CREATE INDEX IF NOT EXISTS idx_stock_predictions_date
  ON predictions(game_id, player_id, created_date);
CREATE INDEX IF NOT EXISTS idx_stock_predictions_hit
  ON predictions(game_id, player_id, hit, created_date);
CREATE TABLE IF NOT EXISTS corporate_actions (
  id            TEXT PRIMARY KEY,
  game_id       TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  date          TEXT NOT NULL,
  kind          TEXT NOT NULL,
  per_share     REAL NOT NULL DEFAULT 0,
  ratio         REAL NOT NULL DEFAULT 1,
  note          TEXT NOT NULL DEFAULT '',
  created_at    REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_corp_game
  ON corporate_actions(game_id, symbol, date);
`;

let dbPath = join(DATA_DIR, "stock.db");
let db: Database | null = null;
let inited = false;

export function configure(path: string): void {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  db = null;
  inited = false;
  dbPath = path;
}

export function getDb(): Database {
  if (!db) {
    mkdirSync(dirname(dbPath), { recursive: true });
    db = new Database(dbPath, { create: true });
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA synchronous=NORMAL");
  }
  return db;
}

function tableInfo(conn: Database, table: string): Dict[] {
  return conn.query(`PRAGMA table_info(${table})`).all() as Dict[];
}

function ensurePlayerPk(conn: Database): void {
  const info = tableInfo(conn, "players");
  if (!info.length) return;
  const pk = info.filter((r) => r["pk"]).map((r) => String(r["name"])).sort();
  if (pk.length === 2 && pk[0] === "game_id" && pk[1] === "id") return;
  conn.exec(
    "ALTER TABLE players RENAME TO players_old;\n"
    + "CREATE TABLE players (id TEXT NOT NULL, game_id TEXT NOT NULL, name TEXT NOT NULL, "
    + "kind TEXT NOT NULL, persona TEXT NOT NULL DEFAULT '', cash REAL NOT NULL, "
    + "initial_cash REAL NOT NULL, realized_pnl REAL NOT NULL DEFAULT 0, "
    + "PRIMARY KEY (game_id, id));\n"
    + "INSERT OR IGNORE INTO players(id, game_id, name, kind, persona, cash, "
    + "initial_cash, realized_pnl) SELECT id, game_id, name, kind, persona, cash, "
    + "initial_cash, realized_pnl FROM players_old;\n"
    + "DROP TABLE players_old;\n"
    + "CREATE INDEX IF NOT EXISTS idx_stock_players_game ON players(game_id);\n",
  );
}

function ensureGameMarket(conn: Database): void {
  const info = tableInfo(conn, "games");
  if (!info.length || info.some((r) => r["name"] === "market")) return;
  conn.exec("ALTER TABLE games ADD COLUMN market TEXT NOT NULL DEFAULT 'stock'");
}

function ensureOrderColumns(conn: Database): void {
  const info = tableInfo(conn, "orders");
  if (!info.length) return;
  const cols = new Set(info.map((r) => String(r["name"])));
  for (const [name, ddl] of [
    ["limit_price", "REAL NOT NULL DEFAULT 0"],
    ["filled_qty", "REAL NOT NULL DEFAULT 0"],
    ["pending_days", "INTEGER NOT NULL DEFAULT 0"],
  ] as Array<[string, string]>) {
    if (!cols.has(name)) conn.exec(`ALTER TABLE orders ADD COLUMN ${name} ${ddl}`);
  }
}

export function initDb(): void {
  if (inited) return;
  const conn = getDb();
  conn.exec(SCHEMA);
  ensurePlayerPk(conn);
  ensureGameMarket(conn);
  ensureOrderColumns(conn);
  inited = true;
}

// ---------------------------------------------------------------- 基础查询

export function game(conn: Database, gameId: string): Dict {
  const row = conn.query("SELECT * FROM games WHERE id=?").get(gameId) as Dict | null;
  if (!row) throw new StockError("对局不存在");
  return row;
}

export function players(conn: Database, gameId: string): Dict[] {
  return conn.query("SELECT * FROM players WHERE game_id=? ORDER BY rowid").all(gameId) as Dict[];
}

export function player(conn: Database, gameId: string, playerId: string): Dict {
  const row = conn.query(
    "SELECT * FROM players WHERE game_id=? AND id=?",
  ).get(gameId, playerId) as Dict | null;
  if (!row) throw new StockError("对局里没有这个参与者");
  return row;
}

function symbols(conn: Database, gameId: string, tradableOnly = true): Dict[] {
  const sql = "SELECT * FROM symbols WHERE game_id=?"
    + (tradableOnly ? " AND tradable=1" : "") + " ORDER BY rowid";
  return conn.query(sql).all(gameId) as Dict[];
}

export function lastClose(conn: Database, gameId: string, symbol: string, date: string): number {
  const row = conn.query(
    "SELECT close FROM bars WHERE game_id=? AND symbol=? AND date<=? "
    + "ORDER BY date DESC LIMIT 1",
  ).get(gameId, symbol, date) as Dict | null;
  return row ? Number(row["close"]) || 0 : 0;
}

// ---------------------------------------------------------------- 视图

/** 单个参与者的资产视图；positions 可由调用方批量预取。 */
export function playerView(
  conn: Database, gameId: string, p: Dict, date: string,
  posRows?: Dict[], decided?: boolean,
): Dict {
  const rows = posRows ?? conn.query(
    "SELECT p.symbol, p.qty, p.available_qty, p.avg_cost, "
    + "(SELECT b.close FROM bars b WHERE b.game_id=p.game_id AND b.symbol=p.symbol "
    + " AND b.date<=? ORDER BY b.date DESC LIMIT 1) AS last "
    + "FROM positions p WHERE p.game_id=? AND p.player_id=? AND p.qty>0",
  ).all(date, gameId, String(p["id"])) as Dict[];
  const cash = Number(p["cash"]) || 0;
  let mv = 0;
  const posOut: Dict[] = [];
  for (const pos of rows) {
    const qty = Number(pos["qty"]) || 0;
    const last = Number(pos["last"]) || 0;
    const value = qty * last;
    mv += value;
    const avg = Number(pos["avg_cost"]) || 0;
    posOut.push({
      symbol: pos["symbol"], qty,
      available_qty: Number(pos["available_qty"]) || 0,
      avg_cost: round(avg, 3), last: round(last, 3),
      market_value: round(value, 2),
      pnl_pct: avg > 0 ? round((last / avg - 1) * 100, 2) : 0,
    });
  }
  const equity = cash + mv;
  const init = Number(p["initial_cash"]) || 1;
  const isDecided = decided ?? Boolean(conn.query(
    "SELECT 1 FROM journals WHERE game_id=? AND player_id=? AND date=?",
  ).get(gameId, String(p["id"]), date));
  return {
    id: p["id"], name: p["name"], kind: p["kind"], persona: p["persona"],
    cash: round(cash, 2), market_value: round(mv, 2), equity: round(equity, 2),
    return_pct: round((equity / init - 1) * 100, 2),
    realized_pnl: round(Number(p["realized_pnl"]) || 0, 2),
    positions: posOut, decided: isDecided,
  };
}

function positionsAllWithLast(conn: Database, gameId: string, date: string): Record<string, Dict[]> {
  const out: Record<string, Dict[]> = {};
  const rows = conn.query(
    "SELECT p.player_id AS pid, p.symbol, p.qty, p.available_qty, p.avg_cost, "
    + "(SELECT b.close FROM bars b WHERE b.game_id=p.game_id AND b.symbol=p.symbol "
    + " AND b.date<=? ORDER BY b.date DESC LIMIT 1) AS last "
    + "FROM positions p WHERE p.game_id=? AND p.qty>0 ORDER BY p.player_id",
  ).all(date, gameId) as Dict[];
  for (const r of rows) {
    const pid = String(r["pid"]);
    (out[pid] ??= []).push(r);
  }
  return out;
}

export function playersView(conn: Database, gameId: string, date: string): Dict[] {
  const list = players(conn, gameId);
  const pos = positionsAllWithLast(conn, gameId, date);
  const decided = new Set(
    (conn.query(
      "SELECT DISTINCT player_id FROM journals WHERE game_id=? AND date=?",
    ).all(gameId, date) as Dict[]).map((r) => String(r["player_id"])),
  );
  return list.map((p) => playerView(
    conn, gameId, p, date, pos[String(p["id"])], decided.has(String(p["id"])),
  ));
}

function symbolsView(conn: Database, gameId: string, cursor: string): Dict[] {
  const rows = conn.query(
    "SELECT s.symbol, s.name, s.kind, "
    + "(SELECT b.close FROM bars b WHERE b.game_id=s.game_id AND b.symbol=s.symbol "
    + " AND b.date<=? ORDER BY b.date DESC LIMIT 1) AS last, "
    + "(SELECT b.close FROM bars b WHERE b.game_id=s.game_id AND b.symbol=s.symbol "
    + " AND b.date<? ORDER BY b.date DESC LIMIT 1) AS prev "
    + "FROM symbols s WHERE s.game_id=? AND s.tradable=1 ORDER BY s.rowid",
  ).all(cursor, cursor, gameId) as Dict[];
  return rows.map((r) => {
    const last = Number(r["last"]) || 0;
    const prev = Number(r["prev"]) || 0;
    return {
      symbol: r["symbol"], name: r["name"], kind: r["kind"],
      last: round(last, 3),
      change_pct: prev ? round((last / prev - 1) * 100, 2) : 0,
    };
  });
}

function journalsMap(conn: Database, gameId: string, cursor = "", limit = 5): Record<string, Dict[]> {
  const ids = (conn.query(
    "SELECT id FROM players WHERE game_id=? AND kind='ai' ORDER BY rowid",
  ).all(gameId) as Dict[]).map((r) => String(r["id"]));
  const out: Record<string, Dict[]> = {};
  for (const id of ids) out[id] = [];
  if (!ids.length) return out;
  let sql = "SELECT player_id,date,text FROM journals WHERE game_id=?";
  const args: unknown[] = [gameId];
  if (cursor) {
    sql += " AND date<=?";
    args.push(cursor);
  }
  sql += " ORDER BY date DESC";
  for (const r of conn.query(sql).all(...args as never[]) as Dict[]) {
    const bucket = out[String(r["player_id"])];
    if (bucket && bucket.length < limit) {
      bucket.push({ date: r["date"], text: r["text"] });
    }
  }
  return out;
}

function bm(gameRow: Dict): string {
  return String(gameRow["benchmark"] || BENCHMARK_SYMBOL);
}

function benchmarkStats(conn: Database, gameRow: Dict, date: string): Dict {
  const sym = bm(gameRow);
  const start = lastClose(conn, String(gameRow["id"]), sym, String(gameRow["start_date"]));
  const now = lastClose(conn, String(gameRow["id"]), sym, date);
  return {
    symbol: sym,
    name: isCrypto(sym) ? CRYPTO_BENCHMARK_NAME : BENCHMARK_NAME,
    start_close: round(start, 2), current_close: round(now, 2),
    return_pct: start > 0 ? round((now / start - 1) * 100, 2) : 0,
  };
}

function nextDate(conn: Database, gameRow: Dict): string {
  if (gameRow["mode"] === "live") return "";
  const row = conn.query(
    "SELECT MIN(date) AS d FROM bars WHERE game_id=? AND symbol=? "
    + "AND date>? AND date<=?",
  ).get(String(gameRow["id"]), bm(gameRow), String(gameRow["cursor_date"]),
    String(gameRow["end_date"] || "9999-12-31")) as Dict | null;
  return row && row["d"] ? String(row["d"]) : "";
}

function remaining(conn: Database, gameRow: Dict): number | null {
  if (gameRow["mode"] === "live") return null;
  const row = conn.query(
    "SELECT COUNT(DISTINCT date) AS n FROM bars WHERE game_id=? AND symbol=? "
    + "AND date>? AND date<=?",
  ).get(String(gameRow["id"]), bm(gameRow), String(gameRow["cursor_date"]),
    String(gameRow["end_date"] || "9999-12-31")) as Dict | null;
  return row ? Number(row["n"]) || 0 : 0;
}

function pendingOrders(conn: Database, gameId: string, playerId: string): Dict[] {
  return conn.query(
    "SELECT o.*, s.name FROM orders o LEFT JOIN symbols s "
    + "ON s.game_id=o.game_id AND s.symbol=o.symbol "
    + "WHERE o.game_id=? AND o.player_id=? AND o.status='pending' "
    + "ORDER BY o.created_at",
  ).all(gameId, playerId) as Dict[];
}

function recentTrades(conn: Database, gameId: string, playerId: string, limit = 20): Dict[] {
  return conn.query(
    "SELECT t.*, s.name FROM trades t LEFT JOIN symbols s "
    + "ON s.game_id=t.game_id AND s.symbol=t.symbol "
    + "WHERE t.game_id=? AND t.player_id=? ORDER BY t.created_at DESC LIMIT ?",
  ).all(gameId, playerId, Math.max(1, Math.trunc(limit))) as Dict[];
}

/** 用本局基准判断「当前是什么行情」：趋势 / 波动 / 量能。 */
export function regime(conn: Database, gameId: string, date: string): Dict {
  const rows = (conn.query(
    "SELECT close,volume FROM bars WHERE game_id=? AND symbol=? AND date<=? "
    + "ORDER BY date DESC LIMIT 130",
  ).all(gameId, bm(game(conn, gameId)), date) as Dict[]).reverse();
  const neutral = {
    trend: "range", trend_label: "震荡", vol: "mid", vol_label: "中波动",
    volume: "normal", volume_label: "正常", label: "数据不足",
    vol20: 0, volume_ratio: 0, close: 0, ma20: 0,
  };
  if (rows.length < 21) return neutral;
  const closes = rows.map((r) => Number(r["close"]) || 0);
  const vols = rows.map((r) => Number(r["volume"]) || 0);
  const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const ma20 = mean(closes.slice(-20));
  const ma20Prev = closes.length >= 25 ? mean(closes.slice(-25, -5)) : ma20;
  const slope = ma20Prev ? ma20 / ma20Prev - 1 : 0;
  const last = closes[closes.length - 1];
  let trend = "range";
  let trendLabel = "震荡";
  if (last > ma20 && slope > 0.003) {
    trend = "up";
    trendLabel = "趋势↑";
  } else if (last < ma20 && slope < -0.003) {
    trend = "down";
    trendLabel = "趋势↓";
  }
  const stdevOf = (seg: number[]): number => {
    const rets: number[] = [];
    for (let i = 1; i < seg.length; i += 1) {
      if (seg[i - 1]) rets.push(seg[i] / seg[i - 1] - 1);
    }
    if (rets.length < 2) return 0;
    const m = mean(rets);
    return Math.sqrt(rets.reduce((a, r) => a + (r - m) ** 2, 0) / rets.length);
  };
  const vol20 = stdevOf(closes.slice(-21));
  const hist: number[] = [];
  for (let end = Math.max(20, closes.length - 100); end <= closes.length; end += 1) {
    hist.push(stdevOf(closes.slice(end - 20, end)));
  }
  const positives = hist.filter((x) => x > 0).sort((a, b) => a - b);
  const med = positives.length ? positives[Math.floor((positives.length - 1) / 2)] : vol20;
  let vol = "mid";
  let volLabel = "中波动";
  if (med > 0 && vol20 > med * 1.3) {
    vol = "high";
    volLabel = "高波动";
  } else if (med > 0 && vol20 < med * 0.75) {
    vol = "low";
    volLabel = "低波动";
  }
  const baseVol = mean(vols.slice(-21, -1));
  const ratio = baseVol > 0 ? vols[vols.length - 1] / baseVol : 0;
  let vstate = "normal";
  let vlabel = "正常";
  if (ratio > 1.3) {
    vstate = "heavy";
    vlabel = "放量";
  } else if (ratio > 0 && ratio < 0.8) {
    vstate = "light";
    vlabel = "缩量";
  }
  return {
    trend, trend_label: trendLabel, vol, vol_label: volLabel,
    volume: vstate, volume_label: vlabel,
    label: `${trendLabel} · ${volLabel} · ${vlabel}`,
    vol20: round(vol20 * 100, 3), volume_ratio: round(ratio, 2),
    close: round(last, 2), ma20: round(ma20, 2),
  };
}

function summary(conn: Database, g: Dict): Dict {
  const human = conn.query(
    "SELECT * FROM players WHERE game_id=? AND kind='human' LIMIT 1",
  ).get(String(g["id"])) as Dict | null;
  let snap: Dict | null = null;
  if (human) {
    snap = conn.query(
      "SELECT * FROM snapshots WHERE game_id=? AND player_id=? AND date=?",
    ).get(String(g["id"]), String(human["id"]), String(g["cursor_date"])) as Dict | null;
  }
  const equity = snap ? Number(snap["equity"]) : Number(human?.["cash"]) || 0;
  const init = Number(human?.["initial_cash"]) || 1;
  return {
    id: g["id"], name: g["name"], mode: g["mode"],
    market: String(g["market"] || "stock"), status: g["status"],
    created_at: g["created_at"], start_date: g["start_date"],
    cursor_date: g["cursor_date"], end_date: g["end_date"],
    equity: round(equity, 2), return_pct: round((equity / init - 1) * 100, 2),
  };
}

export function listGames(limit = 20): Dict[] {
  initDb();
  const conn = getDb();
  const n = Math.max(1, Math.min(Math.trunc(limit || 20), 100));
  const rows = conn.query(
    "SELECT * FROM games ORDER BY created_at DESC LIMIT ?",
  ).all(n) as Dict[];
  return rows.map((g) => summary(conn, g));
}

export function deleteGame(gameId: string): Dict {
  initDb();
  const conn = getDb();
  game(conn, gameId);
  for (const table of ["players", "symbols", "bars", "orders", "positions",
    "trades", "snapshots", "journals", "analyses", "analysis_symbols",
    "analyses_cold", "analysis_symbols_cold", "predictions"]) {
    conn.query(`DELETE FROM ${table} WHERE game_id=?`).run(gameId);
  }
  conn.query("DELETE FROM games WHERE id=?").run(gameId);
  return { ok: true };
}

export { symbolsView, journalsMap, benchmarkStats, nextDate, remaining, pendingOrders, recentTrades, symbols };

// ---------------------------------------------------------------- 写入侧（撮合 / 快照 / 分析）

export function isTradable(conn: Database, gameId: string, symbol: string): boolean {
  return Boolean(conn.query(
    "SELECT 1 FROM symbols WHERE game_id=? AND symbol=? AND tradable=1",
  ).get(gameId, symbol));
}

export function position(conn: Database, gameId: string, playerId: string, symbol: string): Dict | null {
  return conn.query(
    "SELECT * FROM positions WHERE game_id=? AND player_id=? AND symbol=?",
  ).get(gameId, playerId, symbol) as Dict | null;
}

export function positions(conn: Database, gameId: string, playerId: string): Dict[] {
  return conn.query(
    "SELECT * FROM positions WHERE game_id=? AND player_id=? AND qty>0",
  ).all(gameId, playerId) as Dict[];
}

/** 未成交买单占用的资金（限价单按限价冻结）。 */
export function pendingBuyCost(conn: Database, gameRow: Dict, playerId: string): number {
  const rows = conn.query(
    "SELECT o.qty, o.limit_price, o.filled_qty, "
    + "(SELECT b.close FROM bars b WHERE b.game_id=o.game_id AND b.symbol=o.symbol "
    + " AND b.date<=? ORDER BY b.date DESC LIMIT 1) AS px "
    + "FROM orders o WHERE o.game_id=? AND o.player_id=? AND o.status='pending' "
    + "AND o.side='buy'",
  ).all(String(gameRow["cursor_date"]), String(gameRow["id"]), playerId) as Dict[];
  let total = 0;
  for (const r of rows) {
    const left = Math.max(0, (Number(r["qty"]) || 0) - (Number(r["filled_qty"]) || 0));
    const unit = Number(r["limit_price"]) || Number(r["px"]) || 0;
    const amount = unit * left;
    total += amount + calcFee("buy", amount);
  }
  return total;
}

export function pendingQty(
  conn: Database, gameId: string, playerId: string, symbol: string, side: string,
): number {
  const row = conn.query(
    "SELECT COALESCE(SUM(qty),0) AS n FROM orders WHERE game_id=? AND player_id=? "
    + "AND symbol=? AND side=? AND status='pending'",
  ).get(gameId, playerId, symbol, side) as Dict | null;
  return Math.trunc(Number(row?.["n"]) || 0);
}

/** 单个参与者在 date 日终估值并落快照。 */
export function snapshot(conn: Database, gameId: string, player: Dict, date: string): Dict {
  const cash = Number(player["cash"]) || 0;
  let mv = 0;
  for (const pos of conn.query(
    "SELECT p.symbol, p.qty, p.available_qty, p.avg_cost, "
    + "(SELECT b.close FROM bars b WHERE b.game_id=p.game_id AND b.symbol=p.symbol "
    + " AND b.date<=? ORDER BY b.date DESC LIMIT 1) AS last "
    + "FROM positions p WHERE p.game_id=? AND p.player_id=? AND p.qty>0",
  ).all(date, gameId, String(player["id"])) as Dict[]) {
    mv += (Number(pos["qty"]) || 0) * (Number(pos["last"]) || 0);
  }
  const equity = cash + mv;
  const pnl = equity - (Number(player["initial_cash"]) || 0);
  conn.query(
    "INSERT OR REPLACE INTO snapshots"
    + "(game_id,player_id,date,cash,market_value,equity,pnl) VALUES(?,?,?,?,?,?,?)",
  ).run(gameId, String(player["id"]), date, cash, mv, equity, pnl);
  return { cash, market_value: mv, equity, pnl };
}

/** 一次事务里给全部参与者估值（固定 2 条 SQL）。 */
export function snapshotAll(conn: Database, gameId: string, date: string): void {
  const list = players(conn, gameId);
  const mvByPlayer = new Map<string, number>();
  for (const r of conn.query(
    "SELECT p.player_id AS pid, p.qty, "
    + "(SELECT b.close FROM bars b WHERE b.game_id=p.game_id AND b.symbol=p.symbol "
    + " AND b.date<=? ORDER BY b.date DESC LIMIT 1) AS last "
    + "FROM positions p WHERE p.game_id=? AND p.qty>0",
  ).all(date, gameId) as Dict[]) {
    const pid = String(r["pid"]);
    mvByPlayer.set(pid, (mvByPlayer.get(pid) ?? 0)
      + (Number(r["qty"]) || 0) * (Number(r["last"]) || 0));
  }
  for (const p of list) {
    const cash = Number(p["cash"]) || 0;
    const mv = mvByPlayer.get(String(p["id"])) ?? 0;
    const equity = cash + mv;
    conn.query(
      "INSERT OR REPLACE INTO snapshots"
      + "(game_id,player_id,date,cash,market_value,equity,pnl) VALUES(?,?,?,?,?,?,?)",
    ).run(gameId, String(p["id"]), date, cash, mv, equity,
      equity - (Number(p["initial_cash"]) || 0));
  }
}

const ANALYSIS_KIND_SET = new Set(["大盘", "个股", "持仓", "风险", "机会", "复盘"]);

function normKind(v: unknown): string {
  const k = String(v ?? "").trim();
  return ANALYSIS_KIND_SET.has(k) ? k : "复盘";
}

function normKeywords(v: unknown): string[] {
  let items: unknown[];
  if (Array.isArray(v)) items = v;
  else items = String(v ?? "").replace(/，|；|、/g, ",").split(",");
  const out: string[] = [];
  for (const raw of items) {
    const k = String(raw ?? "").trim();
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

function normSymbols(v: unknown): string[] {
  const out: string[] = [];
  for (const item of Array.isArray(v) ? v : []) {
    try {
      const s = normalizeSymbol(item);
      if (!out.includes(s)) out.push(s);
    } catch {
      /* 跳过非法代码 */
    }
  }
  return out;
}

/** 写一条 AI 分析：热表 + 标的关联（FTS 未迁移）。 */
export function insertAnalysis(
  conn: Database, gameId: string, playerId: string, date: string,
  kind: unknown, text: unknown, keywords: unknown, symbols: unknown,
): Dict {
  const aid = "an_" + randomBytes(6).toString("hex");
  const k = normKind(kind);
  const body = String(text ?? "").trim().slice(0, 2000);
  const kws = normKeywords(keywords).join(",").slice(0, 200);
  const syms = normSymbols(symbols);
  conn.query(
    "INSERT INTO analyses(id,game_id,player_id,date,kind,text,keywords,created_at) "
    + "VALUES(?,?,?,?,?,?,?,?)",
  ).run(aid, gameId, playerId, String(date).slice(0, 10), k, body, kws, Date.now() / 1000);
  for (const s of syms) {
    conn.query(
      "INSERT OR IGNORE INTO analysis_symbols(game_id,analysis_id,symbol) VALUES(?,?,?)",
    ).run(gameId, aid, s);
  }
  return {
    id: aid, game_id: gameId, player_id: playerId, date: String(date).slice(0, 10),
    kind: k, text: body, keywords: kws, symbols: syms,
  };
}

function targetSymbol(target: string, benchmark: string): string {
  return target === "benchmark" ? benchmark : target;
}

/** 把到期预测结算成 对 / 错（只用 <= cursor 的行情）。 */
export function settlePredictions(conn: Database, gameId: string, cursor: string): void {
  const rows = conn.query(
    "SELECT * FROM predictions WHERE game_id=? AND hit=-1 AND created_date<?",
  ).all(gameId, cursor) as Dict[];
  if (!rows.length) return;
  const benchmark = bm(game(conn, gameId));
  for (const p of rows) {
    const h = Math.trunc(Number(p["horizon"]) || 0);
    const dates = (conn.query(
      "SELECT date FROM bars WHERE game_id=? AND symbol=? AND date>? AND date<=? "
      + "ORDER BY date",
    ).all(gameId, benchmark, String(p["created_date"]), cursor) as Dict[]).map((r) => String(r["date"]));
    if (dates.length < h) continue;
    const due = dates[h - 1];
    const close = lastClose(conn, gameId, targetSymbol(String(p["target"]), benchmark), due);
    const base = Number(p["base_close"]) || 0;
    if (close <= 0 || base <= 0) continue;
    const actual = (close / base - 1) * 100;
    const thr = Number(p["threshold"]) || 0;
    const got = actual > thr ? "up" : actual < -thr ? "down" : "flat";
    conn.query(
      "UPDATE predictions SET due_date=?,settle_close=?,actual_pct=?,hit=?,settled_at=? "
      + "WHERE id=?",
    ).run(due, close, round(actual, 3), got === p["direction"] ? 1 : 0,
      Date.now() / 1000, String(p["id"]));
  }
}
