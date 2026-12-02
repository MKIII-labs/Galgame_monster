/**
 * 撮合内核：市价 / 限价、部分成交、涨跌停与停牌判定（纯函数，只做判定不碰数据库）。
 * 对齐 app/stockkit/matching.py。
 */
import { lotSize } from "./rules.ts";

export const PARTICIPATION = 0.10;
export const MAX_PENDING_DAYS = 5;
const EPS = 1e-9;
export const BUY = "buy";
export const SELL = "sell";

type Dict = Record<string, unknown>;

export interface Fill {
  price: number;
  qty: number;
  reason: string;
  feeBase: number;
  partial: boolean;
}

function num(v: unknown, def = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function fill(price = 0, qty = 0, reason = ""): Fill {
  return { price, qty, reason, feeBase: price * qty, partial: false };
}

/** 当日是否停牌（无行情 / 零成交 / 无开盘价）。 */
export function isSuspended(bar: Dict | null | undefined): boolean {
  if (!bar) return true;
  return num(bar["volume"]) <= 0 || num(bar["open"]) <= 0;
}

/** 按参与率限制成交量，并向下取整到交易单位。 */
export function capByVolume(qty: number, symbol: string, volume: unknown): number {
  const cap = num(volume) * PARTICIPATION;
  if (cap <= 0) return 0;
  let q = qty;
  if (cap < q) q = cap;
  const lot = lotSize(symbol);
  if (lot <= 0) return Math.floor(q * 1e6) / 1e6;
  return Math.floor(q / lot) * lot;
}

/** 返回 [涨停价, 跌停价]；limit<=0（币市）返回 [0,0]。 */
export function limitUpDown(prevClose: unknown, limit: unknown): [number, number] {
  const pc = num(prevClose);
  if (pc <= 0 || num(limit) <= 0) return [0, 0];
  return [pc * (1 + num(limit)), pc * (1 - num(limit))];
}

/** 开盘即涨跌停时能否成交；返回判废原因或空串。 */
export function blockedByLimit(
  side: string, openPrice: unknown, prevClose: unknown, limit: unknown,
): string {
  const [up, down] = limitUpDown(prevClose, limit);
  if (up <= 0) return "";
  const px = num(openPrice);
  if (side === BUY && px >= up - 1e-6) return "开盘涨停，买不进";
  if (side === SELL && px <= down + 1e-6) return "开盘跌停，卖不出";
  return "";
}

function clamp(px: number, bar: Dict): number {
  let low = num(bar["low"]) || num(bar["open"]);
  let high = num(bar["high"]) || num(bar["open"]);
  if (low > high) [low, high] = [high, low];
  return Math.min(Math.max(px, low), high);
}

export interface FillArgs {
  side: string;
  qty: number;
  bar: Dict | null | undefined;
  prevClose?: number;
  limit?: number;
  limitPrice?: number;
  slippage?: number;
  pendingDays?: number;
  symbol?: string;
}

/** 核心：给定一笔委托与一根日 K，算出成交计划。 */
export function planFill(a: FillArgs): Fill {
  const qty = num(a.qty);
  if (qty <= 0) return fill(0, 0, "委托数量非法");
  const bar = a.bar;
  const limitPrice = num(a.limitPrice);
  const pendingDays = Math.trunc(num(a.pendingDays));
  if (!bar || isSuspended(bar)) {
    if (limitPrice > 0 && pendingDays < MAX_PENDING_DAYS) return fill();
    return fill(0, 0, "停牌或没有当日行情");
  }
  if (pendingDays >= MAX_PENDING_DAYS) {
    return fill(0, 0, `挂单超过 ${MAX_PENDING_DAYS} 个交易日未成交，已自动撤销`);
  }
  const op = num(bar["open"]);
  const block = blockedByLimit(a.side, op, a.prevClose ?? 0, a.limit ?? 0);
  if (block) {
    if (limitPrice > 0 && pendingDays + 1 < MAX_PENDING_DAYS) return fill();
    return fill(0, 0, block);
  }
  const slippage = num(a.slippage);
  let px: number;
  if (limitPrice <= 0) {
    px = a.side === BUY ? op * (1 + slippage) : op * (1 - slippage);
    px = clamp(px, bar);
  } else {
    const low = num(bar["low"]) || op;
    const high = num(bar["high"]) || op;
    if (a.side === BUY) {
      if (op <= limitPrice) px = Math.min(op * (1 + slippage), limitPrice);
      else if (low <= limitPrice) px = limitPrice;
      else return fill();
    } else if (op >= limitPrice) {
      px = Math.max(op * (1 - slippage), limitPrice);
    } else if (high >= limitPrice) {
      px = limitPrice;
    } else {
      return fill();
    }
  }
  px = clamp(px, bar);
  const filled = capByVolume(qty, a.symbol ?? "", bar["volume"]);
  if (filled <= EPS) return fill(0, 0, "当日成交量不足，无法成交");
  const plan = fill(px, Math.min(qty, filled));
  plan.partial = plan.qty + EPS < qty;
  return plan;
}
