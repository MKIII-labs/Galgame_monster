/**
 * 模拟股市的写侧：开局 / 加标的 / 下单撤单 / 推进撮合 / AI 决策 / 增量 patch。
 * 对齐 app/stock.py 的 create_game / add_symbol / place_order / cancel_order /
 * next_day / ai_decide / change_patch。
 */
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { getApiConf } from "../config.ts";
import { quickChat } from "../llm/quick.ts";
import { StockError } from "./errors.ts";
import {
  BENCHMARK_NAME, BENCHMARK_SYMBOL, CRYPTO_BENCHMARK, CRYPTO_BENCHMARK_NAME,
  CRYPTO_DEFAULT, CRYPTO_FEES, CRYPTO_QTY_DECIMALS, DEFAULT_FEES, MAX_AI, MAX_ORDERS_PER_DAY,
  MAX_SINGLE_POSITION, MAX_SYMBOLS, MIN_SYMBOLS, calcFee, isCrypto, isEtf, limitPct,
  lotSize, normalizeSymbol,
} from "./rules.ts";
import {
  benchmarkStats, game, getDb, initDb, insertAnalysis, isTradable, journalsMap,
  lastClose, nextDate, pendingBuyCost, pendingOrders, pendingQty, player,
  playersView, position, positions, recentTrades, regime, remaining, round,
  settlePredictions, snapshot, snapshotAll, symbols, symbolsView,
} from "./db.ts";
import {
  type Bar, fetchBenchmark, fetchDaily, fetchQuotes, dropPartialToday,
} from "./quotes.ts";
import { MAX_PENDING_DAYS, planFill } from "./matching.ts";
import { applyToPosition, normalizeAction, RESUME, SUSPEND } from "./corporate.ts";
import { gameState } from "./index.ts";

type Dict = Record<string, unknown>;

export const PERSONAS = [
  {
    id: "ai_value", name: "价值派老陈",
    style: "偏好估值合理、盈利稳定、现金流好的公司；愿意长期持有，换手低，"
      + "对短期波动不敏感，但对基本面恶化会果断减仓。",
  },
  {
    id: "ai_trend", name: "趋势派小夏",
    style: "顺势而为；关注均线多头排列、放量突破和趋势延续，趋势破坏就止损，"
      + "不抄底、不逆势加仓。",
  },
  {
    id: "ai_contrarian", name: "逆势派阿远",
    style: "寻找超跌和均值回归机会；分批买入、反弹卖出，严格控制单票仓位，"
      + "宁可错过也不追高。",
  },
];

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

function uid(prefix: string, bytes: number): string {
  return prefix + randomBytes(bytes).toString("hex");
}

function roundQty(symbol: string, qty: number): number {
  return isCrypto(symbol) ? round(qty, CRYPTO_QTY_DECIMALS) : qty;
}

function cleanBar(x: Dict): Bar {
  return {
    date: str(x["date"]).slice(0, 10),
    open: num(x["open"]), close: num(x["close"]), high: num(x["high"]),
    low: num(x["low"]), volume: num(x["volume"]), amount: num(x["amount"]),
  };
}

function bmOf(gameRow: Dict): string {
  return str(gameRow["benchmark"] || BENCHMARK_SYMBOL);
}

// ---------------------------------------------------------------- 开局

function normalizeSelected(symbolsRaw: unknown): string[] {
  const out: string[] = [];
  for (const item of Array.isArray(symbolsRaw) ? symbolsRaw : []) {
    const raw = isDict(item) ? item["symbol"] : item;
    let s: string;
    try {
      s = normalizeSymbol(raw);
    } catch {
      continue;
    }
    if (!out.includes(s)) out.push(s);
  }
  if (out.length < MIN_SYMBOLS) throw new StockError(`至少选择 ${MIN_SYMBOLS} 个标的`);
  if (out.length > MAX_SYMBOLS) throw new StockError(`最多选择 ${MAX_SYMBOLS} 个标的`);
  if (new Set(out.map((s) => isCrypto(s))).size > 1) {
    throw new StockError("同一局不能混选 A 股与币市");
  }
  return out;
}

function calendarFrom(
  benchmarkBars: Bar[], daysRaw: unknown, endDate = "", label = "沪深300",
): { start: string; end: string; days: number } {
  const bars = benchmarkBars.filter((b) => !endDate || b.date <= endDate);
  const dates = Array.from(new Set(bars.map((b) => b.date))).sort();
  if (dates.length < 3) throw new StockError(`${label}历史行情不足，暂时无法开局`);
  let days = Math.max(1, Math.min(Math.trunc(num(daysRaw, 20)), 60));
  let need = days + 1;
  if (dates.length < need) {
    days = Math.max(1, dates.length - 1);
    need = days + 1;
  }
  const window = dates.slice(-need);
  return { start: window[0], end: window[window.length - 1], days };
}

function fetchAllBars(
  syms: string[], count: number, barsBySymbol?: Record<string, unknown[]>,
): Promise<Record<string, Bar[]>> {
  return (async () => {
    const out: Record<string, Bar[]> = {};
    for (const s of syms) {
      const arr = barsBySymbol
        ? (barsBySymbol[s] ?? [])
        : await fetchDaily(s, count);
      const cleaned = (arr as unknown[])
        .filter((x): x is Dict => isDict(x) && Boolean(x["date"]))
        .map(cleanBar);
      cleaned.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      if (cleaned.length < 2) throw new StockError(`${s} 没有足够的日 K 数据`);
      out[s] = cleaned;
    }
    return out;
  })();
}

async function symbolNames(
  syms: string[], barsBySymbol?: Record<string, unknown[]>, names?: Record<string, string>,
): Promise<Record<string, string>> {
  if (names) {
    const out: Record<string, string> = {};
    for (const s of syms) out[s] = String(names[s] ?? s);
    return out;
  }
  if (barsBySymbol) {
    const out: Record<string, string> = {};
    for (const s of syms) out[s] = s;
    return out;
  }
  let quotes: Record<string, { name: string }> = {};
  try {
    quotes = await fetchQuotes(syms);
  } catch {
    quotes = {};
  }
  const out: Record<string, string> = {};
  for (const s of syms) out[s] = quotes[s]?.name || s;
  return out;
}

export interface CreateGameOptions {
  mode?: string;
  market?: string;
  symbols?: unknown;
  days?: number;
  aiCount?: number;
  initialCash?: number;
  name?: string;
  endDate?: string;
  barsBySymbol?: Record<string, unknown[]>;
  benchmarkBars?: unknown[];
  names?: Record<string, string>;
}

