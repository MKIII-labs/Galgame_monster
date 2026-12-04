/**
 * 分析辅助与报告：计分板 / 参考散户 / 风险指标 / 审计 / 冷热归档 / 报告导出。
 * 对齐 trade_scoreboard / ai_reference / analysis_bundle / risk_metrics /
 * audit_game / archive_analyses / export_report。
 */
import type { Database } from "bun:sqlite";
import { StockError } from "./errors.ts";
import { BENCHMARK_SYMBOL } from "./rules.ts";
import {
  benchmarkStats, game, getDb, initDb, lastClose, players, playersView, positions, regime,
} from "./db.ts";
import { gameState, lastCloses, replayPositions, tradesFor } from "./index.ts";
import { qnum } from "./quotes.ts";

type Dict = Record<string, unknown>;

const STYLE_LABELS: Record<string, string> = {
  ai_value: "价值", ai_trend: "趋势", ai_contrarian: "逆势",
};

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function num(v: unknown, def = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function round(v: number, digits = 2): number {
  const m = 10 ** digits;
  return Math.round(v * m) / m;
}

function bmOf(g: Dict): string {
  return str(g["benchmark"] || BENCHMARK_SYMBOL);
}

function tradingDates(
  conn: Database, gameId: string, after: string, until = "", limit = 0,
): string[] {
  const g = game(conn, gameId);
  let sql = "SELECT date FROM bars WHERE game_id=? AND symbol=? AND date>?";
  const args: unknown[] = [gameId, bmOf(g), after];
  if (until) {
    sql += " AND date<=?";
    args.push(until);
  }
  sql += " ORDER BY date";
  if (limit) {
    sql += " LIMIT ?";
    args.push(Math.trunc(limit));
  }
  return (conn.query(sql).all(...args as never[]) as Dict[]).map((r) => str(r["date"]));
}









/** 下注：某个标的 N 个交易日后的方向，到期自动结算。 */

/** 命中率：总体 / 按期限 / 按标的 / 按市场状态 + 连胜连败。 */

function fwdPct(
  conn: Database, gameId: string, symbol: string, date: string, n: number, cursor: string,
): number | null {
  const dates = tradingDates(conn, gameId, date, cursor, n);
  if (dates.length < n) return null;
  const due = dates[n - 1];
  const c0 = lastClose(conn, gameId, symbol, date);
  const c1 = lastClose(conn, gameId, symbol, due);
  if (c0 <= 0 || c1 <= 0) return null;
  return round((c1 / c0 - 1) * 100, 3);
}

/** 决策计分板：买入看后续是否上涨，卖出看后续是否下跌。 */
export function tradeScoreboard(gameId: unknown, playerId = "you", limit = 100): Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  const cursor = str(g["cursor_date"]);
  let rows = conn.query(
    "SELECT t.*, s.name FROM trades t LEFT JOIN symbols s "
    + "ON s.game_id=t.game_id AND s.symbol=t.symbol "
    + "WHERE t.game_id=? AND t.player_id=? ORDER BY t.date ASC, t.created_at ASC",
  ).all(gid, playerId) as Dict[];
  rows = rows.slice(-Math.max(1, Math.min(Math.trunc(limit || 100), 500)));
  const out: Dict[] = [];
  for (const t of rows) {
    const fwd: Record<number, number | null> = {};
    for (const n of [1, 3, 5, 10]) {
      fwd[n] = fwdPct(conn, gid, str(t["symbol"]), str(t["date"]), n, cursor);
    }
    const bench5 = fwdPct(conn, gid, bmOf(g), str(t["date"]), 5, cursor);
    const excess5 = fwd[5] !== null && bench5 !== null
      ? round((fwd[5] as number) - bench5, 3) : null;
    out.push({
      id: t["id"], date: t["date"], symbol: t["symbol"],
      name: t["name"] || t["symbol"], side: t["side"], qty: qnum(t["qty"]),
      price: round(num(t["price"]), 3),
      fwd1: fwd[1], fwd3: fwd[3], fwd5: fwd[5], fwd10: fwd[10], excess5,
    });
  }
  const buys = out.filter((x) => x["side"] === "buy" && x["fwd5"] !== null);
  const sells = out.filter((x) => x["side"] === "sell" && x["fwd5"] !== null);
  const buyWin = buys.filter((x) => num(x["fwd5"]) > 0).length;
  const buyEx = buys.filter((x) => x["excess5"] !== null).map((x) => num(x["excess5"]));
  const sellAvoid = sells.filter((x) => num(x["fwd5"]) < 0).length;
  return {
    trades: out,
    stats: {
      buy_count: buys.length, buy_win5: buyWin,
      buy_win5_pct: buys.length ? round(buyWin / buys.length * 100, 1) : 0,
      buy_avg_fwd5: buys.length
        ? round(buys.reduce((a, x) => a + num(x["fwd5"]), 0) / buys.length, 2) : 0,
      buy_avg_excess5: buyEx.length
        ? round(buyEx.reduce((a, b) => a + b, 0) / buyEx.length, 2) : 0,
      sell_count: sells.length, sell_avoid5: sellAvoid,
      sell_avoid5_pct: sells.length ? round(sellAvoid / sells.length * 100, 1) : 0,
      sell_avg_fwd5: sells.length
        ? round(sells.reduce((a, x) => a + num(x["fwd5"]), 0) / sells.length, 2) : 0,
    },
  };
}

