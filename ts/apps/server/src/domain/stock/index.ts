/**
 * 模拟股市（TS 只读层）：状态 / 行情 / 成交 / 时间轴 / 分析检索。
 *
 * 对齐 app/stock.py 的读接口；下单、推进日、AI 决策、预测、绩效报告仍在 Python，
 * 由网关按路径回落。全文检索退化为 LIKE（返回 engine="like"）。
 */
import type { Database } from "bun:sqlite";
import { StockError } from "./errors.ts";
import {
  BENCHMARK_SYMBOL, CRYPTO_QTY_DECIMALS, isCrypto, normalizeSymbol,
} from "./rules.ts";
import { qnum } from "./quotes.ts";
import {
  benchmarkStats, deleteGame, game, getDb, initDb, journalsMap, listGames,
  nextDate, pendingOrders, players, playersView, recentTrades, regime, remaining, round,
  symbolsView,
} from "./db.ts";

type Dict = Record<string, unknown>;

export { deleteGame, listGames };
export { searchSymbols } from "./quotes.ts";
export type { SearchItem } from "./quotes.ts";

export const ANALYSIS_KINDS = ["大盘", "个股", "持仓", "风险", "机会", "复盘"];
const ANALYSIS_COUNT_CAP = 20001;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function bm(gameRow: Dict): string {
  return str(gameRow["benchmark"] || BENCHMARK_SYMBOL);
}

export function analysisKinds(): string[] {
  return [...ANALYSIS_KINDS];
}

export function ftsMode(): string {
  return "";
}

function ordersUpTo(conn: Database, gameId: string, date: string): Dict[] {
  return conn.query(
    "SELECT o.*, s.name FROM orders o LEFT JOIN symbols s "
    + "ON s.game_id=o.game_id AND s.symbol=o.symbol "
    + "WHERE o.game_id=? AND o.created_date<=? "
    + "ORDER BY o.created_date DESC, o.created_at DESC LIMIT 50",
  ).all(gameId, date) as Dict[];
}

/** 对局完整状态（不含下单 / 推进）。 */
export function gameState(gameId: string): Dict {
  initDb();
  const conn = getDb();
  const g = game(conn, gameId);
  const cursor = str(g["cursor_date"]);
  const pviews = playersView(conn, str(g["id"]), cursor);
  const human = pviews.find((p) => p["kind"] === "human");
  const aiPlayers = pviews.filter((p) => p["kind"] === "ai");
  return {
    id: g["id"], name: g["name"], mode: g["mode"],
    market: str(g["market"] || "stock"), status: g["status"],
    start_date: g["start_date"], end_date: g["end_date"], cursor_date: cursor,
    next_date: nextDate(conn, g), remaining_days: remaining(conn, g),
    initial_cash: round(Number(g["initial_cash"]) || 0, 2),
    symbols: symbolsView(conn, gameId, cursor),
    players: pviews,
    leaderboard: [...pviews].sort((a, b) => Number(b["equity"]) - Number(a["equity"])),
    pending_orders: human ? pendingOrders(conn, gameId, str(human["id"])) : [],
    trades: human ? recentTrades(conn, gameId, str(human["id"]), 20) : [],
    journals: journalsMap(conn, gameId, cursor, 5),
    benchmark: benchmarkStats(conn, g, cursor),
    regime: regime(conn, gameId, cursor),
    ai_ready: aiPlayers.every((p) => p["decided"]),
    ai_count: aiPlayers.length,
    fees: {
      commission: g["commission"], min_commission: g["min_commission"],
      stamp_duty: g["stamp_duty"], transfer_fee: g["transfer_fee"],
      slippage: g["slippage"],
    },
  };
}

/** 日 K：date 给定时按那个时刻取；with_marks 时带该标的成交点。 */
export function barsFor(
  gameId: unknown, symbolRaw: unknown, limit = 120, date = "", withMarks = false,
): Dict[] | Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  const s = normalizeSymbol(symbolRaw);
  const exists = conn.query(
    "SELECT 1 FROM symbols WHERE game_id=? AND symbol=?",
  ).get(gid, s);
  if (!exists) throw new StockError("这只标的不在本局观察池里");
  const cursor = str(g["cursor_date"]);
  let asOf = str(date).slice(0, 10) || cursor;
  if (asOf > cursor) asOf = cursor;
  if (asOf < str(g["start_date"])) asOf = str(g["start_date"]);
  const n = Math.max(10, Math.min(Math.trunc(limit || 120), 240));
  const rows = conn.query(
    "SELECT date,open,high,low,close,volume FROM bars "
    + "WHERE game_id=? AND symbol=? AND date<=? ORDER BY date DESC LIMIT ?",
  ).all(gid, s, asOf, n) as Dict[];
  const out = rows.reverse().map((r) => ({ ...r }));
  if (!withMarks) return out;
  return {
    as_of: asOf, bars: out,
    marks: tradesOf(conn, gid, { symbol: s, dateTo: asOf, limit: 400 }),
  };
}

