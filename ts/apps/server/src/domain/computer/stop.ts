/**
 * Computer Use · 急停开关（对齐 app/computer/stop.py）。
 *
 * 桌面操作最怕「停不下来」。全局热键按一次冻结、再按一次恢复；
 * 冻结期间所有动作直接返回，不再碰鼠标键盘。
 */
type Listener = (stopped: boolean, reason: string) => void;

let stopped = false;
const listeners: Listener[] = [];

export function isStopped(): boolean {
  return stopped;
}

/** 切换急停状态，并通知监听者。返回切换后的状态。 */
export function toggle(reason = ""): boolean {
  stopped = !stopped;
  const now = stopped;
  for (const fn of [...listeners]) {
    try {
      fn(now, reason);
    } catch {
      /* 监听者自己的异常不影响急停状态 */
    }
  }
  return now;
}

export function clear(): void {
  stopped = false;
}

/** 注册状态变化回调。 */
export function onChange(fn: Listener): void {
  listeners.push(fn);
}

export function stateText(): string {
  return isStopped() ? "已急停（再按 Ctrl+Alt+Shift+Esc 恢复）" : "运行中";
}