/** 开一局；barsBySymbol / benchmarkBars / names 是测试注入口。 */
export async function createGame(opts: CreateGameOptions = {}): Promise<Dict> {
  initDb();
  const mode = str(opts.mode) === "live" ? "live" : "replay";
  const marketRaw = str(opts.market).toLowerCase();
  const market = ["crypto", "coin", "币市", "币"].includes(marketRaw) ? "crypto" : "stock";
  let symbolsIn = opts.symbols;
  if (market === "crypto" && (!Array.isArray(symbolsIn) || !symbolsIn.length)) {
    symbolsIn = [...CRYPTO_DEFAULT];
  }
  const syms = normalizeSelected(symbolsIn);
  if (market === "crypto" && !syms.every(isCrypto)) {
    throw new StockError("币市只能选择 BTC / ETH / SOL");
  }
  if (market === "stock" && syms.some(isCrypto)) {
    throw new StockError("A 股盘不能加入币市标的");
  }
  const bmSymbol = market === "crypto" ? CRYPTO_BENCHMARK : BENCHMARK_SYMBOL;
  const bmName = market === "crypto" ? CRYPTO_BENCHMARK_NAME : BENCHMARK_NAME;
  const fees = market === "crypto" ? CRYPTO_FEES : DEFAULT_FEES;
  const aiCount = Math.max(0, Math.min(Math.trunc(num(opts.aiCount, 3)), MAX_AI));
  const cash0 = Math.max(100_000, Math.min(num(opts.initialCash, 1_000_000), 100_000_000));
  let days = Math.max(1, Math.min(Math.trunc(num(opts.days, 20)), 60));

  const namesMap = await symbolNames(syms, opts.barsBySymbol, opts.names);
  const count = mode === "replay" ? days + 140 : 160;
  let barsMap = await fetchAllBars(syms, count, opts.barsBySymbol);
  for (const s of Object.keys(barsMap)) {
    if (!isCrypto(s)) barsMap[s] = dropPartialToday(barsMap[s]);
  }
  let bm: Bar[];
  if (opts.benchmarkBars === undefined) {
    bm = await fetchBenchmark(count, true, bmSymbol);
  } else {
    bm = (opts.benchmarkBars as unknown[])
      .filter((x): x is Dict => isDict(x) && Boolean(x["date"]))
      .map(cleanBar);
  }
  bm.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (!isCrypto(bmSymbol)) bm = dropPartialToday(bm);

  let endDate = str(opts.endDate);
  let startDate: string;
  let cursor: string;
  if (mode === "live") {
    if (!bm.length) throw new StockError(`${bmName}没有可用行情`);
    cursor = bm[bm.length - 1].date;
    barsMap = Object.fromEntries(Object.entries(barsMap)
      .map(([s, arr]) => [s, arr.filter((b) => b.date <= cursor)]));
    bm = bm.filter((b) => b.date <= cursor);
    startDate = cursor;
  } else {
    const cal = calendarFrom(bm, days, endDate, bmName);
    startDate = cal.start;
    endDate = cal.end;
    days = cal.days;
    cursor = startDate;
    bm = bm.filter((b) => b.date <= endDate);
    barsMap = Object.fromEntries(Object.entries(barsMap)
      .map(([s, arr]) => [s, arr.filter((b) => b.date <= endDate)]));
  }
  for (const [s, arr] of Object.entries(barsMap)) {
    if (!arr.length) throw new StockError(`${s} 在所选区间内没有行情`);
  }
  if (!bm.length) throw new StockError(`所选区间内没有${bmName}行情`);

  const gameId = uid("st_", 6);
  let name = str(opts.name);
  if (!name) {
    const prefix = mode === "replay"
      ? (market === "crypto" ? "币市回放 " : "历史回放 ")
      : (market === "crypto" ? "币市实盘 " : "实时每日盘 ");
    name = prefix + cursor;
  }
  const now = Date.now() / 1000;
  const conn = getDb();
  const tx = conn.transaction(() => {
    conn.query(
      "INSERT INTO games(id,name,mode,market,status,created_at,start_date,end_date,"
      + "cursor_date,initial_cash,commission,min_commission,stamp_duty,transfer_fee,"
      + "slippage,benchmark) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(gameId, name.slice(0, 80), mode, market, "running", now, startDate, endDate,
      cursor, cash0, fees.commission, fees.min_commission, fees.stamp_duty,
      fees.transfer_fee, fees.slippage, bmSymbol);
    for (const s of syms) {
      const kind = isCrypto(s) ? "crypto" : (isEtf(s) ? "etf" : "stock");
      conn.query(
        "INSERT OR REPLACE INTO symbols(game_id,symbol,name,kind,tradable) VALUES(?,?,?,?,1)",
      ).run(gameId, s, namesMap[s] || s, kind);
    }
    if (!syms.includes(bmSymbol)) {
      conn.query(
        "INSERT OR REPLACE INTO symbols(game_id,symbol,name,kind,tradable) VALUES(?,?,?,?,0)",
      ).run(gameId, bmSymbol, bmName, "benchmark");
    }
    const insertBar = conn.query(
      "INSERT OR REPLACE INTO bars(game_id,symbol,date,open,high,low,close,volume,amount) "
      + "VALUES(?,?,?,?,?,?,?,?,?)",
    );
    for (const s of [...syms, bmSymbol]) {
      const arr = s === bmSymbol ? bm : barsMap[s];
      for (const b of arr) {
        insertBar.run(gameId, s, b.date, b.open, b.high, b.low, b.close, b.volume, b.amount);
      }
    }
    const rows: Array<[string, string, string, string, number]> = [
      ["you", "你", "human", "", cash0],
    ];
    for (const p of PERSONAS.slice(0, aiCount)) {
      rows.push([p.id, p.name, "ai", p.id, cash0]);
    }
    const insertPlayer = conn.query(
      "INSERT INTO players(id,game_id,name,kind,persona,cash,initial_cash,realized_pnl) "
      + "VALUES(?,?,?,?,?,?,?,0)",
    );
    for (const [pid, pname, kind, persona, cash] of rows) {
      insertPlayer.run(pid, gameId, pname, kind, persona, cash, cash);
    }
    for (const [pid] of rows) snapshot(conn, gameId, player(conn, gameId, pid) as Dict, cursor);
  });
  tx();
  return gameState(gameId);
}