interface TradeQuery {
  playerId?: string;
  symbol?: string;
  dateFrom?: string;
  dateTo?: string;
  limit?: number;
}

function tradesOf(conn: Database, gameId: string, q: TradeQuery = {}): Dict[] {
  let sql = "SELECT t.*, s.name, p.name AS player_name, p.kind AS player_kind "
    + "FROM trades t "
    + "LEFT JOIN symbols s ON s.game_id=t.game_id AND s.symbol=t.symbol "
    + "LEFT JOIN players p ON p.game_id=t.game_id AND p.id=t.player_id "
    + "WHERE t.game_id=?";
  const args: unknown[] = [gameId];
  if (q.playerId) {
    sql += " AND t.player_id=?";
    args.push(q.playerId);
  }
  if (q.symbol) {
    sql += " AND t.symbol=?";
    args.push(normalizeSymbol(q.symbol));
  }
  if (q.dateFrom) {
    sql += " AND t.date>=?";
    args.push(str(q.dateFrom).slice(0, 10));
  }
  if (q.dateTo) {
    sql += " AND t.date<=?";
    args.push(str(q.dateTo).slice(0, 10));
  }
  sql += " ORDER BY t.date ASC, t.created_at ASC LIMIT ?";
  args.push(Math.max(1, Math.min(Math.trunc(q.limit || 200), 2000)));
  return conn.query(sql).all(...args as never[]) as Dict[];
}

export function tradesFor(
  gameId: unknown, playerId = "", symbol = "", dateFrom = "", dateTo = "", limit = 200,
): Dict[] {
  initDb();
  const conn = getDb();
  const g = game(conn, str(gameId));
  const to = str(dateTo).slice(0, 10) || str(g["cursor_date"]);
  return tradesOf(conn, str(gameId), {
    playerId, symbol, dateFrom, dateTo: to, limit,
  });
}

export function timelineDates(gameId: unknown): string[] {
  initDb();
  const conn = getDb();
  const g = game(conn, str(gameId));
  const rows = conn.query(
    "SELECT DISTINCT date FROM bars WHERE game_id=? AND symbol=? "
    + "AND date>=? AND date<=? ORDER BY date",
  ).all(str(gameId), bm(g), str(g["start_date"]), str(g["cursor_date"])) as Dict[];
  return rows.map((r) => str(r["date"]));
}

function clampDate(g: Dict, date: unknown): string {
  const d = str(date).slice(0, 10);
  if (!d) return str(g["cursor_date"]);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    throw new StockError("时间点格式不对，应为 YYYY-MM-DD");
  }
  if (d > str(g["cursor_date"])) return str(g["cursor_date"]);
  if (d < str(g["start_date"])) return str(g["start_date"]);
  return d;
}

export function lastCloses(conn: Database, gameId: string, asOf: string): Record<string, number> {
  const rows = conn.query(
    "SELECT s.symbol, (SELECT b.close FROM bars b WHERE b.game_id=s.game_id "
    + " AND b.symbol=s.symbol AND b.date<=? ORDER BY b.date DESC LIMIT 1) AS close "
    + "FROM symbols s WHERE s.game_id=?",
  ).all(asOf, gameId) as Dict[];
  const out: Record<string, number> = {};
  for (const r of rows) out[str(r["symbol"])] = Number(r["close"]) || 0;
  return out;
}

export interface ReplayPos {
  symbol: string;
  qty: number;
  available_qty: number;
  avg_cost: number;
}
export interface ReplayState {
  cash: number;
  realized_pnl: number;
  positions: Record<string, ReplayPos>;
}

