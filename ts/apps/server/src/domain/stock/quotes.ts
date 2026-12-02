/**
 * 行情读取：腾讯为主、东财日 K 兜底、Binance 币市。
 * 对齐 app/stockkit/quotes.py：只做读数，网络异常统一转 StockError，进程内 TTL 缓存。
 */
import iconv from "iconv-lite";
import { StockError } from "./errors.ts";
import {
  BENCHMARK_SYMBOL, CRYPTO_SYMBOLS, MARKET_CLOSE_MIN,
  isCrypto, normalizeSymbol, symbolCode,
} from "./rules.ts";

const TENCENT_QUOTE = "https://qt.gtimg.cn/q=";
const TENCENT_KLINE = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get";
const TENCENT_SEARCH = "https://smartbox.gtimg.cn/s3/";
const EASTMONEY_KLINE = "https://push2his.eastmoney.com/api/qt/stock/kline/get";
const BINANCE_KLINES = "https://api.binance.com/api/v3/klines";
const BINANCE_TICKER = "https://api.binance.com/api/v3/ticker/24hr";
const HTTP_TIMEOUT_MS = 15_000;
const USER_AGENT = "Galgame_monster/1.0 (local stock simulation)";
const BARS_TTL = 300;
const QUOTE_TTL = 5;

type Dict = Record<string, unknown>;

export interface Bar {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
}

export interface Quote {
  symbol: string;
  code: string;
  name: string;
  price: number;
  prev_close: number;
  open: number;
  volume: number;
  time: string;
  change: number;
  change_pct: number;
  high: number;
  low: number;
}

const BARS_CACHE = new Map<string, { at: number; bars: Bar[] }>();
const QUOTE_CACHE = new Map<string, { at: number; quote: Quote }>();

export function resetQuotes(): void {
  BARS_CACHE.clear();
  QUOTE_CACHE.clear();
}

