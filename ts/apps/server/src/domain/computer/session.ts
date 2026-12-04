/**
 * Computer Use · 浏览器会话锁。
 *
 * 同一时刻只允许一个 agent 会话操作受控浏览器，所有操作串行执行：
 * 两个会话同时点击 / 导航会让页面状态错乱，也会让元素编号互相失效。
 *
 * 租约：一个会话拿到浏览器后保留 60 秒；期间其它会话的操作直接拒绝，
 * 空闲超过 60 秒后自动让出。桌面窗口不经过这把锁。
 */
const IDLE_MS = 60_000;

let owner = "";
let ownerAt = 0;
let chain: Promise<unknown> = Promise.resolve();

export function withBrowser<T>(sid: string, fn: () => Promise<T>): Promise<T> {
  const key = String(sid || "default");
  const run = async (): Promise<T> => {
    const now = Date.now();
    if (owner && owner !== key && now - ownerAt < IDLE_MS) {
      throw new Error(`受控浏览器正被另一个会话使用（${owner}），请等它结束或稍后重试`);
    }
    owner = key;
    ownerAt = now;
    try {
      return await fn();
    } finally {
      ownerAt = Date.now();
    }
  };
  const p = chain.then(run, run);
  chain = p.then(() => undefined, () => undefined);
  return p;
}

/** 显式释放（会话结束 / 用户停止时调用）。 */
export function release(sid?: string): void {
  if (!sid || sid === owner) {
    owner = "";
    ownerAt = 0;
  }
}

export function reset(): void {
  owner = "";
  ownerAt = 0;
  chain = Promise.resolve();
}

export function stateText(): string {
  return owner
    ? `受控浏览器：${owner}（${Math.max(0, Date.now() - ownerAt)}ms 前）`
    : "受控浏览器空闲";
}
