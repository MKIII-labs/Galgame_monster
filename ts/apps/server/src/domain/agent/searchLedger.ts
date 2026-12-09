/**
 * 检索台账（Search Ledger）：跨轮 / 续跑复用「已经定位到哪、读过哪些区间」。
 *
 * 事故复盘：模型在一份大 PDF 里反复重算 P73/P92/P102/P103 的行号，每次续跑都从头推导。
 * 台账不限制读取次数（不做硬编码上限），只把已经确认的锚点、区间、结论记录下来，
 * 每轮以紧凑 note 注入，让模型不必重复扫描。
 */
import * as taskState from "../taskState.ts";

type Dict = Record<string, unknown>;

const MAX_RANGES = 12;
const MAX_ANCHORS = 20;
const MAX_MISSING = 6;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function arrOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(v: unknown): string {
  return typeof v === "string" ? v : String(v ?? "");
}

/** 取（必要时创建）会话上的检索台账。 */
export function get(s: unknown): Dict {
  const led = taskState.ledgerOf(s);
  let sl = led["search_ledger"];
  if (!isDict(sl)) {
    sl = { ranges: [], anchors: {}, missing: [] };
    led["search_ledger"] = sl;
  }
  return sl as Dict;
}

/** 记录正在定位的文档 / 目标页码。 */
export function noteTarget(s: unknown, doc: unknown, page: unknown = null): void {
  const d = str(doc).trim();
  if (!d) return;
  const sl = get(s);
  sl["doc"] = d.slice(0, 200);
  const p = Math.trunc(Number(page) || 0);
  if (p > 0) sl["page"] = p;
  sl["updated_at"] = Date.now() / 1000;
}

/** 记录「第 page 页从第 line 行开始」这种锚点。 */
export function noteAnchor(s: unknown, page: unknown, line: unknown): void {
  const p = Math.trunc(Number(page) || 0);
  const ln = Math.trunc(Number(line) || 0);
  if (p <= 0 || ln <= 0) return;
  const sl = get(s);
  const anchors = isDict(sl["anchors"]) ? sl["anchors"] as Dict : {};
  anchors["P" + p] = ln;
  const keys = Object.keys(anchors);
  if (keys.length > MAX_ANCHORS) {
    for (const k of keys.slice(0, keys.length - MAX_ANCHORS)) delete anchors[k];
  }
  sl["anchors"] = anchors;
  sl["updated_at"] = Date.now() / 1000;
}

/** 记录已读行区间，合并重叠 / 相邻段。 */
export function noteRange(s: unknown, start: unknown, end: unknown): void {
  const a = Math.max(1, Math.trunc(Number(start) || 1));
  const b = Math.max(a, Math.trunc(Number(end) || a));
  if (!Number.isFinite(b)) return;
  const sl = get(s);
  const ranges: number[][] = [];
  for (const item of arrOf(sl["ranges"])) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const x = Math.trunc(Number(item[0]));
    const y = Math.trunc(Number(item[1]));
    if (Number.isFinite(x) && Number.isFinite(y) && y >= x) ranges.push([Math.max(1, x), y]);
  }
  ranges.push([a, b]);
  ranges.sort((x, y) => x[0] - y[0]);
  const merged: number[][] = [];
  for (const r of ranges) {
    const last = merged.length ? merged[merged.length - 1] : null;
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  sl["ranges"] = merged.slice(-MAX_RANGES);
  sl["updated_at"] = Date.now() / 1000;
}

/** 记录还没找到的东西（题面原文、某页内容等）。 */
export function noteMissing(s: unknown, text: unknown): void {
  const t = str(text).trim();
  if (!t) return;
  const sl = get(s);
  const missing = arrOf(sl["missing"]).map(str).filter(Boolean).filter((x) => x !== t);
  missing.push(t.slice(0, 160));
  sl["missing"] = missing.slice(-MAX_MISSING);
  sl["updated_at"] = Date.now() / 1000;
}

/** 给模型看的紧凑台账；没有内容时返回空串（不污染上下文）。 */
export function text(s: unknown, maxChars = 700): string {
  const sl = get(s);
  const led = taskState.ledgerOf(s);
  const doc = str(sl["doc"]).trim();
  const page = Math.trunc(Number(sl["page"]) || 0);
  const anchors = isDict(sl["anchors"]) ? sl["anchors"] as Dict : {};
  const anchorKeys = Object.keys(anchors);
  const ranges = arrOf(sl["ranges"]).filter(Array.isArray) as number[][];
  const missing = arrOf(sl["missing"]).map(str).filter(Boolean);
  if (!doc && !anchorKeys.length && !ranges.length && !missing.length) {
    return "";
  }
  const lines: string[] = ["## 检索台账（跨轮保留）"];
  const goal = str(led["goal"]).trim();
  if (goal) lines.push("目标：" + goal.slice(0, 160));
  if (doc) lines.push("文档：" + doc + (page > 0 ? `（目标第 ${page} 页）` : ""));
  if (anchorKeys.length) {
    lines.push("页码锚点：" + anchorKeys.map((k) => `${k}→第 ${anchors[k]} 行`).join("、"));
  }
  if (ranges.length) {
    lines.push("已读区间：" + ranges.slice(-8).map((r) => `${r[0]}-${r[1]} 行`).join("、"));
  }
  if (missing.length) lines.push("仍缺：" + missing.slice(-4).join("；"));
  lines.push("续跑时不要重新推导以上页码 / 区间；台账里没有的才去读。");
  return lines.join("\n").slice(0, maxChars);
}