/** 参考散户：净值曲线 + 仓位 / 换手 / 集中度 / 回撤 + 持仓明细 + 最近决策。 */
export function aiReference(gameId: unknown): Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  const cursor = str(g["cursor_date"]);
  const list = players(conn, gid);
  const snaps = conn.query(
    "SELECT player_id,date,equity FROM snapshots WHERE game_id=? AND date<=? ORDER BY date",
  ).all(gid, cursor) as Dict[];
  const dates = Array.from(new Set(snaps.map((r) => str(r["date"])))).sort();
  const series = new Map<string, Map<string, number>>();
  for (const r of snaps) {
    const pid = str(r["player_id"]);
    if (!series.has(pid)) series.set(pid, new Map());
    (series.get(pid) as Map<string, number>).set(str(r["date"]), num(r["equity"]));
  }
  const turnover = new Map<string, number>();
  for (const r of conn.query(
    "SELECT player_id, SUM(amount) AS sum_amount FROM trades WHERE game_id=? GROUP BY player_id",
  ).all(gid) as Dict[]) {
    turnover.set(str(r["player_id"]), num(r["sum_amount"]));
  }
  const views = new Map<string, Dict>();
  for (const v of playersView(conn, gid, cursor)) views.set(str(v["id"]), v);
  const names = new Map<string, string>();
  for (const r of conn.query(
    "SELECT symbol,name FROM symbols WHERE game_id=?",
  ).all(gid) as Dict[]) {
    names.set(str(r["symbol"]), str(r["name"]));
  }
  // 每个对手最近的决策记录（作诗在 journals 里，按 player_id 归组）
  const decisions = new Map<string, Dict[]>();
  for (const r of conn.query(
    "SELECT player_id,date,text FROM journals WHERE game_id=? AND date<=? ORDER BY date DESC",
  ).all(gid, cursor) as Dict[]) {
    const pid = str(r["player_id"]);
    let bucket = decisions.get(pid);
    if (!bucket) { bucket = []; decisions.set(pid, bucket); }
    if (bucket.length < 10) bucket.push({ date: str(r["date"]), text: str(r["text"]) });
  }
  const out: Dict[] = [];
  for (const p of list) {
    const initCash = num(p["initial_cash"]) || 1;
    const raw = series.get(str(p["id"])) ?? new Map<string, number>();
    let last = 1;
    const nav: number[] = [];
    for (const d of dates) {
      if (raw.has(d)) last = (raw.get(d) as number) / initCash;
      nav.push(round(last, 5));
    }
    let peak = -1e9;
    let maxDd = 0;
    for (const v of nav) {
      peak = Math.max(peak, v);
      if (peak > 0) maxDd = Math.min(maxDd, (v / peak - 1) * 100);
    }
    const recent5 = nav.length >= 6
      ? round((nav[nav.length - 1] / nav[nav.length - 6] - 1) * 100, 2) : 0;
    const view = views.get(str(p["id"])) ?? {};
    const posList = Array.isArray(view["positions"]) ? view["positions"] as Dict[] : [];
    const mv = posList.reduce((a, x) => a + num(x["market_value"]), 0);
    const top3 = posList.map((x) => num(x["market_value"]))
      .sort((a, b) => b - a).slice(0, 3)
      .reduce((a, b) => a + b, 0);
    const equity = num(view["equity"]);
    out.push({
      id: p["id"], name: p["name"], kind: p["kind"],
      style: STYLE_LABELS[str(p["persona"] || p["id"])]
        ?? (p["kind"] === "human" ? "你" : "参考"),
      nav,
      total_return: nav.length ? round((nav[nav.length - 1] - 1) * 100, 2) : 0,
      recent5,
      position_pct: equity > 0 ? round(mv / equity * 100, 1) : 0,
      turnover: round((turnover.get(str(p["id"])) ?? 0) / initCash * 100, 1),
      concentration: mv > 0 ? round(top3 / mv * 100, 1) : 0,
      realized_pnl: round(num(view["realized_pnl"]), 2),
      max_drawdown: round(maxDd, 2),
      equity: round(equity, 2),
      positions: posList.map((x) => ({
        symbol: x["symbol"], name: names.get(str(x["symbol"])) ?? x["symbol"],
        qty: qnum(x["qty"]), available_qty: qnum(x["available_qty"]),
        avg_cost: round(num(x["avg_cost"]), 3), last: round(num(x["last"]), 3),
        market_value: round(num(x["market_value"]), 2),
        pnl_pct: round(num(x["pnl_pct"]), 2),
      })),
      decisions: decisions.get(str(p["id"])) ?? [],
    });
  }
  let dateOut = dates;
  if (dates.length > 120) {
    dateOut = dates.slice(-120);
    for (const p of out) p["nav"] = (p["nav"] as number[]).slice(-120);
  }
  return { dates: dateOut, players: out };
}

