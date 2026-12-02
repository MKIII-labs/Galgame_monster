/**
 * 模拟股市交易规则：代码规范化、手数、涨跌停、费用。
 * 对齐 app/stockkit/rules.py（纯函数 + 常量，不碰数据库、不碰网络）。
 */
import { StockError } from "./errors.ts";

export const BENCHMARK_SYMBOL = "sh000300";
export const BENCHMARK_NAME = "沪深300";
export const MAX_SYMBOLS = 12;
export const MIN_SYMBOLS = 2;
export const MAX_AI = 3;
export const MAX_ORDERS_PER_DAY = 5;
export const MAX_SINGLE_POSITION = 0.35;
export const MARKET_CLOSE_MIN = 15 * 60 + 5;

export interface Fees {
  commission: number;
  min_commission: number;
  stamp_duty: number;
  transfer_fee: number;
  slippage: number;
}

export const DEFAULT_FEES: Fees = {
  commission: 0.00025,
  min_commission: 5.0,
  stamp_duty: 0.0005,
  transfer_fee: 0.00001,
  slippage: 0.001,
};

export const CRYPTO_SYMBOLS: Record<string, string> = {
  BTCUSDT: "比特币", ETHUSDT: "以太坊", SOLUSDT: "Solana",
};
export const CRYPTO_DEFAULT = ["BTCUSDT", "ETHUSDT", "SOLUSDT"];
export const CRYPTO_BENCHMARK = "BTCUSDT";
export const CRYPTO_BENCHMARK_NAME = "比特币";
export const CRYPTO_QTY_DECIMALS = 6;
export const CRYPTO_FEES: Fees = {
  commission: 0.001, min_commission: 0.0, stamp_duty: 0.0,
  transfer_fee: 0.0, slippage: 0.0005,
};

const SYMBOL_RE = /^(sh|sz)(\d{6})$/;

export function isCrypto(symbol: unknown): boolean {
  return Object.prototype.hasOwnProperty.call(CRYPTO_SYMBOLS, String(symbol ?? "").trim().toUpperCase());
}

/** 600519 / sh600519 / SH600519 → sh600519；币市统一成 BTCUSDT。 */
export function normalizeSymbol(raw: unknown): string {
  const s = String(raw ?? "").trim().toLowerCase().replace(/ /g, "");
  if (!s) throw new StockError("代码为空");
  if (isCrypto(s)) return s.toUpperCase();
  if (SYMBOL_RE.test(s)) return s;
  if (/^\d{6}$/.test(s)) {
    const head = s[0];
    if (head === "6" || head === "5") return "sh" + s;
    if ("0123".includes(head)) return "sz" + s;
  }
  throw new StockError(`无法识别的代码：${String(raw ?? "")}`);
}

export function symbolCode(symbol: unknown): string {
  if (isCrypto(symbol)) return String(symbol).toUpperCase().slice(0, -4);
  return normalizeSymbol(symbol).slice(2);
}

export function isEtf(symbol: unknown): boolean {
  if (isCrypto(symbol)) return false;
  const code = symbolCode(symbol);
  return ["51", "56", "58", "15", "16"].some((p) => code.startsWith(p));
}

export function lotSize(symbol: unknown): number {
  return isCrypto(symbol) ? 0 : 100;
}

/** 涨跌停幅度：ST 5%，科创/创业板 20%，其余 10%；ETF 简化 10%；币市不限。 */
export function limitPct(symbol: unknown, name = ""): number {
  if (isCrypto(symbol)) return 0;
  const s = String(symbol ?? "");
  if (String(name ?? "").toUpperCase().includes("ST")) return 0.05;
  if (s.startsWith("sh688") || s.startsWith("sz30")) return 0.2;
  return 0.1;
}

/** 按成交额算费用（元）；买入不收印花税。 */
export function calcFee(side: string, amount: number, fees: Partial<Fees> = {}): number {
  const f: Fees = { ...DEFAULT_FEES, ...fees };
  const amt = Math.max(0, Number(amount) || 0);
  let fee = Math.max(amt * f.commission, f.min_commission);
  fee += amt * f.transfer_fee;
  if (String(side) === "sell") fee += amt * f.stamp_duty;
  return Math.round(fee * 100) / 100;
}