/** 中途给已有对局加入一只标的。 */
export async function addSymbol(
  gameId: unknown, raw: unknown,
  barsBySymbol?: Record<string, unknown[]>, names?: Record<string, string>,
): Promise<Dict> {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  if (g["status"] !== "running") throw new StockError("这一局已经结束了");
  const s = normalizeSymbol(raw);
  const cryptoGame = str(g["market"] || "stock") === "crypto";
  if (cryptoGame && !isCrypto(s)) throw new StockError("币市对局只能加入 BTC / ETH / SOL");
  if (!cryptoGame && isCrypto(s)) throw new StockError("A 股对局不能加入币市标的");
  if (conn.query("SELECT 1 FROM symbols WHERE game_id=? AND symbol=?").get(gid, s)) {
    throw new StockError("这只标的已经在观察池里了");
  }
  const count = conn.query(
    "SELECT COUNT(*) AS n FROM symbols WHERE game_id=? AND tradable=1",
  ).get(gid) as Dict | null;
  if (Number(count?.["n"]) >= MAX_SYMBOLS) throw new StockError(`最多 ${MAX_SYMBOLS} 只标的`);

  let arr: Bar[];
  try {
    arr = (await fetchAllBars([s], 400, barsBySymbol))[s];
  } catch (e) {
    throw new StockError(`拿不到 ${s} 的行情：${(e as Error).message}`);
  }
  if (g["mode"] === "live") {
    arr = dropPartialToday(arr).filter((b) => b.date <= str(g["cursor_date"]));
  } else {
    const start = str(g["start_date"]);
    const end = str(g["end_date"] || "9999-12-31");
    arr = arr.filter((b) => b.date >= start && b.date <= end);
  }
  if (arr.length < 2) throw new StockError(`${s} 在本局区间内没有足够行情`);

  let name = names?.[s] ?? "";
  if (!name && !barsBySymbol) {
    try {
      name = (await fetchQuotes([s]))[s]?.name ?? "";
    } catch {
      name = "";
    }
  }
  name = name || s;
  const kind = isCrypto(s) ? "crypto" : (isEtf(s) ? "etf" : "stock");
  const tx = conn.transaction(() => {
    conn.query(
      "INSERT OR REPLACE INTO symbols(game_id,symbol,name,kind,tradable) VALUES(?,?,?,?,1)",
    ).run(gid, s, name, kind);
    const insertBar = conn.query(
      "INSERT OR REPLACE INTO bars(game_id,symbol,date,open,high,low,close,volume,amount) "
      + "VALUES(?,?,?,?,?,?,?,?,?)",
    );
    for (const b of arr) {
      insertBar.run(gid, s, b.date, b.open, b.high, b.low, b.close, b.volume, b.amount);
    }
  });
  tx();
  return { game: gameState(gid), symbol: s, name };
}

// ---------------------------------------------------------------- 下单 / 撤单

export function placeOrder(
  gameId: unknown, playerId = "you", symbolRaw: unknown = "", sideRaw = "buy",
  qtyRaw: unknown = 0, reason = "", limitPriceRaw: unknown = 0,
): Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  if (g["status"] !== "running") throw new StockError("这一局已经结束了");
  const p = player(conn, gid, playerId);
  const s = normalizeSymbol(symbolRaw);
  const crypto = isCrypto(s);
  if (!isTradable(conn, gid, s)) throw new StockError("这只标的不能交易");
  let qty: number;
  if (crypto) {
    qty = round(num(qtyRaw), CRYPTO_QTY_DECIMALS);
    if (!Number.isFinite(qty)) throw new StockError("数量必须是数字");
    if (qty <= 0) throw new StockError("数量必须大于 0");
  } else {
    qty = Math.trunc(num(qtyRaw));
    if (qty <= 0) throw new StockError("数量必须大于 0");
    if (qty % lotSize(s) !== 0) throw new StockError(`数量必须是 ${lotSize(s)} 的整数倍`);
  }
  const side = ["sell", "卖出", "s"].includes(str(sideRaw).toLowerCase()) ? "sell" : "buy";
  let lp = num(limitPriceRaw);
  if (lp < 0) throw new StockError("限价不能为负");
  if (lp > 0) {
    lp = crypto ? round(lp, CRYPTO_QTY_DECIMALS) : round(lp, 2);
    if (lp <= 0) throw new StockError("限价必须大于 0");
  }
  if (side === "sell") {
    const pos = position(conn, gid, playerId, s);
    const available = crypto
      ? (pos ? num(pos["qty"]) : 0)
      : (pos ? num(pos["available_qty"]) : 0);
    const pendingSell = pendingQty(conn, gid, playerId, s, "sell");
    if (available - pendingSell < qty - 1e-9) {
      throw new StockError(crypto ? "可卖数量不足" : "可卖数量不足（T+1：今天买入的份额明天才能卖）");
    }
  } else {
    const px = lastClose(conn, gid, s, str(g["cursor_date"]));
    if (px <= 0) throw new StockError("没有可用行情，暂时不能买入");
    const amount = (lp > 0 ? lp : px) * qty;
    const cost = amount + calcFee("buy", amount);
    const left = num(p["cash"]) - pendingBuyCost(conn, g, playerId);
    if (left + 1e-6 < cost) {
      const unit = crypto ? "USDT" : "元";
      throw new StockError(`现金不足：这笔预计需要 ${cost.toFixed(2)} ${unit}，可用约 ${Math.max(0, left).toFixed(2)} ${unit}`);
    }
    if (!crypto) {
      let cur = 0;
      let equity = num(p["cash"]);
      for (const pos of conn.query(
        "SELECT p.symbol, p.qty, "
        + "(SELECT b.close FROM bars b WHERE b.game_id=p.game_id AND b.symbol=p.symbol "
        + " AND b.date<=? ORDER BY b.date DESC LIMIT 1) AS last "
        + "FROM positions p WHERE p.game_id=? AND p.player_id=? AND p.qty>0",
      ).all(str(g["cursor_date"]), gid, playerId) as Dict[]) {
        const value = num(pos["qty"]) * num(pos["last"]);
        equity += value;
        if (pos["symbol"] === s) cur = value;
      }
      cur += px * pendingQty(conn, gid, playerId, s, "buy");
      if (equity > 0 && cur + amount > equity * MAX_SINGLE_POSITION + 1e-6) {
        throw new StockError(`单只标的不超过总资产的 ${Math.trunc(MAX_SINGLE_POSITION * 100)}%`);
      }
    }
  }
  const oid = uid("so_", 5);
  const now = Date.now() / 1000;
  const nm = conn.query(
    "SELECT name FROM symbols WHERE game_id=? AND symbol=?",
  ).get(gid, s) as Dict | null;
  conn.query(
    "INSERT INTO orders(id,game_id,player_id,created_date,symbol,side,qty,status,"
    + "reason,reject,fill_date,fill_price,fee,created_at,limit_price,"
    + "filled_qty,pending_days) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(oid, gid, playerId, str(g["cursor_date"]), s, side, qty, "pending",
    str(reason).slice(0, 200), "", "", 0, 0, now, lp, 0, 0);
  const out = conn.query("SELECT * FROM orders WHERE id=?").get(oid) as Dict;
  return { ...out, name: nm ? str(nm["name"]) : s };
}

export function cancelOrder(gameId: unknown, orderId: unknown, playerId = "you"): Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  game(conn, gid);
  const o = conn.query(
    "SELECT * FROM orders WHERE id=? AND game_id=?",
  ).get(str(orderId), gid) as Dict | null;
  if (!o || o["player_id"] !== playerId) throw new StockError("找不到这笔委托");
  if (o["status"] !== "pending") throw new StockError("这笔委托已经成交或已撤销");
  conn.query("DELETE FROM orders WHERE id=?").run(str(orderId));
  return { ok: true };
}