/** 一次取齐分析面板数据（行情状态 / 决策计分板 / 参考散户）。 */
export function analysisBundle(gameId: unknown, playerId = "you"): Dict {
  initDb();
  const conn = getDb();
  const g = game(conn, str(gameId));
  return {
    regime: regime(conn, str(gameId), str(g["cursor_date"])),
    scoreboard: tradeScoreboard(gameId, playerId),
    reference: aiReference(gameId),
  };
}

// ---------------------------------------------------------------- 风险 / 审计

const TRADING_DAYS = 252;
const EPS = 1e-12;

function dailyReturns(values: number[]): number[] {
  const out: number[] = [];
  let prev: number | null = null;
  for (const v of values) {
    if (prev !== null && prev > EPS) out.push(v / prev - 1);
    if (v > EPS) prev = v;
  }
  return out;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, r) => a + (r - m) ** 2, 0) / (xs.length - 1));
}

function maxDrawdown(values: number[]): number {
  let peak: number | null = null;
  let worst = 0;
  for (const v of values) {
    if (peak === null || v > peak) peak = v;
    if (peak && peak > EPS) {
      const dd = (peak - v) / peak * 100;
      if (dd > worst) worst = dd;
    }
  }
  return round(worst, 2);
}

/** 单个参与者的绩效指标。 */
export function riskMetrics(gameId: unknown, playerId = "you"): Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  const cursor = str(g["cursor_date"]);
  const p = conn.query(
    "SELECT * FROM players WHERE game_id=? AND id=?",
  ).get(gid, playerId) as Dict | null;
  if (!p) throw new StockError("对局里没有这个参与者");
  const values = (conn.query(
    "SELECT equity FROM snapshots WHERE game_id=? AND player_id=? ORDER BY date",
  ).all(gid, playerId) as Dict[]).map((r) => num(r["equity"]));
  const trades = tradesFor(gid, playerId, undefined, undefined, undefined, 2000);
  const initial = num(p["initial_cash"]);
  const equity = values.length ? values[values.length - 1] : initial;
  const totalPct = initial > 0 ? (equity / initial - 1) * 100 : 0;
  const bmStats = benchmarkStats(conn, g, cursor);
  const sells = trades.filter((t) => t["side"] === "sell");
  const pnl = (t: Dict): number => num(t["realized_pnl"]);
  const wins = sells.filter((t) => pnl(t) > 0).length;
  const gain = sells.filter((t) => pnl(t) > 0).reduce((a, t) => a + pnl(t), 0);
  const loss = -sells.filter((t) => pnl(t) < 0).reduce((a, t) => a + pnl(t), 0);
  const rets = dailyReturns(values);
  const sd = rets.length >= 2 ? stdev(rets) : 0;
  return {
    days: values.length,
    max_drawdown: maxDrawdown(values),
    annualized_volatility: rets.length >= 2 ? round(sd * Math.sqrt(TRADING_DAYS) * 100, 2) : 0,
    sharpe: rets.length >= 2 && sd > EPS
      ? round((rets.reduce((a, b) => a + b, 0) / rets.length) / sd * Math.sqrt(TRADING_DAYS), 2)
      : 0,
    win_rate: sells.length ? round(wins / sells.length * 100, 2) : 0,
    profit_factor: loss <= EPS ? 0 : round(gain / loss, 2),
    closed_trades: sells.length,
    gross_profit: round(gain, 2),
    gross_loss: round(loss, 2),
    excess_return: round(totalPct - num(bmStats["return_pct"]), 2),
    total_return: round(totalPct, 2),
    benchmark_return: round(num(bmStats["return_pct"]), 2),
    player_id: playerId,
    equity: round(equity, 2),
  };
}