/** 按成交流水重放到 date 日终：现金、持仓、可卖、成本价、已实现盈亏。 */
export function replayPositions(conn: Database, gameId: string, date: string): Record<string, ReplayState> {
  const states: Record<string, ReplayState> = {};
  for (const p of players(conn, gameId)) {
    states[str(p["id"])] = {
      cash: Number(p["initial_cash"]) || 0, realized_pnl: 0, positions: {},
    };
  }
  const rows = conn.query(
    "SELECT player_id,symbol,side,date,qty,price,fee,amount FROM trades "
    + "WHERE game_id=? AND date<=? ORDER BY date ASC, created_at ASC",
  ).all(gameId, date) as Dict[];
  let curDate = "";
  for (const r of rows) {
    const st = states[str(r["player_id"])];
    if (!st) continue;
    if (r["date"] !== curDate) {
      curDate = str(r["date"]);
      for (const p of Object.values(states)) {
        for (const pos of Object.values(p.positions)) pos.available_qty = pos.qty;
      }
    }
    const qty = Number(r["qty"]) || 0;
    const price = Number(r["price"]) || 0;
    const fee = Number(r["fee"]) || 0;
    const amount = Number(r["amount"]) || price * qty;
    const symbol = str(r["symbol"]);
    const pos = st.positions[symbol];
    if (r["side"] === "buy") {
      const oldQty = pos ? pos.qty : 0;
      const oldAvg = pos ? pos.avg_cost : 0;
      let newQty = oldQty + qty;
      if (isCrypto(symbol)) newQty = round(newQty, CRYPTO_QTY_DECIMALS);
      const newAvg = newQty ? (oldQty * oldAvg + amount + fee) / newQty : 0;
      st.cash -= amount + fee;
      let avail = pos ? pos.available_qty : 0;
      if (isCrypto(symbol)) avail = newQty;
      st.positions[symbol] = {
        symbol, qty: newQty, available_qty: avail, avg_cost: newAvg,
      };
    } else {
      if (!pos) continue;
      st.cash += amount - fee;
      st.realized_pnl += (price - pos.avg_cost) * qty - fee;
      let left = pos.qty - qty;
      if (isCrypto(symbol)) left = round(left, CRYPTO_QTY_DECIMALS);
      if (left > 0) {
        pos.qty = left;
        pos.available_qty = Math.max(0, pos.available_qty - qty);
      } else {
        delete st.positions[symbol];
      }
    }
  }
  return states;
}

function symbolsOfAnalyses(conn: Database, ids: string[]): Record<string, string[]> {
  if (!ids.length) return {};
  const marks = ids.map(() => "?").join(",");
  const sql = `SELECT analysis_id,symbol FROM analysis_symbols WHERE analysis_id IN (${marks}) `
    + `UNION ALL SELECT analysis_id,symbol FROM analysis_symbols_cold `
    + `WHERE analysis_id IN (${marks})`;
  const out: Record<string, string[]> = {};
  for (const r of conn.query(sql).all(...([...ids, ...ids] as never[])) as Dict[]) {
    const key = str(r["analysis_id"]);
    (out[key] ??= []).push(str(r["symbol"]));
  }
  return out;
}

function analysesRows(
  conn: Database, gameId: string, asOf = "", playerId = "", limit = 50,
): Dict[] {
  const parts: string[] = [];
  const args: unknown[] = [];
  for (const table of ["analyses", "analyses_cold"]) {
    let sql = `SELECT id,player_id,date,kind,text,keywords,created_at FROM ${table} WHERE game_id=?`;
    const a: unknown[] = [gameId];
    if (asOf) {
      sql += " AND date<=?";
      a.push(asOf);
    }
    if (playerId) {
      sql += " AND player_id=?";
      a.push(playerId);
    }
    parts.push(sql);
    args.push(...a);
  }
  const union = parts.join(" UNION ALL ");
  const n = Math.max(1, Math.min(Math.trunc(limit || 50), 500));
  const rows = conn.query(
    `SELECT * FROM (${union}) ORDER BY date DESC, created_at DESC LIMIT ?`,
  ).all(...([...args, n] as never[])) as Dict[];
  const symMap = symbolsOfAnalyses(conn, rows.map((r) => str(r["id"])));
  return rows.map((r) => ({ ...r, symbols: symMap[str(r["id"])] ?? [] }));
}