// ---------------------------------------------------------------- 推进 / 撮合

function reject(conn: Database, order: Dict, reason: string): void {
  conn.query("UPDATE orders SET status='rejected', reject=? WHERE id=?").run(
    reason.slice(0, 160), String(order["id"]),
  );
}

function executePending(conn: Database, g: Dict, date: string): void {
  const gid = str(g["id"]);
  conn.query("UPDATE positions SET available_qty=qty WHERE game_id=?").run(gid);
  const orders = conn.query(
    "SELECT * FROM orders WHERE game_id=? AND status='pending' ORDER BY created_at",
  ).all(gid) as Dict[];
  if (orders.length) {
    const bars = new Map<string, Dict>();
    for (const r of conn.query(
      "SELECT * FROM bars WHERE game_id=? AND date=?",
    ).all(gid, date) as Dict[]) {
      bars.set(str(r["symbol"]), r);
    }
    const prevs = new Map<string, number>();
    for (const r of conn.query(
      "SELECT b.symbol, b.close FROM bars b JOIN ("
      + " SELECT symbol, MAX(date) AS d FROM bars WHERE game_id=? AND date<? "
      + " GROUP BY symbol) m ON m.symbol=b.symbol AND m.d=b.date "
      + "WHERE b.game_id=?",
    ).all(gid, date, gid) as Dict[]) {
      prevs.set(str(r["symbol"]), num(r["close"]));
    }
    const names = new Map<string, string>();
    for (const r of conn.query(
      "SELECT symbol,name FROM symbols WHERE game_id=?",
    ).all(gid) as Dict[]) {
      names.set(str(r["symbol"]), str(r["name"]));
    }
    const playerRows = new Map<string, Dict>();
    for (const r of conn.query("SELECT * FROM players WHERE game_id=?").all(gid) as Dict[]) {
      playerRows.set(str(r["id"]), r);
    }
    const posMap = new Map<string, Dict>();
    for (const r of conn.query("SELECT * FROM positions WHERE game_id=?").all(gid) as Dict[]) {
      posMap.set(`${str(r["player_id"])}|${str(r["symbol"])}`, r);
    }
    const slippage = num(g["slippage"]);
    const fees = {
      commission: num(g["commission"]), min_commission: num(g["min_commission"]),
      stamp_duty: num(g["stamp_duty"]), transfer_fee: num(g["transfer_fee"]),
    };
    for (const o of orders) {
      const pid = str(o["player_id"]);
      const sym = str(o["symbol"]);
      const total = num(o["qty"]);
      const done = num(o["filled_qty"]);
      const remain = total - done;
      if (remain <= 1e-9) {
        conn.query("UPDATE orders SET status='filled' WHERE id=?").run(String(o["id"]));
        continue;
      }
      const plan = planFill({
        side: str(o["side"]), qty: remain, bar: bars.get(sym),
        prevClose: prevs.get(sym) ?? 0,
        limit: limitPct(sym, names.get(sym) ?? ""),
        limitPrice: num(o["limit_price"]), slippage,
        pendingDays: Math.trunc(num(o["pending_days"])), symbol: sym,
      });
      if (plan.reason) {
        reject(conn, o, plan.reason);
        continue;
      }
      if (!(plan.qty > 0)) {
        const days = Math.trunc(num(o["pending_days"])) + 1;
        if (days >= MAX_PENDING_DAYS) {
          reject(conn, o, `挂单超过 ${MAX_PENDING_DAYS} 个交易日未成交，已自动撤销`);
        } else {
          conn.query("UPDATE orders SET pending_days=? WHERE id=?").run(days, String(o["id"]));
        }
        continue;
      }
      const qty = plan.qty;
      const px = plan.price;
      const amount = px * qty;
      const fee = calcFee(str(o["side"]), amount, fees);
      const p = playerRows.get(pid) ?? player(conn, gid, pid);
      const pos = posMap.get(`${pid}|${sym}`);
      let realized = 0;
      if (o["side"] === "buy") {
        const cost = amount + fee;
        if (num(p["cash"]) + 1e-6 < cost) {
          reject(conn, o, "现金不足");
          continue;
        }
        const oldQty = pos ? num(pos["qty"]) : 0;
        const oldAvg = pos ? num(pos["avg_cost"]) : 0;
        const newQty = roundQty(sym, oldQty + qty);
        const newAvg = newQty ? (oldQty * oldAvg + amount + fee) / newQty : 0;
        p["cash"] = num(p["cash"]) - cost;
        conn.query(
          "UPDATE players SET cash=cash-? WHERE game_id=? AND id=?",
        ).run(cost, gid, pid);
        const avail = isCrypto(sym) ? newQty : (pos ? num(pos["available_qty"]) : 0);
        posMap.set(`${pid}|${sym}`, {
          player_id: pid, symbol: sym, qty: newQty, available_qty: avail, avg_cost: newAvg,
        });
        conn.query(
          "INSERT OR REPLACE INTO positions(game_id,player_id,symbol,qty,"
          + "available_qty,avg_cost) VALUES(?,?,?,?,?,?)",
        ).run(gid, pid, sym, newQty, avail, newAvg);
      } else {
        if (!pos || num(pos["available_qty"]) + 1e-9 < qty) {
          reject(conn, o, "可卖数量不足");
          continue;
        }
        const proceeds = amount - fee;
        const avg = num(pos["avg_cost"]);
        realized = (px - avg) * qty - fee;
        const left = roundQty(sym, num(pos["qty"]) - qty);
        p["cash"] = num(p["cash"]) + proceeds;
        p["realized_pnl"] = num(p["realized_pnl"]) + realized;
        conn.query(
          "UPDATE players SET cash=cash+?, realized_pnl=realized_pnl+? "
          + "WHERE game_id=? AND id=?",
        ).run(proceeds, realized, gid, pid);
        if (left > 0) {
          pos["qty"] = left;
          pos["available_qty"] = num(pos["available_qty"]) - qty;
          conn.query(
            "UPDATE positions SET qty=?, available_qty=available_qty-? "
            + "WHERE game_id=? AND player_id=? AND symbol=?",
          ).run(left, qty, gid, pid, sym);
        } else {
          posMap.delete(`${pid}|${sym}`);
          conn.query(
            "DELETE FROM positions WHERE game_id=? AND player_id=? AND symbol=?",
          ).run(gid, pid, sym);
        }
      }
      const doneNow = done + qty;
      const filled = doneNow >= total - 1e-9;
      conn.query(
        "UPDATE orders SET status=?, fill_date=?, fill_price=?, fee=?, "
        + "filled_qty=? WHERE id=?",
      ).run(filled ? "filled" : "pending", date, px, fee, doneNow, String(o["id"]));
      conn.query(
        "INSERT INTO trades(id,game_id,player_id,symbol,side,date,qty,price,fee,"
        + "amount,realized_pnl,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(uid("tr_", 5), gid, pid, sym, str(o["side"]), date, qty, px, fee,
        amount, realized, Date.now() / 1000);
    }
  }
  snapshotAll(conn, gid, date);
}