/** 一致性自检：库里的现金/持仓/快照 vs 按成交重放。 */
export function auditGame(gameId: unknown, tol = 0.02): Dict[] {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  const cursor = str(g["cursor_date"]);
  const replay = replayPositions(conn, gid, cursor);
  const closeMap = lastCloses(conn, gid, cursor);
  const problems: Dict[] = [];
  for (const p of players(conn, gid)) {
    const st = replay[str(p["id"])] ?? { cash: 0, positions: {} };
    if (Math.abs(num(p["cash"]) - st.cash) > tol) {
      problems.push({
        kind: "cash", player_id: p["id"],
        db: round(num(p["cash"]), 2), replay: round(st.cash, 2),
      });
    }
    const dbPos: Record<string, number> = {};
    for (const r of positions(conn, gid, str(p["id"]))) dbPos[str(r["symbol"])] = num(r["qty"]);
    const rpPos: Record<string, number> = {};
    for (const [sym, x] of Object.entries(st.positions)) rpPos[sym] = x.qty;
    for (const sym of Array.from(new Set([...Object.keys(dbPos), ...Object.keys(rpPos)])).sort()) {
      if ((dbPos[sym] ?? 0) !== (rpPos[sym] ?? 0)) {
        problems.push({
          kind: "qty", player_id: p["id"], symbol: sym,
          db: dbPos[sym] ?? 0, replay: rpPos[sym] ?? 0,
        });
      }
    }
    const snap = conn.query(
      "SELECT * FROM snapshots WHERE game_id=? AND player_id=? AND date=?",
    ).get(gid, str(p["id"]), cursor) as Dict | null;
    if (snap) {
      const mv = Object.entries(st.positions)
        .reduce((a, [sym, x]) => a + x.qty * (closeMap[sym] ?? 0), 0);
      if (Math.abs(num(snap["market_value"]) - mv) > tol) {
        problems.push({
          kind: "snapshot_market_value", player_id: p["id"],
          db: round(num(snap["market_value"]), 2), replay: round(mv, 2),
        });
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------- 冷热归档

function archiveTx(conn: Database, gameId: string, keepDays = 0): number {
  const rows = conn.query("SELECT * FROM analyses WHERE game_id=?").all(gameId) as Dict[];
  if (!rows.length) return 0;
  const newest = rows.map((r) => str(r["date"])).sort().pop() as string;
  let cut = newest;
  if (Math.trunc(keepDays) > 0) {
    const d = new Date(`${newest}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - Math.trunc(keepDays));
    cut = d.toISOString().slice(0, 10);
  }
  const move = rows.filter((r) => str(r["date"]) <= cut);
  const ids = move.map((r) => str(r["id"]));
  if (!ids.length) return 0;
  const ins = conn.query(
    "INSERT OR REPLACE INTO analyses_cold"
    + "(id,game_id,player_id,date,kind,text,keywords,created_at) "
    + "VALUES(?,?,?,?,?,?,?,?)",
  );
  for (const r of move) {
    ins.run(...[
      str(r["id"]), r["game_id"], r["player_id"], r["date"], r["kind"],
      r["text"], r["keywords"], r["created_at"],
    ] as never[]);
  }
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const marks = chunk.map(() => "?").join(",");
    conn.query(
      `INSERT OR REPLACE INTO analysis_symbols_cold`
      + `(game_id,analysis_id,symbol) SELECT game_id,analysis_id,symbol `
      + `FROM analysis_symbols WHERE analysis_id IN (${marks})`,
    ).run(...chunk as never[]);
    conn.query(
      `DELETE FROM analysis_symbols WHERE analysis_id IN (${marks})`,
    ).run(...chunk as never[]);
  }
  conn.query("DELETE FROM analyses WHERE game_id=? AND date<=?").run(gameId, cut);
  return ids.length;
}

/** 冷热分离：把已结束对局的旧分析搬进冷表。 */
export function archiveAnalyses(gameId: unknown, keepDays = 0): Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  if (g["status"] !== "finished") throw new StockError("只有已结束的对局才做冷热归档");
  const moved = archiveTx(conn, gid, Math.trunc(keepDays));
  return { moved, game_id: gid };
}

// ---------------------------------------------------------------- 报告导出

function fmtMoney(v: unknown, unit = "元"): string {
  return `${num(v).toFixed(2)} ${unit}`;
}

function fmtPct(v: unknown): string {
  const n = num(v);
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
}

function unitOf(g: Dict): string {
  return str(g["market"]) === "crypto" ? "USDT" : "元";
}

function renderMarkdown(state: Dict): string {
  const g = isDict(state["game"]) ? state["game"] : {};
  const unit = unitOf(g);
  const lines: string[] = [];
  const title = str(g["name"]) || str(g["id"]) || "模拟对局";
  lines.push(`# 模拟股市报告：${title}`, "");
  lines.push(`- 模拟日：${str(g["cursor_date"]) || "—"}`);
  lines.push(`- 市场：${unit === "USDT" ? "币市" : "A 股"}`);
  lines.push(`- 状态：${str(g["status"]) || "—"}`);
  const bm = isDict(g["benchmark"]) ? g["benchmark"] : null;
  if (bm) {
    lines.push(`- 基准：${str(bm["name"])} ${str(bm["symbol"])}（${fmtPct(bm["return_pct"])}）`);
  }
  const ms = isDict(state["market_state"]) ? state["market_state"] : null;
  if (ms) lines.push(`- 行情状态：${str(ms["state"]) || "—"}（${str(ms["hint"])}）`);
  lines.push("");

  const players = Array.isArray(state["players"]) ? state["players"] as Dict[] : [];
  if (players.length) {
    lines.push("## 参与者", "");
    lines.push("| 参与者 | 身份 | 现金 | 总资产 | 盈亏 | 收益率 | 持仓数 |");
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const p of players) {
      const pos = Array.isArray(p["positions"]) ? p["positions"] : [];
      lines.push(`| ${str(p["name"]) || str(p["id"])} | ${str(p["kind"])} | `
        + `${fmtMoney(p["cash"], unit)} | ${fmtMoney(p["equity"] ?? p["cash"], unit)} | `
        + `${fmtMoney(p["pnl"], unit)} | ${fmtPct(p["return_pct"])} | ${pos.length} |`);
    }
    lines.push("");
  }

  const holdings: Dict[] = [];
  for (const p of players) {
    for (const pos of (Array.isArray(p["positions"]) ? p["positions"] as Dict[] : [])) {
      holdings.push({
        player: str(p["name"]) || str(p["id"]),
        symbol: str(pos["symbol"]),
        name: str(pos["name"]) || str(pos["symbol"]),
        qty: num(pos["qty"]), available: num(pos["available_qty"]),
        avg_cost: num(pos["avg_cost"]), last: num(pos["last"]),
        pnl: num(pos["pnl"]), pnl_pct: num(pos["pnl_pct"]),
      });
    }
  }
  if (holdings.length) {
    lines.push("## 持仓", "");
    lines.push("| 参与者 | 标的 | 数量 | 可卖 | 成本 | 现价 | 浮动盈亏 | 盈亏率 |");
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const h of holdings) {
      lines.push(`| ${h.player} | ${h.symbol} ${h.name} | ${h.qty} | ${h.available} | `
        + `${fmtMoney(h.avg_cost, unit)} | ${fmtMoney(h.last, unit)} | `
        + `${fmtMoney(h.pnl, unit)} | ${fmtPct(h.pnl_pct)} |`);
    }
    lines.push("");
  }

  const trades = Array.isArray(state["trades"]) ? state["trades"] as Dict[] : [];
  if (trades.length) {
    lines.push(`## 成交记录（最近 ${trades.length} 笔）`, "");
    lines.push("| 日期 | 参与者 | 标的 | 方向 | 数量 | 价格 | 金额 | 费用 | 实现盈亏 |");
    lines.push("| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const t of trades) {
      lines.push(`| ${str(t["date"])} | ${str(t["player_id"])} | ${str(t["symbol"])} | `
        + `${t["side"] === "buy" ? "买入" : "卖出"} | ${num(t["qty"])} | `
        + `${fmtMoney(t["price"], unit)} | ${fmtMoney(t["amount"], unit)} | `
        + `${fmtMoney(t["fee"], unit)} | ${fmtMoney(t["realized_pnl"], unit)} |`);
    }
    lines.push("");
  }

  const risk = isDict(state["risk"]) ? state["risk"] : null;
  if (risk) {
    lines.push("## 风险指标", "");
    lines.push(`- 最大回撤：${num(risk["max_drawdown"]).toFixed(2)}%`);
    lines.push(`- 年化波动：${num(risk["annualized_volatility"]).toFixed(2)}%`);
    lines.push(`- 夏普：${num(risk["sharpe"]).toFixed(2)}`);
    lines.push(`- 胜率：${num(risk["win_rate"]).toFixed(2)}%`);
    lines.push(`- 盈亏比：${num(risk["profit_factor"]).toFixed(2)}`);
    lines.push(`- 超额收益：${fmtPct(risk["excess_return"])}`);
    lines.push("");
  }
  if (!players.length && !trades.length) {
    lines.push("_这一局还没有参与者的成交记录。_", "");
  }
  return lines.join("\n").replace(/\s+$/, "") + "\n";
}

function csvCell(v: unknown): string {
  if (v == null) return "";
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const CSV_COLUMNS = ["date", "player_id", "symbol", "side", "qty", "price",
  "amount", "fee", "realized_pnl"];

function renderCsv(trades: unknown): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const t of (Array.isArray(trades) ? trades as Dict[] : [])) {
    lines.push(CSV_COLUMNS.map((k) => csvCell(t[k])).join(","));
  }
  return lines.join("\n") + "\n";
}

/** 把一局导出成报告文本。 */
export function exportReport(gameId: unknown, fmtRaw = "markdown", playerId = "you"): Dict {
  initDb();
  const fmt = str(fmtRaw || "markdown").trim().toLowerCase();
  if (!["md", "markdown", "csv"].includes(fmt)) {
    throw new StockError(`不支持的报告格式：${fmtRaw}`);
  }
  const state = gameState(str(gameId));
  state["risk"] = riskMetrics(gameId, playerId);
  state["market_state"] = state["regime"];
  state["trades"] = tradesFor(str(gameId), playerId, undefined, undefined, undefined, 200);
  const text = fmt === "csv" ? renderCsv(state["trades"]) : renderMarkdown(state);
  const g = isDict(state) ? state : {};
  const gid = str(g["id"] || "game").replace(/\//g, "_");
  const day = str(g["cursor_date"]).replace(/-/g, "");
  const ext = fmt === "csv" ? "csv" : "md";
  return {
    text,
    filename: `report_${gid}${day ? `_${day}` : ""}.${ext}`,
    format: fmt,
  };
}
