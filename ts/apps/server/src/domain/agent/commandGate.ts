/**
 * agent 子进程并发闸：限制同时运行的 命令 / 脚本 / 格式化器。
 *
 * - 命令池与脚本池分开：脚本内部再调 run_command 时不会和脚本自己抢槽位，避免死锁；
 * - 队列 FIFO；排队期间用户点停止会立即退出并抛 CommandGateAbort；
 * - 通过 AsyncLocalStorage 识别同池嵌套调用，嵌套时直接执行；
 * - 默认值可用环境变量覆盖：GM_CMD_PARALLEL / GM_SCRIPT_PARALLEL。
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface StopLike {
  isSet(): boolean;
}

export class CommandGateAbort extends Error {
  constructor() {
    super("command gate aborted by stop");
    this.name = "CommandGateAbort";
  }
}

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
  stop?: StopLike | null;
  timer?: ReturnType<typeof setInterval>;
}

function envInt(name: string, fallback: number): number {
  const n = Math.trunc(Number(process.env[name]));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 16) : fallback;
}

const inSlot = new AsyncLocalStorage<string>();

class Pool {
  private limit: number;
  private active = 0;
  private maxActive = 0;
  private waiters: Waiter[] = [];

  constructor(readonly name: string, limit: number) {
    this.limit = Math.max(1, Math.min(16, Math.trunc(limit) || 1));
  }

  setLimit(n: unknown): void {
    const v = Math.trunc(Number(n));
    if (Number.isFinite(v)) this.limit = Math.max(1, Math.min(v, 16));
    this.drain();
  }

  stats(): { limit: number; active: number; queued: number; max_active: number } {
    return {
      limit: this.limit,
      active: this.active,
      queued: this.waiters.length,
      max_active: this.maxActive,
    };
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length) {
      const w = this.waiters.shift() as Waiter;
      if (w.timer) clearInterval(w.timer);
      if (w.stop?.isSet()) {
        w.reject(new CommandGateAbort());
        continue;
      }
      this.active += 1;
      this.maxActive = Math.max(this.maxActive, this.active);
      w.resolve();
    }
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.drain();
  }

  private acquire(stop?: StopLike | null): Promise<void> {
    if (stop?.isSet()) return Promise.reject(new CommandGateAbort());
    if (this.active < this.limit && !this.waiters.length) {
      this.active += 1;
      this.maxActive = Math.max(this.maxActive, this.active);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, stop };
      if (stop) {
        waiter.timer = setInterval(() => {
          if (!stop.isSet()) return;
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) this.waiters.splice(at, 1);
          if (waiter.timer) clearInterval(waiter.timer);
          reject(new CommandGateAbort());
        }, 100);
      }
      this.waiters.push(waiter);
    });
  }

  async run<T>(stop: StopLike | null | undefined, fn: () => Promise<T>): Promise<T> {
    if (inSlot.getStore() === this.name) return fn();
    await this.acquire(stop);
    try {
      return await inSlot.run(this.name, fn);
    } finally {
      this.release();
    }
  }
}

const commandPool = new Pool("command", envInt("GM_CMD_PARALLEL", 2));
const scriptPool = new Pool("script", envInt("GM_SCRIPT_PARALLEL", 1));

/** 命令 / 格式化器等短命子进程。 */
export function withCommandSlot<T>(
  stop: StopLike | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return commandPool.run(stop, fn);
}

/** 脚本执行（run_script / 工作流脚本）。内部再调命令时走命令池，不占脚本槽。 */
export function withScriptSlot<T>(
  stop: StopLike | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return scriptPool.run(stop, fn);
}

export function gateStats(): {
  command: ReturnType<Pool["stats"]>;
  script: ReturnType<Pool["stats"]>;
} {
  return { command: commandPool.stats(), script: scriptPool.stats() };
}

/** 测试 / 运行期调参用。 */
export function setGateLimits(next: { command?: number; script?: number }): void {
  if (next.command !== undefined) commandPool.setLimit(next.command);
  if (next.script !== undefined) scriptPool.setLimit(next.script);
}
