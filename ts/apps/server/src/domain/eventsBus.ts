/**
 * 常驻推送总线：对齐 app/events.py。
 *
 * /api/chat 的 SSE 只在请求期间存在；定时提醒 / AI 主动消息需要一条常驻通道。
 * 每个连接的客户端一个内存队列，publish 时投递给全部订阅者。
 */
type Dict = Record<string, unknown>;
export interface Subscriber {
  queue: Dict[];
  wake: (() => void) | null;
}
const SUBS = new Set<Subscriber>();
/** 单个连接最多积压的事件数：慢/死的客户端不能把服务端内存无限撑大。 */
export const MAX_QUEUE = 500;
export function subscribe(): Subscriber {
  const sub: Subscriber = { queue: [], wake: null };
  SUBS.add(sub);
  return sub;
}
export function unsubscribe(sub: Subscriber | null): void {
  if (sub) SUBS.delete(sub);
}
export function count(): number {
  return SUBS.size;
}
/** 向所有已连接的前端投递一条事件（没人连接时静默丢弃）。 */
export function publish(obj: Dict): void {
  for (const sub of [...SUBS]) {
    if (sub.queue.length >= MAX_QUEUE) sub.queue.shift();
    sub.queue.push(obj);
    const w = sub.wake;
    if (w) {
      sub.wake = null;
      w();
    }
  }
}