function updateBarsLive(
  conn: Database, g: Dict, syms: Dict[], nextDateValue: string,
  barsBySymbol: Record<string, unknown[]> | undefined, benchmarkBars: Bar[],
): void {
  const gid = str(g["id"]);
  const benchmark = bmOf(g);
  const bm = benchmarkBars.filter((b) => b["date"] && b.date <= nextDateValue);
  const insertBar = conn.query(
    "INSERT OR REPLACE INTO bars(game_id,symbol,date,open,high,low,close,volume,amount) "
    + "VALUES(?,?,?,?,?,?,?,?,?)",
  );
  for (const b of bm) {
    insertBar.run(gid, benchmark, b.date, b.open, b.high, b.low, b.close, b.volume, b.amount);
  }
  for (const s of syms) {
    const sym = str(s["symbol"]);
    const arr = barsBySymbol ? (barsBySymbol[sym] ?? []) : [];
    for (const x of arr) {
      if (!isDict(x) || !x["date"] || str(x["date"]) > nextDateValue) continue;
      insertBar.run(gid, sym, str(x["date"]), num(x["open"]), num(x["high"]),
        num(x["low"]), num(x["close"]), num(x["volume"]), num(x["amount"]));
    }
  }
}

/** 推进一个交易日：开盘撮合 → 收盘估值。 */
export async function nextDayAsync(
  gameId: unknown, barsBySymbol?: Record<string, unknown[]>, benchmarkBars?: unknown[],
): Promise<Dict> {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  if (g["status"] !== "running") throw new StockError("这一局已经结束了");
  const cursor = str(g["cursor_date"]);
  let nxt = "";
  if (g["mode"] === "live") {
    let barsBm: Bar[];
    if (benchmarkBars === undefined) {
      barsBm = await fetchBenchmark(80, true, bmOf(g));
    } else {
      barsBm = (benchmarkBars as unknown[]).filter(isDict).map(cleanBar);
    }
    barsBm.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (!isCrypto(bmOf(g))) barsBm = dropPartialToday(barsBm);
    const dates = Array.from(new Set(barsBm.map((b) => b.date).filter((d) => d > cursor))).sort();
    if (!dates.length) {
      return {
        no_new_day: true,
        message: isCrypto(bmOf(g))
          ? "还没有新的收盘数据；币市每天 08:00（北京时间）收一根日线。"
          : "还没有新的收盘数据；A 股收盘后（约 15:05）再试。",
        game: gameState(gid),
      };
    }
    nxt = dates[0];
    updateBarsLive(conn, g, symbols(conn, gid, true), nxt, barsBySymbol, barsBm);
  } else {
    nxt = nextDate(conn, g);
    if (!nxt) {
      conn.query("UPDATE games SET status='finished' WHERE id=?").run(gid);
      return { finished: true, game: gameState(gid) };
    }
  }
  const tx = conn.transaction(() => {
    executePending(conn, g, nxt);
    conn.query("UPDATE games SET cursor_date=? WHERE id=?").run(nxt, gid);
    settlePredictions(conn, gid, nxt);
    if (g["mode"] === "replay") {
      const rest = conn.query(
        "SELECT MIN(date) AS d FROM bars WHERE game_id=? AND symbol=? "
        + "AND date>? AND date<=?",
      ).get(gid, bmOf(g), nxt, str(g["end_date"] || "9999-12-31")) as Dict | null;
      if (!rest || !rest["d"]) {
        conn.query("UPDATE games SET status='finished' WHERE id=?").run(gid);
      }
    }
  });
  tx();
  return { game: gameState(gid) };
}

// ---------------------------------------------------------------- 增量 patch

export function changePatch(gameId: unknown, scopeRaw = "all", playerId = ""): Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  const cursor = str(g["cursor_date"]);
  const scope = str(scopeRaw || "all").toLowerCase();
  const patch: Dict = {
    id: gid, scope, cursor_date: cursor, status: g["status"],
    next_date: nextDate(conn, g), remaining_days: remaining(conn, g),
    regime: regime(conn, gid, cursor),
  };
  const needAll = scope !== "orders" && scope !== "ai";
  const pviews = playersView(conn, gid, cursor);
  const aiPlayers = pviews.filter((p) => p["kind"] === "ai");
  const human = pviews.find((p) => p["kind"] === "human");
  if (scope === "ai" && playerId) {
    patch["players"] = pviews.filter((p) => p["id"] === playerId);
    patch["journals"] = journalsMap(conn, gid, cursor, 5);
  } else if (scope === "orders") {
    patch["players"] = pviews.filter((p) => p["kind"] === "human");
    patch["pending_orders"] = human ? pendingOrders(conn, gid, str(human["id"])) : [];
  } else {
    patch["players"] = pviews;
    patch["leaderboard"] = [...pviews].sort((a, b) => num(b["equity"]) - num(a["equity"]));
    patch["symbols"] = symbolsView(conn, gid, cursor);
    patch["pending_orders"] = human ? pendingOrders(conn, gid, str(human["id"])) : [];
    patch["trades"] = human ? recentTrades(conn, gid, str(human["id"]), 20) : [];
    patch["journals"] = journalsMap(conn, gid, cursor, 5);
    patch["benchmark"] = benchmarkStats(conn, g, cursor);
  }
  if (needAll || scope === "ai") {
    patch["ai_ready"] = aiPlayers.every((p) => p["decided"]);
    patch["ai_count"] = aiPlayers.length;
  }
  return patch;
}

/** 把一条公司行为落到某一局：调持仓、进现金、记录流水。
 *
 * `_playerId` 仅为兼容 Python 签名保留：公司行为作用于该标的所有持仓。
 */
