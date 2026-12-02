/**
 * 扩展桥的命令队列与连接状态（纯内存，不依赖 data/config）。
 * 独立成文件是为了让单测可以在不加载共享 DATA_DIR 的情况下验证长轮询语义。
 */
import { randomBytes } from "node:crypto";
import type { Dict } from "./mobile/types.ts";

const CONNECT_WINDOW = 25.0;

export class BridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeError";
  }
}

interface PendingItem {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  ok: boolean | null;
  data: unknown;
  error: string;
  timer: ReturnType<typeof setTimeout> | null;
}

const queue: Dict[] = [];
const pending = new Map<string, PendingItem>();
const state = { last_seen: 0, url: "", title: "", attached: false };
const waiters = new Set<() => void>();

export function heartbeat(url = "", title = "", attached?: unknown): void {
  state.last_seen = Date.now() / 1000;
  if (url) state.url = String(url).slice(0, 300);
  if (title) state.title = String(title).slice(0, 200);
  if (attached !== undefined && attached !== null) state.attached = Boolean(attached);
}

export function available(): boolean {
  return Boolean(state.last_seen) && (Date.now() / 1000 - state.last_seen) < CONNECT_WINDOW;
}

/** 连接状态（不含 base url，由 computerBridge 补）。 */
export function statusCore(): Dict {
  return {
    connected: available(), last_seen: state.last_seen,
    url: state.url, title: state.title,
    attached: state.attached,
  };
}

export function lastSeenMs(): number {
  return Math.trunc(state.last_seen * 1000);
}

/** 扩展来取命令：有就立刻给，没有就挂起到 wait 秒。 */
export async function poll(wait = 20.0): Promise<Dict | null> {
  if (queue.length) return queue.shift() ?? null;
  const secs = Math.max(0, Number(wait) || 0);
  if (secs <= 0) return null;
  return await new Promise<Dict | null>((resolve) => {
    let done = false;
    const finish = (v: Dict | null): void => {
      if (done) return;
      done = true;
      waiters.delete(wake);
      resolve(v);
    };
    const wake = (): void => {
      if (queue.length) {
        clearTimeout(timer);
        finish(queue.shift() ?? null);
      }
    };
    const timer = setTimeout(() => finish(null), secs * 1000);
    waiters.add(wake);
  });
}

export function postResult(
  reqId: unknown, ok: unknown, data?: unknown, error = "",
): boolean {
  const id = String(reqId ?? "");
  const item = pending.get(id);
  if (!item) return false;
  pending.delete(id);
  item.ok = Boolean(ok);
  item.data = data;
  item.error = error || "";
  if (item.ok) item.resolve(item.data);
  else item.reject(new BridgeError(item.error || "扩展执行失败"));
  return true;
}

let callChain: Promise<unknown> = Promise.resolve();

/** 控制端 → 扩展：发一条命令并等结果（同一时刻只有一条在飞）。 */
export function call(op: string, args: Dict = {}, timeout = 25.0): Promise<unknown> {
  const run = async (): Promise<unknown> => {
    if (!available()) {
      throw new BridgeError(
        "浏览器扩展未连接。请在扩展设置里填入连接码，并保持浏览器打开。",
      );
    }
    const reqId = "r_" + randomBytes(5).toString("hex");
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new BridgeError(
          `扩展 ${Math.trunc(timeout)} 秒内没有响应（标签页可能被关闭或卡住）`,
        ));
      }, Math.max(0, timeout) * 1000);
      pending.set(reqId, {
        resolve: (data) => {
          clearTimeout(timer);
          resolve(data);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        ok: null, data: null, error: "", timer,
      });
    });
    queue.push({ id: reqId, op, args: args || {} });
    for (const wake of [...waiters]) wake();
    return promise;
  };
  const prev = callChain;
  let release: () => void = () => {};
  callChain = new Promise<void>((r) => {
    release = r;
  });
  return prev.then(run).finally(release);
}

/** 测试用：清空队列与状态。 */
export function reset(): void {
  queue.length = 0;
  for (const item of pending.values()) {
    if (item.timer) clearTimeout(item.timer);
    item.reject(new BridgeError("已重置"));
  }
  pending.clear();
  state.last_seen = 0;
  state.url = "";
  state.title = "";
  state.attached = false;
  for (const wake of [...waiters]) wake();
  waiters.clear();
}