function fnum(v: unknown, def = 0): number {
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

/** 数量输出：整数股保持整数，币市小数保留 6 位。 */
export function qnum(v: unknown): number {
  const f = Number(v ?? 0);
  if (!Number.isFinite(f)) return 0;
  if (Math.abs(f - Math.round(f)) < 1e-9) return Math.round(f);
  return Math.round(f * 1e6) / 1e6;
}

function barRow(date: unknown, open: unknown, close: unknown, high: unknown,
  low: unknown, volume: unknown, amount: unknown = 0): Bar {
  return {
    date: String(date ?? "").slice(0, 10),
    open: fnum(open), close: fnum(close), high: fnum(high), low: fnum(low),
    volume: fnum(volume), amount: fnum(amount),
  };
}

async function httpGet(
  url: string, params?: Dict, encoding?: string,
): Promise<string> {
  let full = url;
  if (params) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) qs.set(k, String(v));
    full += (url.includes("?") ? "&" : "?") + qs.toString();
  }
  let res: Response;
  try {
    res = await fetch(full, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (e) {
    throw new StockError(`行情请求失败（${(e as Error).name}）`);
  }
  if (res.status >= 400) throw new StockError(`行情接口返回 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (encoding) return iconv.decode(buf, encoding);
  return buf.toString("utf8");
}

async function httpJson(url: string, params?: Dict): Promise<unknown> {
  const text = await httpGet(url, params);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new StockError("行情接口返回的不是合法 JSON");
  }
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 交易时段内最后一根日 K 是未收盘的临时 bar，结算前必须丢掉。 */
export function dropPartialToday(bars: Bar[], now = new Date()): Bar[] {
  if (!bars.length) return bars;
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  if (bars[bars.length - 1].date !== today) return bars;
  if (now.getHours() * 60 + now.getMinutes() < MARKET_CLOSE_MIN) return bars.slice(0, -1);
  return bars;
}

async function fetchDailyTencent(symbol: string, count: number): Promise<Bar[]> {
  const code = symbolCode(symbol);
  const isIndex = symbol.startsWith("sh000") || code.startsWith("399");
  const qfq = isIndex ? "" : "qfq";
  const data = await httpJson(`${TENCENT_KLINE}?param=${symbol},day,,,${count},${qfq}`);
  const root = isDict(data) ? data : {};
  const node = isDict(root["data"]) ? root["data"] as Dict : {};
  const mine = isDict(node[symbol]) ? node[symbol] as Dict : {};
  const arr = Array.isArray(mine["qfqday"]) ? mine["qfqday"] as unknown[]
    : (Array.isArray(mine["day"]) ? mine["day"] as unknown[] : []);
  const out: Bar[] = [];
  for (const row of arr) {
    if (!Array.isArray(row) || row.length < 6) continue;
    out.push(barRow(row[0], row[1], row[2], row[3], row[4], row[5],
      row.length > 6 ? row[6] : 0));
  }
  return out;
}

async function fetchDailyEastmoney(symbol: string, count: number): Promise<Bar[]> {
  const market = symbol.startsWith("sh") ? 1 : 0;
  const data = await httpJson(EASTMONEY_KLINE, {
    secid: `${market}.${symbolCode(symbol)}`, klt: 101, fqt: 1,
    beg: 19900101, end: 20500101,
    fields1: "f1,f2,f3,f4,f5,f6",
    fields2: "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
  });
  const root = isDict(data) ? data : {};
  const node = isDict(root["data"]) ? root["data"] as Dict : {};
  const klines = Array.isArray(node["klines"]) ? node["klines"] as unknown[] : [];
  const out: Bar[] = [];
  for (const line of klines) {
    const parts = String(line).split(",");
    if (parts.length < 6) continue;
    out.push(barRow(parts[0], parts[1], parts[2], parts[3], parts[4], parts[5],
      parts.length > 6 ? parts[6] : 0));
  }
  return out.slice(-count);
}

async function fetchDailyBinance(symbol: string, count: number): Promise<Bar[]> {
  const limit = Math.max(20, Math.min(Math.trunc(count || 320), 1000));
  const data = await httpJson(BINANCE_KLINES, { symbol, interval: "1d", limit });
  if (!Array.isArray(data)) throw new StockError(`拿不到 ${symbol} 的币市行情`);
  const nowMs = Date.now();
  const out: Bar[] = [];
  for (const row of data) {
    if (!Array.isArray(row) || row.length < 7) continue;
    if (Number(row[6]) > nowMs) continue;
    const ts = Number(row[0]);
    if (!Number.isFinite(ts)) continue;
    const date = new Date(ts).toISOString().slice(0, 10);
    out.push(barRow(date, fnum(row[1]), fnum(row[4]), fnum(row[2]), fnum(row[3]),
      fnum(row[5]), row.length > 7 ? fnum(row[7]) : 0));
  }
  return out.slice(-limit);
}

/** 取日 K（前复权），按日期升序；腾讯失败自动退到东财。 */
export async function fetchDaily(
  symbolRaw: unknown, count = 320, useCache = true,
): Promise<Bar[]> {
  const symbol = normalizeSymbol(symbolRaw);
  const n = Math.max(20, Math.min(Math.trunc(count || 320), 1000));
  const key = `${symbol}|${n}`;
  if (useCache) {
    const hit = BARS_CACHE.get(key);
    if (hit && Date.now() / 1000 - hit.at < BARS_TTL) return hit.bars.map((b) => ({ ...b }));
  }
  let bars: Bar[] = [];
  if (isCrypto(symbol)) {
    bars = await fetchDailyBinance(symbol, n);
  } else {
    try {
      bars = await fetchDailyTencent(symbol, n);
    } catch (e) {
      if (!(e instanceof StockError)) throw e;
      bars = [];
    }
    if (!bars.length) bars = await fetchDailyEastmoney(symbol, n);
  }
  if (!bars.length) throw new StockError(`拿不到 ${symbol} 的历史行情`);
  bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (useCache) BARS_CACHE.set(key, { at: Date.now() / 1000, bars: bars.map((b) => ({ ...b })) });
  return bars;
}

/** 基准日 K：A 股用沪深300，币市用 BTC，同时充当交易日历。 */
export function fetchBenchmark(
  count = 320, useCache = true, symbol = BENCHMARK_SYMBOL,
): Promise<Bar[]> {
  return fetchDaily(symbol, count, useCache);
}

/** 批量取实时/延时报价；拿不到的标的不出现在结果里。 */
export async function fetchQuotes(symbols: unknown[]): Promise<Record<string, Quote>> {
  const syms = (symbols ?? []).map(normalizeSymbol);
  if (!syms.length) return {};
  const now = Date.now() / 1000;
  const got: Record<string, Quote> = {};
  for (const s of syms) {
    const hit = QUOTE_CACHE.get(s);
    if (hit && now - hit.at < QUOTE_TTL) got[s] = { ...hit.quote };
  }
  const missing = syms.filter((s) => !(s in got));
  const stocks = missing.filter((s) => !isCrypto(s));
  const coins = missing.filter((s) => isCrypto(s));
  if (stocks.length) {
    let text = "";
    try {
      text = await httpGet(TENCENT_QUOTE + stocks.join(","), undefined, "gbk");
    } catch {
      text = "";
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /v_((?:sh|sz)\d{6})="(.*)";/.exec(line);
      if (!m) continue;
      const symbol = m[1];
      const p = m[2].split("~");
      if (p.length < 6) continue;
      const item: Quote = {
        symbol,
        code: p.length > 2 ? p[2] : symbol.slice(2),
        name: p.length > 1 ? p[1] : symbol,
        price: fnum(p[3]), prev_close: fnum(p[4]), open: fnum(p[5]),
        volume: p.length > 6 ? fnum(p[6]) : 0,
        time: p.length > 30 ? p[30] : "",
        change: p.length > 31 ? fnum(p[31]) : 0,
        change_pct: p.length > 32 ? fnum(p[32]) : 0,
        high: p.length > 33 ? fnum(p[33]) : 0,
        low: p.length > 34 ? fnum(p[34]) : 0,
      };
      got[symbol] = item;
      QUOTE_CACHE.set(symbol, { at: now, quote: { ...item } });
    }
  }
  for (const symbol of coins) {
    let d: Dict = {};
    try {
      const raw = await httpJson(BINANCE_TICKER, { symbol });
      d = isDict(raw) ? raw : {};
    } catch {
      continue;
    }
    if (!d["lastPrice"]) continue;
    const item: Quote = {
      symbol, code: symbolCode(symbol),
      name: CRYPTO_SYMBOLS[symbol] ?? symbol,
      price: fnum(d["lastPrice"]), prev_close: fnum(d["prevClosePrice"]),
      open: fnum(d["openPrice"]), volume: fnum(d["volume"]), time: "",
      change: fnum(d["priceChange"]), change_pct: fnum(d["priceChangePercent"]),
      high: fnum(d["highPrice"]), low: fnum(d["lowPrice"]),
    };
    got[symbol] = item;
    QUOTE_CACHE.set(symbol, { at: now, quote: { ...item } });
  }
  const out: Record<string, Quote> = {};
  for (const s of syms) if (got[s]) out[s] = got[s];
  return out;
}

export interface SearchItem {
  symbol: string;
  code: string;
  name: string;
  type: string;
}

/** 中文名 / 拼音 / 代码搜索；币市走固定名单，A 股走腾讯联想。 */
export async function searchSymbols(keyword: unknown, limit = 8): Promise<SearchItem[]> {
  const q = String(keyword ?? "").trim();
  if (!q) return [];
  const max = Math.max(1, Math.trunc(limit || 8));
  const up = q.toUpperCase();
  const coins: SearchItem[] = [];
  for (const [sym, nm] of Object.entries(CRYPTO_SYMBOLS)) {
    const base = sym.slice(0, -4);
    if (up === sym || up === base || nm.includes(q)) {
      coins.push({ symbol: sym, code: base, name: nm, type: "币" });
    }
  }
  if (coins.length) return coins.slice(0, max);
  const text = await httpGet(TENCENT_SEARCH, { q, t: "all" }, "utf8");
  const m = /v_hint="(.*)"/.exec(text);
  if (!m) return [];
  let payload = m[1];
  try {
    payload = JSON.parse(`"${m[1].replace(/"/g, '\\"')}"`) as string;
  } catch {
    payload = m[1];
  }
  const out: SearchItem[] = [];
  for (const item of payload.split("^")) {
    const parts = item.split("~");
    if (parts.length < 5) continue;
    const [market, code, name, , typ] = parts;
    if (market !== "sh" && market !== "sz") continue;
    if (typ !== "GP-A" && typ !== "ETF") continue;
    out.push({
      symbol: market + code, code, name,
      type: typ === "ETF" ? "ETF" : "股票",
    });
    if (out.length >= max) break;
  }
  return out;
}