export function applyCorporateAction(
  gameId: unknown, symbolRaw: unknown, actionRaw: unknown, _playerId = "you",
): Dict {
  initDb();
  const conn = getDb();
  const gid = str(gameId);
  const g = game(conn, gid);
  if (g["status"] !== "running") throw new StockError("这一局已经结束了");
  const s = normalizeSymbol(symbolRaw);
  if (!isTradable(conn, gid, s)) throw new StockError("这只标的不能交易");
  const act = normalizeAction(actionRaw, s);
  const kind = str(act["kind"]);
  act["ex_date"] = str(act["ex_date"]) || str(g["cursor_date"]);
  if (kind === SUSPEND || kind === RESUME) {
    return { kind, symbol: s, players: 0, cash_total: 0 };
  }
  let affected = 0;
  let cashTotal = 0;
  const tx = conn.transaction(() => {
    for (const pos of conn.query(
      "SELECT * FROM positions WHERE game_id=? AND symbol=? AND qty>0",
    ).all(gid, s) as Dict[]) {
      const res = applyToPosition(pos["qty"], pos["avg_cost"], act);
      if (res.qty <= 0) {
        conn.query(
          "DELETE FROM positions WHERE game_id=? AND player_id=? AND symbol=?",
        ).run(gid, String(pos["player_id"]), s);
      } else {
        // 送转新增股份同样受 T+1 约束：可卖不超过原可卖
        const avail = Math.min(num(pos["available_qty"]), res.qty);
        conn.query(
          "UPDATE positions SET qty=?, available_qty=?, avg_cost=? "
          + "WHERE game_id=? AND player_id=? AND symbol=?",
        ).run(res.qty, avail, res.avg_cost, gid, String(pos["player_id"]), s);
      }
      if (res.cash > 0) {
        conn.query(
          "UPDATE players SET cash=cash+? WHERE game_id=? AND id=?",
        ).run(res.cash, gid, String(pos["player_id"]));
        cashTotal += res.cash;
      }
      affected += 1;
    }
    conn.query(
      "INSERT INTO corporate_actions(id,game_id,symbol,date,kind,per_share,ratio,"
      + "created_at) VALUES(?,?,?,?,?,?,?,?)",
    ).run(uid("ca_", 5), gid, s, str(act["ex_date"]), kind,
      num(act["per_share"]), num(act["ratio"]) || 1, Date.now() / 1000);
  });
  tx();
  return {
    kind, symbol: s, players: affected, cash_total: round(cashTotal, 2),
  };
}

// ---------------------------------------------------------------- AI 决策

function fmt(v: unknown, n = 2): string {
  const x = Number(v);
  return Number.isFinite(x) ? x.toFixed(n) : "0.00";
}

const IND_CACHE = new Map<string, { date: string; items: Map<string, string> }>();
const IND_CACHE_MAX = 16;

function indicatorText(conn: Database, g: Dict, symbol: string): string {
  const rows = (conn.query(
    "SELECT date,close,volume FROM bars WHERE game_id=? AND symbol=? AND date<=? "
    + "ORDER BY date DESC LIMIT 60",
  ).all(str(g["id"]), symbol, str(g["cursor_date"])) as Dict[]).reverse();
  const closes = rows.map((r) => num(r["close"]));
  const vols = rows.map((r) => num(r["volume"]));
  if (!closes.length) return "无行情";
  const last = closes[closes.length - 1];
  const ma = (n: number): number => closes.slice(-n).reduce((a, b) => a + b, 0) / Math.min(n, closes.length);
  const ret20 = closes.length >= 21 && closes[closes.length - 21]
    ? (last / closes[closes.length - 21] - 1) * 100 : 0;
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 21); i < closes.length; i += 1) {
    if (closes[i - 1]) rets.push(closes[i] / closes[i - 1] - 1);
  }
  let vol20 = 0;
  if (rets.length >= 2) {
    const m = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol20 = Math.sqrt(rets.reduce((a, r) => a + (r - m) ** 2, 0) / rets.length) * 100;
  }
  let volRatio = 0;
  if (vols.length >= 21) {
    const base = vols.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
    if (base > 0) volRatio = vols[vols.length - 1] / base;
  }
  const sign = ret20 >= 0 ? "+" : "";
  return `收盘 ${fmt(last, 3)}｜20日 ${sign}${ret20.toFixed(2)}%｜MA5 ${fmt(ma(5), 2)}`
    + `｜MA20 ${fmt(ma(20), 2)}｜20日波动 ${vol20.toFixed(2)}%｜量比 ${volRatio.toFixed(2)}`;
}

function indicatorCached(conn: Database, g: Dict, symbol: string): string {
  const gid = str(g["id"]);
  const date = str(g["cursor_date"]);
  let ent = IND_CACHE.get(gid);
  if (!ent || ent.date !== date) {
    if (IND_CACHE.size >= IND_CACHE_MAX) {
      const first = IND_CACHE.keys().next();
      if (!first.done) IND_CACHE.delete(first.value);
    }
    ent = { date, items: new Map() };
    IND_CACHE.set(gid, ent);
  }
  if (!ent.items.has(symbol)) ent.items.set(symbol, indicatorText(conn, g, symbol));
  return ent.items.get(symbol) as string;
}

function buildAiPrompt(conn: Database, g: Dict, p: Dict): string {
  const gid = str(g["id"]);
  const syms = symbols(conn, gid, true);
  const cursor = str(g["cursor_date"]);
  const cash = num(p["cash"]);
  let mv = 0;
  const posLines: string[] = [];
  for (const pos of positions(conn, gid, str(p["id"]))) {
    const last = lastClose(conn, gid, str(pos["symbol"]), cursor);
    const value = num(pos["qty"]) * last;
    mv += value;
    const nm = conn.query(
      "SELECT name FROM symbols WHERE game_id=? AND symbol=?",
    ).get(gid, String(pos["symbol"])) as Dict | null;
    posLines.push(`- ${str(pos["symbol"])} ${nm ? str(nm["name"]) : str(pos["symbol"])} `
      + `${num(pos["qty"])} ${isCrypto(str(pos["symbol"])) ? "枚" : "股"}`
      + `｜成本 ${fmt(pos["avg_cost"], 3)}｜现价 ${fmt(last, 3)}｜市值 ${fmt(value, 2)}`);
  }
  const equity = cash + mv;
  const journalRows = conn.query(
    "SELECT date,text FROM journals WHERE game_id=? AND player_id=? "
    + "ORDER BY date DESC LIMIT 5",
  ).all(gid, String(p["id"])) as Dict[];
  const journal = journalRows.map((r) => `- ${str(r["date"])}：${str(r["text"])}`).join("\n") || "（还没有）";
  const watch = syms.map((s) => `- ${str(s["symbol"])} ${str(s["name"])}：${indicatorCached(conn, g, str(s["symbol"]))}`);
  const persona = PERSONAS.find((x) => x.id === p["persona"]);
  const style = persona ? persona.style : "稳健、分散、控制回撤。";
  const crypto = str(g["market"] || "stock") === "crypto";
  const unit = crypto ? "USDT" : "元";
  const rules = crypto
    ? "1. 只能买卖观察池里的标的；不能做空、不能加杠杆、不能买观察池外的币。\n"
      + "2. 数量按币计价，最小 0.000001；卖出不能超过持仓（7×24，无 T+1）。\n"
      + "3. 不设单币仓位上限，但不要一次把现金打光。\n"
      + "4. 订单在下一交易日开盘成交，按开盘价加滑点；币市没有涨跌停。\n"
      + "5. 每天最多 5 笔订单；没有把握就空仓观望。\n\n"
    : "1. 只能买卖观察池里的标的；不能做空、不能加杠杆、不能买观察池外的股票。\n"
      + "2. 买入必须是 100 股整数倍；卖出不能超过可卖数量（T+1，今天买的明天才能卖）。\n"
      + "3. 单只标的市值不超过总资产的 35%%。\n"
      + "4. 订单在下一交易日开盘成交，按开盘价加滑点；涨停买不进、跌停卖不出。\n"
      + "5. 每天最多 5 笔订单；没有把握就空仓观望。\n\n";
  const example = crypto ? "BTCUSDT" : "sh600519";
  const exampleQty = crypto ? "0.01" : "100";
  return `你正在参加一场${crypto ? "币市" : "A 股"}模拟盘，扮演「${str(p["name"])}」。\n`
    + `你的风格：${style}\n\n`
    + `当前模拟日：${cursor}（你只能使用这一天及以前的数据，绝不能假设未来）\n`
    + `账户：现金 ${fmt(cash)} ${unit}｜持仓市值 ${fmt(mv)} ${unit}｜总资产 ${fmt(equity)} ${unit}\n`
    + `持仓：\n${posLines.length ? posLines.join("\n") : "（空仓）"}\n\n`
    + `观察池（均线、涨跌幅、波动率都按截至今日收盘计算）：\n${watch.join("\n")}\n\n`
    + `你最近的复盘：\n${journal}\n\n`
    + `交易规则：\n${rules}`
    + "请只输出一个 JSON 对象，不要任何解释或 Markdown：\n"
    + `{"analysis":{"kind":"个股","symbols":["${example}"],`
    + '"keywords":["放量","突破"],"text":"三五句分析：看到了什么、依据是什么、风险在哪"},'
    + `"orders":[{"symbol":"${example}","side":"buy","qty":${exampleQty},"reason":"一句话理由"}],`
    + '"journal":"一句话复盘"}\n'
    + "analysis.kind 只能是：大盘 / 个股 / 持仓 / 风险 / 机会 / 复盘 之一；"
    + "analysis.symbols 只能是观察池里的代码；keywords 给 2~4 个词。\n"
    + "不交易就把 orders 写成空数组。";
}

