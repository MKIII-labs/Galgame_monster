/**
 * 会话运行态：待审批 / 待回答。
 *
 * 只存内存（进程重启即清空）；变化时通过常驻推送总线发 session_pending。
 */
import * as eventsBus from "./eventsBus.ts";
type Dict = Record<string, unknown>;
export const KINDS = ["approval", "ask"];
export const TTL = 15 * 60;
interface Pending {
  kind: string;
  n: number;
  at: number;
  text: string;
}
const PENDING = new Map<string, Pending>();
function publish(sid: string, kind: string, n: number, text = "", at = 0): void {
  const obj: Dict = {
    type: "session_pending", sid, kind: n ? kind : "", count: n,
  };
  if (text) obj["text"] = text;
  if (at) obj["at"] = at;
  try {
    eventsBus.publish(obj);
  } catch {
    /* 推送失败不影响主流程 */
  }
}
/** 登记一个待处理交互（同一会话同类会累加计数）。 */
export function mark(sid: unknown, kind: string, text = ""): void {
  const s = String(sid ?? "").trim();
  if (!s || !KINDS.includes(kind)) return;
  let summary = String(text ?? "").trim().slice(0, 200);
  const cur = PENDING.get(s);
  let n: number;
  let at: number;
  if (cur && cur.kind === kind) {
    cur.n += 1;
    cur.at = Date.now() / 1000;
    if (summary) cur.text = summary;
    n = cur.n;
    at = cur.at;
    summary = cur.text;
  } else {
    const row: Pending = { kind, n: 1, at: Date.now() / 1000, text: summary };
    PENDING.set(s, row);
    n = row.n;
    at = row.at;
  }
  publish(s, kind, n, summary, at);
}
/** 消掉一个待处理交互；kind 不匹配时不动（避免清错另一类）。 */
export function clear(sid: unknown, kind: string | null = null): void {
  const s = String(sid ?? "").trim();
  if (!s) return;
  const cur = PENDING.get(s);
  if (!cur || (kind && cur.kind !== kind)) return;
  const n = Math.max(0, cur.n - 1);
  let outKind: string;
  let text = "";
  let at = 0;
  if (n) {
    cur.n = n;
    outKind = cur.kind;
    text = cur.text;
    at = cur.at;
  } else {
    PENDING.delete(s);
    outKind = "";
  }
  publish(s, outKind, n, text, at);
}
/** 一轮结束 / 中断：无论还剩几个，全部清掉。 */
export function drop(sid: unknown): void {
  const s = String(sid ?? "").trim();
  if (!s) return;
  if (!PENDING.delete(s)) return;
  publish(s, "", 0);
}
/** 给等待中的交互续期（不改变计数）。 */
export function refresh(sid: unknown, kind: string | null = null): void {
  const s = String(sid ?? "").trim();
  if (!s) return;
  const cur = PENDING.get(s);
  if (!cur || (kind && cur.kind !== kind)) return;
  cur.at = Date.now() / 1000;
}
/** 当前所有待处理会话：{sid: kind}（顺便淘汰陈旧记录）。 */
export function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const it of details()) out[it.sid] = it.kind;
  return out;
}
export interface PendingDetail {
  sid: string;
  kind: string;
  count: number;
  at: number;
  text: string;
}
/** 待处理明细（含摘要与登记时间，按最近活跃排序）；供「待处理」行动中心聚合。 */
export function details(): PendingDetail[] {
  const now = Date.now() / 1000;
  for (const [sid, it] of [...PENDING.entries()]) {
    if (now - it.at > TTL) PENDING.delete(sid);
  }
  const out: PendingDetail[] = [];
  for (const [sid, it] of PENDING) {
    if (it.n) out.push({ sid, kind: it.kind, count: it.n, at: it.at, text: it.text });
  }
  out.sort((a, b) => b.at - a.at);
  return out;
}
export function reset(): void {
  PENDING.clear();
}
