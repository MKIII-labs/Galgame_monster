/**
 * Computer Use · 最小 Chrome DevTools Protocol 客户端（对齐 app/computer/cdp.py）。
 *
 * 为什么不用 Playwright：项目不引依赖，只需要 Page / Runtime / Input /
 * Network / Log 五个域，出问题时也希望能读懂每一帧。
 *
 * 传输改用 Bun 自带的 WebSocket（浏览器原生实现），不再手写帧编解码；
 * 两种命令通道保持不变：
 *   · wsUrl：本地受控浏览器，走 WebSocket；
 *   · rpc：浏览器扩展桥，由 chrome.debugger 转发同一条 CDP 命令。
 */
type Dict = Record<string, unknown>;

export class CDPError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CDPError";
  }
}

/** 扩展模式下的命令转发器：method/params → result。 */
export type CdpRpc = (
  method: string, params: Dict, timeout: number,
) => Promise<Dict>;

export interface CdpOptions {
  wsUrl?: string;
  timeout?: number;
  rpc?: CdpRpc;
}

interface Pending {
  method: string;
  resolve: (result: Dict) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_EVENTS = 1200;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isDict(value: unknown): value is Dict {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 一个页面目标上的调试会话。 */
export class CDP {
  private readonly rpc: CdpRpc | null;
  private ws: WebSocket | null = null;
  private ready: Promise<void> = Promise.resolve();
  private pending = new Map<number, Pending>();
  private eventList: Dict[] = [];
  private closed = false;
  private nextId = 0;

  constructor(opts: CdpOptions = {}) {
    this.rpc = opts.rpc ?? null;
    if (this.rpc) return;
    const url = String(opts.wsUrl ?? "");
    if (!url) throw new CDPError("缺少 ws:// 调试地址");
    this.open(url, Math.max(1000, Number(opts.timeout) || 20000));
  }

  private open(url: string, timeout: number): void {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      throw new CDPError(`调试地址无效：${errText(e)}`);
    }
    this.ws = ws;
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new CDPError("调试连接超时"));
      }, timeout);
      const settle = (err?: Error): void => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      ws.addEventListener("open", () => settle());
      ws.addEventListener("error", () => settle(new CDPError("调试连接已断开")));
      ws.addEventListener("close", () => settle(new CDPError("调试连接已断开")));
    });
    // 构造阶段不 await，先吞掉未处理的拒绝；真正发送时会再次 await。
    this.ready.catch(() => undefined);
    ws.addEventListener("message", (ev: MessageEvent) => this.onMessage(ev.data));
    ws.addEventListener("close", () => this.failAll("调试连接已断开"));
    ws.addEventListener("error", () => this.failAll("调试连接已断开"));
  }

  private onMessage(data: unknown): void {
    let raw = "";
    if (typeof data === "string") {
      raw = data;
    } else if (data instanceof ArrayBuffer) {
      raw = new TextDecoder().decode(data);
    } else if (ArrayBuffer.isView(data)) {
      raw = new TextDecoder().decode(data as Uint8Array);
    } else {
      return;
    }
    let msg: Dict;
    try {
      msg = JSON.parse(raw) as Dict;
    } catch {
      return;
    }
    this.handle(msg);
  }

  /** 一条 CDP 消息：带 id 的是命令回包，其余是事件。 */
  private handle(msg: Dict): void {
    const id = msg["id"];
    if (typeof id === "number") {
      const item = this.pending.get(id);
      if (!item) return;
      this.pending.delete(id);
      clearTimeout(item.timer);
      const error = isDict(msg["error"]) ? msg["error"]["message"] : "";
      if (typeof error === "string" && error) {
        item.reject(new CDPError(`${item.method} 失败：${error}`));
      } else {
        item.resolve(isDict(msg["result"]) ? msg["result"] : {});
      }
      return;
    }
    const method = msg["method"];
    if (typeof method !== "string") return;
    this.eventList.push({
      method,
      params: isDict(msg["params"]) ? msg["params"] : {},
    });
    if (this.eventList.length > MAX_EVENTS) {
      this.eventList.splice(0, this.eventList.length - MAX_EVENTS);
    }
  }

  private failAll(reason: string): void {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new CDPError(reason));
    }
    this.pending.clear();
  }

  /** 扩展桥把 chrome.debugger 的事件喂进来。 */
  feed(method: string, params?: Dict): void {
    this.handle({ method, params: params ?? {} });
  }

  async send(method: string, params: Dict = {}, timeout = 20): Promise<Dict> {
    if (this.closed) throw new CDPError("调试连接已断开");
    if (this.rpc) {
      try {
        return (await this.rpc(method, params ?? {}, timeout)) ?? {};
      } catch (e) {
        if (e instanceof CDPError) throw e;
        throw new CDPError(`${method} 失败：${errText(e)}`);
      }
    }
    await this.ready;
    if (this.closed || !this.ws) throw new CDPError("调试连接已断开");
    const id = ++this.nextId;
    const payload = JSON.stringify({ id, method, params: params ?? {} });
    return await new Promise<Dict>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CDPError(`命令超时（${method}）`));
      }, Math.max(1, Number(timeout) || 20) * 1000);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.ws?.send(payload);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CDPError(`发送失败：${errText(e)}`));
      }
    });
  }

  /** 取一条指定事件（取走即删除）。timeout>0 时轮询等待。 */
  async takeEvent(method: string, timeout = 0): Promise<Dict | null> {
    const deadline = Date.now() + Math.max(0, Number(timeout) || 0) * 1000;
    while (true) {
      const idx = this.eventList.findIndex((ev) => ev["method"] === method);
      if (idx >= 0) {
        const [ev] = this.eventList.splice(idx, 1);
        return isDict(ev?.["params"]) ? ev["params"] : {};
      }
      if (Date.now() >= deadline) return null;
      await sleep(50);
    }
  }

  /** 查看（不取走）最近的若干条事件。 */
  events(method: string, limit = 30): Dict[] {
    const out: Dict[] = [];
    for (let i = this.eventList.length - 1; i >= 0; i -= 1) {
      const ev = this.eventList[i] ?? {};
      if (ev["method"] !== method) continue;
      out.push(isDict(ev["params"]) ? ev["params"] : {});
      if (out.length >= limit) break;
    }
    out.reverse();
    return out;
  }

  clearEvents(): void {
    this.eventList.length = 0;
  }

  /** 内置浏览器的事件长轮询靠它判断什么时候停。 */
  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll("调试连接已断开");
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}