/** 从模型回复里提取第一个合法 JSON 对象（允许前后有解释文字）。 */
export function extractJson(text: unknown): Dict | null {
  const s = str(text);
  let start = s.indexOf("{");
  while (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const obj = JSON.parse(s.slice(start, i + 1)) as unknown;
            if (isDict(obj)) return obj;
          } catch {
            /* 继续找下一个 { */
          }
          break;
        }
      }
    }
    start = s.indexOf("{", start + 1);
  }
  return null;
}

async function callAi(prompt: string): Promise<string> {
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey.trim()) {
    throw new StockError("尚未配置聊天 API 密钥，AI 无法决策（设置 → 接入与密钥）");
  }
  const messages: Dict[] = [
    { role: "system", content: "你是模拟盘交易员。只输出合法 JSON，不输出解释。" },
    { role: "user", content: prompt },
  ];
  let text = await quickChat({
    apiKey, apiUrl, apiModel, messages, maxTokens: 700, source: "stock",
  });
  if (!extractJson(text)) {
    const messages2 = messages.concat([
      { role: "assistant", content: text.slice(0, 1500) },
      {
        role: "user",
        content: "上面的内容不是合法 JSON。请只输出一个 JSON 对象，"
          + "格式为 {\"orders\":[...],\"journal\":\"...\"}，不要任何其他文字。",
      },
    ]);
    text = await quickChat({
      apiKey, apiUrl, apiModel, messages: messages2, maxTokens: 700, source: "stock",
    });
  }
  return text;
}

function normalizeSide(v: unknown): string {
  const x = str(v).trim().toLowerCase();
  if (["sell", "s", "卖出", "卖"].includes(x)) return "sell";
  if (["buy", "b", "买入", "买"].includes(x)) return "buy";
  return "";
}

function validateAiOrders(
  conn: Database, g: Dict, p: Dict, parsed: Dict,
): { accepted: Dict[]; rejected: Dict[] } {
  const gid = str(g["id"]);
  const cursor = str(g["cursor_date"]);
  const accepted: Dict[] = [];
  const rejected: Dict[] = [];
  let orders = Array.isArray(parsed["orders"]) ? parsed["orders"] as unknown[] : [];
  const me = player(conn, gid, str(p["id"]));
  let cashLeft = num(me["cash"]) - pendingBuyCost(conn, g, str(p["id"]));
  let equity = num(me["cash"]);
  const posValue: Record<string, number> = {};
  for (const pos of positions(conn, gid, str(p["id"]))) {
    const v = num(pos["qty"]) * lastClose(conn, gid, str(pos["symbol"]), cursor);
    posValue[str(pos["symbol"])] = v;
    equity += v;
  }
  const pendingSell: Record<string, number> = {};
  for (const o of pendingOrders(conn, gid, str(p["id"]))) {
    if (o["side"] === "sell") {
      const sym = str(o["symbol"]);
      pendingSell[sym] = (pendingSell[sym] ?? 0) + num(o["qty"]);
    }
  }
  orders = orders.slice(0, MAX_ORDERS_PER_DAY * 2);
  for (const item of orders) {
    if (accepted.length >= MAX_ORDERS_PER_DAY) {
      rejected.push({
        symbol: "", side: "", qty: 0, reason: `单日最多 ${MAX_ORDERS_PER_DAY} 笔订单`,
      });
      break;
    }
    if (!isDict(item)) {
      rejected.push({ symbol: "", side: "", qty: 0, reason: "订单格式不对" });
      continue;
    }
    const rawSym = item["symbol"] ?? item["code"] ?? "";
    const side = normalizeSide(item["side"]);
    let s: string;
    try {
      s = normalizeSymbol(rawSym);
    } catch (e) {
      rejected.push({ symbol: str(rawSym), side, qty: 0, reason: (e as Error).message });
      continue;
    }
    let qty = num(item["qty"]);
    if (isCrypto(s)) qty = round(qty, CRYPTO_QTY_DECIMALS);
    const reason = str(item["reason"]).slice(0, 160);
    if (!isTradable(conn, gid, s)) {
      rejected.push({ symbol: s, side, qty, reason: "不在本局观察池" });
      continue;
    }
    if (side !== "buy" && side !== "sell") {
      rejected.push({ symbol: s, side, qty, reason: "买卖方向不合法" });
      continue;
    }
    if (qty <= 0 || (lotSize(s) && qty % lotSize(s) !== 0)) {
      rejected.push({
        symbol: s, side, qty,
        reason: lotSize(s) ? `数量必须是 ${lotSize(s)} 的整数倍` : "数量必须大于 0",
      });
      continue;
    }
    const px = lastClose(conn, gid, s, cursor);
    if (px <= 0) {
      rejected.push({ symbol: s, side, qty, reason: "没有可用行情" });
      continue;
    }
    const amount = px * qty;
    const crypto = isCrypto(s);
    if (side === "buy") {
      if (!crypto && equity > 0
        && (posValue[s] ?? 0) + amount > equity * MAX_SINGLE_POSITION + 1e-6) {
        rejected.push({ symbol: s, side, qty, reason: "超过单票 35% 仓位上限" });
        continue;
      }
      const cost = amount + calcFee("buy", amount);
      if (cashLeft + 1e-6 < cost) {
        rejected.push({ symbol: s, side, qty, reason: "现金不足" });
        continue;
      }
      cashLeft -= cost;
      posValue[s] = (posValue[s] ?? 0) + amount;
    } else {
      const pos = position(conn, gid, str(p["id"]), s);
      const avail = crypto ? (pos ? num(pos["qty"]) : 0) : (pos ? num(pos["available_qty"]) : 0);
      if (avail - (pendingSell[s] ?? 0) < qty - 1e-9) {
        rejected.push({
          symbol: s, side, qty, reason: crypto ? "可卖数量不足" : "可卖数量不足（T+1）",
        });
        continue;
      }
      pendingSell[s] = (pendingSell[s] ?? 0) + qty;
    }
    const oid = uid("so_", 5);
    conn.query(
      "INSERT INTO orders(id,game_id,player_id,created_date,symbol,side,qty,status,"
      + "reason,reject,fill_date,fill_price,fee,created_at) "
      + "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(oid, gid, str(p["id"]), cursor, s, side, qty, "pending", reason, "",
      "", 0, 0, Date.now() / 1000);
    accepted.push({ id: oid, symbol: s, side, qty, reason });
  }
  return { accepted, rejected };
}