/** 把对局完整还原到某个历史时间点（只读）。 */
export function stateAt(gameId: unknown, date = "", symbol = "", limit = 120): Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  const asOf = clampDate(g, date);
  let sym = "";
  if (symbol) {
    try {
      sym = normalizeSymbol(symbol);
    } catch {
      sym = "";
    }
  }
  const replay = replayPositions(conn, gid, asOf);
  const closes = lastCloses(conn, gid, asOf);
  const decided = new Set(
    (conn.query(
      "SELECT DISTINCT player_id FROM journals WHERE game_id=? AND date=?",
    ).all(gid, asOf) as Dict[]).map((r) => str(r["player_id"])),
  );
  const pviews: Dict[] = [];
  for (const p of players(conn, gid)) {
    const st = replay[str(p["id"])] ?? { cash: 0, realized_pnl: 0, positions: {} };
    const cash = st.cash;
    let mv = 0;
    const posOut: Dict[] = [];
    for (const pos of Object.values(st.positions)) {
      const qty = qnum(pos.qty);
      const last = closes[pos.symbol] ?? 0;
      const value = qty * last;
      mv += value;
      const avg = pos.avg_cost || 0;
      posOut.push({
        symbol: pos.symbol, qty, available_qty: qnum(pos.available_qty),
        avg_cost: round(avg, 3), last: round(last, 3),
        market_value: round(value, 2),
        pnl_pct: avg > 0 ? round((last / avg - 1) * 100, 2) : 0,
      });
    }
    const equity = cash + mv;
    const init = Number(p["initial_cash"]) || 1;
    pviews.push({
      id: p["id"], name: p["name"], kind: p["kind"], persona: p["persona"],
      cash: round(cash, 2), market_value: round(mv, 2), equity: round(equity, 2),
      return_pct: round((equity / init - 1) * 100, 2),
      realized_pnl: round(st.realized_pnl, 2),
      positions: posOut, decided: decided.has(str(p["id"])),
    });
  }
  const human = pviews.find((p) => p["kind"] === "human");
  const analyses = analysesRows(conn, gid, asOf, "", 60);
  const total = conn.query(
    "SELECT (SELECT COUNT(*) FROM analyses WHERE game_id=? AND date<=?) + "
    + "(SELECT COUNT(*) FROM analyses_cold WHERE game_id=? AND date<=?) AS n",
  ).get(gid, asOf, gid, asOf) as Dict | null;
  const syms = symbolsView(conn, gid, asOf);
  if (!sym && syms.length) sym = str(syms[0]["symbol"]);
  const chart: Dict = { as_of: asOf, symbol: sym, bars: [], marks: [] };
  if (sym) {
    const n = Math.max(10, Math.min(Math.trunc(limit || 120), 240));
    const rows = conn.query(
      "SELECT date,open,high,low,close,volume FROM bars "
      + "WHERE game_id=? AND symbol=? AND date<=? ORDER BY date DESC LIMIT ?",
    ).all(gid, sym, asOf, n) as Dict[];
    chart["bars"] = rows.reverse().map((r) => ({ ...r }));
    chart["marks"] = tradesOf(conn, gid, { symbol: sym, dateTo: asOf, limit: 400 });
  }
  const snap = human
    ? conn.query(
      "SELECT * FROM snapshots WHERE game_id=? AND player_id=? AND date=?",
    ).get(gid, str(human["id"]), asOf) as Dict | null
    : null;
  return {
    id: gid, name: g["name"], mode: g["mode"], as_of: asOf, readonly: true,
    start_date: g["start_date"], cursor_date: g["cursor_date"],
    next_date: nextDate(conn, g),
    symbols: syms, players: pviews,
    leaderboard: [...pviews].sort((a, b) => Number(b["equity"]) - Number(a["equity"])),
    analyses,
    journals: journalsMap(conn, gid, asOf, 5),
    trades: tradesOf(conn, gid, { dateTo: asOf, limit: 50 }),
    orders: ordersUpTo(conn, gid, asOf),
    benchmark: benchmarkStats(conn, g, asOf),
    chart, snapshot: snap,
    analyses_total: total ? Number(total["n"]) || 0 : 0,
  };
}

/** 最多 3 个时间点并列对比。 */
export function compareStates(
  gameId: unknown, dates: unknown[], symbol = "", limit = 120,
): Dict {
  const ds = (dates ?? []).map((d) => str(d).slice(0, 10)).filter((d) => d.trim());
  if (ds.length < 2) throw new StockError("至少要选择 2 个时间点做对比");
  if (ds.length > 3) throw new StockError("最多同时对比 3 个时间点");
  const nodes = ds.map((d) => stateAt(gameId, d, symbol, limit));
  return { nodes, count: nodes.length };
}

function hasRows(conn: Database, table: string, gameId: string): boolean {
  const row = gameId
    ? conn.query(`SELECT 1 FROM ${table} WHERE game_id=? LIMIT 1`).get(gameId)
    : conn.query(`SELECT 1 FROM ${table} LIMIT 1`).get();
  return Boolean(row);
}

