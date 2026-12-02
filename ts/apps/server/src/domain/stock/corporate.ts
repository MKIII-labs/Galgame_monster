/**
 * 公司行为：现金分红、送转 / 拆股、停复牌（纯函数，不碰数据库）。
 * 对齐 app/stockkit/corporate.py。
 */
import { StockError } from "./errors.ts";
import { isCrypto, lotSize } from "./rules.ts";

type Dict = Record<string, unknown>;

export const CASH_DIVIDEND = "dividend";
export const SPLIT = "split";
export const SUSPEND = "suspend";
export const RESUME = "resume";
export const KINDS = [CASH_DIVIDEND, SPLIT, SUSPEND, RESUME];

function num(v: unknown, def = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function roundQty(qty: unknown, symbol: string): number {
  const q = num(qty);
  const lot = lotSize(symbol);
  if (lot <= 0) return Math.round(q * 1e6) / 1e6;
  // 送转可能产生零股：只抹浮点噪声，不向下取整到手
  return Math.round(q);
}

/** 校验并归一化一条公司行为。 */
export function normalizeAction(action: unknown, symbol = ""): Dict {
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    throw new StockError("公司行为必须是字典");
  }
  const raw = action as Dict;
  const sym = str(symbol || raw["symbol"]).trim();
  if (sym && isCrypto(sym)) throw new StockError("币市没有公司行为");
  const kind = str(raw["kind"]).trim().toLowerCase();
  if (!KINDS.includes(kind)) {
    throw new StockError(`不支持的公司行为：${str(raw["kind"]) || "空"}`);
  }
  if (kind === "配股" || str(raw["kind"]) === "rights") {
    throw new StockError("配股暂不支持（需要缴款，会同时改现金与成本）");
  }
  const out: Dict = { kind, symbol: sym, ex_date: str(raw["ex_date"]).trim() };
  if (kind === CASH_DIVIDEND) {
    const perShare = raw["per_share"] != null
      ? num(raw["per_share"])
      : num(raw["per_10"]) / 10;
    if (perShare < 0) throw new StockError("每股分红不能为负");
    out["per_share"] = perShare;
    out["ratio"] = 1;
  } else if (kind === SPLIT) {
    let ratio = num(raw["ratio"]);
    if (ratio <= 0) ratio = 1 + num(raw["per_10"]) / 10;
    if (ratio <= 0) throw new StockError("送转比例必须大于 0");
    out["ratio"] = ratio;
    out["per_share"] = 0;
  } else {
    out["ratio"] = 1;
    out["per_share"] = 0;
  }
  return out;
}

/** 送转 / 拆股后的 [数量, 成本价]。 */
export function splitPosition(qty: unknown, avgCost: unknown, ratio: unknown): [number, number] {
  const q = num(qty);
  const avg = num(avgCost);
  const r = num(ratio, 1);
  if (r <= 0) throw new StockError("送转比例必须大于 0");
  if (q <= 0) return [0, avg];
  return [q * r, avg / r];
}

/** 现金分红金额（负数按 0 处理）。 */
export function dividendCash(qty: unknown, perShare: unknown): number {
  return Math.max(0, num(qty) * Math.max(0, num(perShare)));
}

/** 把一条公司行为作用到单个持仓上；cash 由调用方加到玩家账户。 */
export function applyToPosition(
  qty: unknown, avgCost: unknown, action: unknown,
): { qty: number; avg_cost: number; cash: number } {
  const act = normalizeAction(action);
  const q = num(qty);
  const avg = num(avgCost);
  if (q <= 0) return { qty: 0, avg_cost: avg, cash: 0 };
  if (act["kind"] === CASH_DIVIDEND) {
    return {
      qty: q, avg_cost: avg,
      cash: Math.round(dividendCash(q, act["per_share"]) * 100) / 100,
    };
  }
  if (act["kind"] === SPLIT) {
    const [newQty, newAvg] = splitPosition(q, avg, act["ratio"]);
    return {
      qty: Math.round(newQty * 1e6) / 1e6,
      avg_cost: Math.round(newAvg * 1e6) / 1e6,
      cash: 0,
    };
  }
  return { qty: q, avg_cost: avg, cash: 0 };
}

/** 按标的最小单位取整（供调用方落库前使用）。 */
export function roundPositionQty(qty: unknown, symbol: string): number {
  return roundQty(qty, symbol);
}