function aiResult(conn: Database, g: Dict, p: Dict): Dict {
  const cursor = str(g["cursor_date"]);
  const rows = conn.query(
    "SELECT o.*, s.name FROM orders o LEFT JOIN symbols s "
    + "ON s.game_id=o.game_id AND s.symbol=o.symbol "
    + "WHERE o.game_id=? AND o.player_id=? AND o.created_date=? AND o.status='pending'",
  ).all(str(g["id"]), String(p["id"]), cursor) as Dict[];
  const journal = conn.query(
    "SELECT text FROM journals WHERE game_id=? AND player_id=? AND date=?",
  ).get(str(g["id"]), String(p["id"]), cursor) as Dict | null;
  const analysis = conn.query(
    "SELECT id,player_id,date,kind,text,keywords,created_at FROM analyses "
    + "WHERE game_id=? AND player_id=? AND date=? ORDER BY created_at DESC LIMIT 1",
  ).get(str(g["id"]), String(p["id"]), cursor) as Dict | null;
  if (analysis) {
    const syms = conn.query(
      "SELECT symbol FROM analysis_symbols WHERE analysis_id=?",
    ).all(String(analysis["id"])) as Dict[];
    analysis["symbols"] = syms.map((r) => r["symbol"]);
  }
  return {
    accepted: rows, rejected: [],
    journal: journal ? str(journal["text"]) : "",
    analysis: analysis ?? null, reused: true,
  };
}

function journalExists(conn: Database, gid: string, playerId: string, date: string): boolean {
  return Boolean(conn.query(
    "SELECT 1 FROM journals WHERE game_id=? AND player_id=? AND date=?",
  ).get(gid, playerId, date));
}

function ordersExist(conn: Database, gid: string, playerId: string, date: string): boolean {
  return Boolean(conn.query(
    "SELECT 1 FROM orders WHERE game_id=? AND player_id=? AND created_date=? LIMIT 1",
  ).get(gid, playerId, date));
}

const AI_BUSY = new Set<string>();

/** 让一个 AI 参与者对当前模拟日做决策；已决策则幂等返回。 */
export async function aiDecide(gameId: unknown, playerId: unknown): Promise<Dict> {
  initDb();
  const gid = str(gameId);
  const pid = str(playerId);
  const key = `${gid}:${pid}`;
  const conn = getDb();
  const g = game(conn, gid);
  if (g["status"] !== "running") throw new StockError("这一局已经结束了");
  const p = player(conn, gid, pid);
  if (p["kind"] !== "ai") throw new StockError("只有 AI 参与者需要自动决策");
  const cursor = str(g["cursor_date"]);
  if (journalExists(conn, gid, pid, cursor)) return aiResult(conn, g, p);
  if (ordersExist(conn, gid, pid, cursor)) {
    conn.query(
      "INSERT OR REPLACE INTO journals(game_id,player_id,date,text,created_at) "
      + "VALUES(?,?,?,?,?)",
    ).run(gid, pid, cursor, "（本轮已下单）", Date.now() / 1000);
    return aiResult(conn, g, p);
  }
  if (AI_BUSY.has(key)) throw new StockError("这个 AI 正在决策，请稍候");
  AI_BUSY.add(key);
  let parsed: Dict | null;
  try {
    const prompt = buildAiPrompt(conn, g, p);
    const text = await callAi(prompt);
    parsed = extractJson(text);
    if (!parsed) throw new StockError("AI 没有返回可解析的订单 JSON，请重试");
  } finally {
    AI_BUSY.delete(key);
  }
  const g2 = game(conn, gid);
  if (str(g2["cursor_date"]) !== cursor) {
    throw new StockError("模拟日已经推进，本次 AI 决策作废，请重新决策");
  }
  if (journalExists(conn, gid, pid, cursor)) {
    return aiResult(conn, g2, player(conn, gid, pid));
  }
  const tx = conn.transaction(() => {
    const { accepted, rejected } = validateAiOrders(conn, g2, p, parsed as Dict);
    let journal = str((parsed as Dict)["journal"]).trim().slice(0, 500);
    if (!journal) journal = accepted.length ? `已提交 ${accepted.length} 笔订单` : "观望";
    conn.query(
      "INSERT OR REPLACE INTO journals(game_id,player_id,date,text,created_at) "
      + "VALUES(?,?,?,?,?)",
    ).run(gid, pid, cursor, journal, Date.now() / 1000);
    const rawAnalysis = (parsed as Dict)["analysis"];
    const parsedAnalysis = isDict(rawAnalysis) ? rawAnalysis : {};
    const analysisText = str(parsedAnalysis["text"] || journal).trim().slice(0, 2000);
    const analysisKind = parsedAnalysis["kind"] || (accepted.length ? "持仓" : "复盘");
    const analysisSymbols = parsedAnalysis["symbols"]
      || accepted.map((a) => a["symbol"]);
    const analysis = insertAnalysis(
      conn, gid, pid, cursor, analysisKind, analysisText,
      parsedAnalysis["keywords"] || [], analysisSymbols,
    );
    return { accepted, rejected, journal, analysis };
  });
  const out = tx();
  return { ...out, reused: false };
}