function analysisSource(
  table: string, symTable: string, gameId: string, q: string, kind: string,
  playerId: string, dateFrom: string, dateTo: string, symbol: string,
): { from: string; where: string; args: unknown[] } {
  const from = symbol && symTable
    ? `${symTable} sy JOIN ${table} a ON a.id=sy.analysis_id`
    : `${table} a`;
  const conds: string[] = [];
  const args: unknown[] = [];
  if (q) {
    conds.push("(a.text LIKE ? OR a.keywords LIKE ?)");
    args.push(`%${q}%`, `%${q}%`);
  }
  if (symbol && symTable) {
    conds.push("sy.game_id=?");
    args.push(gameId);
    conds.push("sy.symbol=?");
    args.push(symbol);
  }
  if (gameId) {
    conds.push("a.game_id=?");
    args.push(gameId);
  }
  if (kind) {
    conds.push("a.kind=?");
    args.push(kind);
  }
  if (playerId) {
    conds.push("a.player_id=?");
    args.push(playerId);
  }
  if (dateFrom) {
    conds.push("a.date>=?");
    args.push(dateFrom);
  }
  if (dateTo) {
    conds.push("a.date<=?");
    args.push(dateTo);
  }
  return { from, where: conds.length ? conds.join(" AND ") : "1=1", args };
}

export interface AnalyseQuery {
  gameId?: string;
  q?: string;
  kind?: string;
  symbol?: string;
  playerId?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  size?: number;
}

/** 按时间 / 类型 / 标的 / 关键词组合筛选，分页返回。 */
export function searchAnalyses(q: AnalyseQuery = {}): Dict {
  initDb();
  const conn = getDb();
  const page = Math.max(1, Math.trunc(q.page || 1));
  const size = Math.max(1, Math.min(Math.trunc(q.size || 20), 100));
  const text = str(q.q).trim();
  const kind = str(q.kind).trim();
  const dateFrom = str(q.dateFrom).slice(0, 10);
  const dateTo = str(q.dateTo).slice(0, 10);
  const gameId = str(q.gameId).trim();
  const empty = {
    items: [], total: 0, page, size, pages: 0, has_more: false,
    total_capped: false, took_ms: 0, engine: "like",
  };
  let sym = "";
  if (q.symbol) {
    try {
      sym = normalizeSymbol(q.symbol);
    } catch {
      return empty;
    }
  }
  const cols = "a.id,a.player_id,a.date,a.kind,a.text,a.keywords,a.created_at";
  const parts: string[] = [];
  const args: unknown[] = [];
  for (const [table, symTable] of [
    ["analyses", "analysis_symbols"],
    ["analyses_cold", "analysis_symbols_cold"],
  ]) {
    if (!hasRows(conn, table, gameId)) continue;
    const src = analysisSource(
      table, symTable, gameId, text, kind, str(q.playerId), dateFrom, dateTo, sym,
    );
    parts.push(`SELECT ${cols} FROM ${src.from} WHERE ${src.where}`);
    args.push(...src.args);
  }
  if (!parts.length) return empty;
  const t0 = performance.now();
  const union = parts.join(" UNION ALL ");
  const rows = conn.query(
    `SELECT * FROM (${union}) ORDER BY date DESC, created_at DESC LIMIT ? OFFSET ?`,
  ).all(...([...args, size, (page - 1) * size] as never[])) as Dict[];
  const cnt = conn.query(
    `SELECT COUNT(*) AS n FROM (SELECT 1 FROM (${union}) LIMIT ?)`,
  ).get(...([...args, ANALYSIS_COUNT_CAP] as never[])) as Dict | null;
  const total = cnt ? Number(cnt["n"]) || 0 : 0;
  const capped = total >= ANALYSIS_COUNT_CAP;
  const items = rows.map((r) => ({ ...r }));
  const symMap = symbolsOfAnalyses(conn, items.map((x) => str(x["id"])));
  const names: Record<string, string> = {};
  if (gameId) {
    for (const r of conn.query(
      "SELECT id,name FROM players WHERE game_id=?",
    ).all(gameId) as Dict[]) {
      names[str(r["id"])] = str(r["name"]);
    }
  }
  for (const x of items) {
    x["symbols"] = symMap[str(x["id"])] ?? [];
    x["player_name"] = names[str(x["player_id"])] ?? x["player_id"];
  }
  return {
    items, total, page, size,
    pages: Math.trunc((total + size - 1) / size),
    has_more: items.length >= size,
    total_capped: capped,
    took_ms: round(performance.now() - t0, 2),
    engine: "like",
  };
}
