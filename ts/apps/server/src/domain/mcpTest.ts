/**
 * MCP「测试连接」：临时起一个连接，拉一次工具清单后关闭。
 * 对齐 app/mcp.py 的 test_server / Server.list_tools。
 *
 * 协议：stdio 每行一条 JSON-RPC；HTTP 走 POST，响应可以是 application/json
 * 或 text/event-stream。只做 initialize → initialized → tools/list。
 */
import { loadConfig } from "./config.ts";

type Dict = Record<string, unknown>;

const DEFAULT_TIMEOUT = 60;
const PROTOCOL_VERSION = "2025-06-18";

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

class McpError extends Error {}

function errText(err: unknown): string {
  if (isDict(err)) return `MCP 错误 ${str(err["code"])}：${str(err["message"]) || JSON.stringify(err)}`;
  return `MCP 错误：${str(err)}`;
}

function timeoutOf(spec: Dict): number {
  const cfg = loadConfig();
  const raw = spec["timeout"] ?? cfg["mcp_timeout"] ?? DEFAULT_TIMEOUT;
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) ? Math.max(5, Math.min(600, n)) : DEFAULT_TIMEOUT;
}

interface Link {
  request(method: string, params?: Dict, timeoutMs?: number): Promise<Dict>;
  notify(method: string, params?: Dict): void | Promise<void>;
  close(): void;
}

// ---------------------------------------------------------------- stdio

class StdioLink implements Link {
  spec: Dict;
  name: string;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private seq = 0;
  private pending = new Map<number, {
    resolve(v: Dict): void;
    reject(e: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private closed = false;

  constructor(spec: Dict) {
    this.spec = spec;
    this.name = str(spec["name"]) || "test";
  }

  private resolveCmd(command: string): string[] {
    const raw = command.trim();
    const found = Bun.which(raw) || raw;
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(found)) {
      return [process.env.COMSPEC || "cmd.exe", "/c", found];
    }
    return [found];
  }

  private spawn(): void {
    if (this.closed) throw new McpError(`MCP server「${this.name}」已关闭`);
    if (this.proc && this.proc.exitCode === null) return;
    const args = Array.isArray(this.spec["args"]) ? this.spec["args"].map((x) => str(x)) : [];
    const env: Record<string, string> = { ...process.env } as Record<string, string>;
    if (isDict(this.spec["env"])) {
      for (const [k, v] of Object.entries(this.spec["env"])) env[k] = str(v);
    }
    const cmd = this.resolveCmd(str(this.spec["command"]));
    try {
      this.proc = Bun.spawn({
        cmd: [...cmd, ...args],
        cwd: str(this.spec["cwd"]) || undefined,
        env,
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
    } catch (e) {
      throw new McpError(`无法启动 MCP server「${this.name}」：${(e as Error).message}`);
    }
    this.readStdout();
    // stderr 只排空，避免管道写满阻塞
    void (async () => {
      const stream = this.proc?.stderr as ReadableStream<Uint8Array> | undefined;
      if (!stream) return;
      try {
        for await (const _chunk of stream) {
          /* ignore */
        }
      } catch {
        /* ignore */
      }
    })();
  }

  private readStdout(): void {
    const proc = this.proc;
    if (!proc) return;
    void (async () => {
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value ?? new Uint8Array(), { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? "";
          for (const line of lines) {
            const text = line.trim();
            if (!text) continue;
            let msg: Dict;
            try {
              const parsed = JSON.parse(text) as unknown;
              if (!isDict(parsed)) continue;
              msg = parsed;
            } catch {
              continue;
            }
            this.onMessage(msg);
          }
        }
      } catch {
        /* 读失败按退出处理 */
      }
      this.failAll("MCP server 已退出");
    })();
  }

  private onMessage(msg: Dict): void {
    const rid = msg["id"];
    if (rid !== undefined && rid !== null && ("result" in msg || "error" in msg)) {
      const slot = this.pending.get(Number(rid));
      if (!slot) return;
      this.pending.delete(Number(rid));
      clearTimeout(slot.timer);
      if ("error" in msg) slot.reject(new McpError(errText(msg["error"])));
      else slot.resolve(isDict(msg["result"]) ? msg["result"] as Dict : {});
      return;
    }
    const method = str(msg["method"]);
    if (!method || rid === undefined || rid === null) return;
    if (method === "ping") this.write({ jsonrpc: "2.0", id: rid, result: {} });
    else if (method === "roots/list") this.write({ jsonrpc: "2.0", id: rid, result: { roots: [] } });
    else {
      this.write({
        jsonrpc: "2.0", id: rid,
        error: { code: -32601, message: "method not found" },
      });
    }
  }

  private failAll(message: string): void {
    for (const [id, slot] of Array.from(this.pending.entries())) {
      clearTimeout(slot.timer);
      this.pending.delete(id);
      slot.reject(new McpError(message));
    }
  }

  private write(msg: Dict): void {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null) {
      throw new McpError(`MCP server「${this.name}」未运行`);
    }
    try {
      const sink = proc.stdin as { write(data: Uint8Array): unknown; flush(): unknown };
      sink.write(Buffer.from(JSON.stringify(msg) + "\n", "utf8"));
      sink.flush();
    } catch (e) {
      throw new McpError(`写入 MCP server 失败：${(e as Error).message}`);
    }
  }

  async request(method: string, params: Dict = {}, timeoutMs = DEFAULT_TIMEOUT * 1000): Promise<Dict> {
    this.spawn();
    this.seq += 1;
    const rid = this.seq;
    const promise = new Promise<Dict>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        rejectReq(new McpError(`MCP 调用超时（${method}，${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      this.pending.set(rid, { resolve: resolveReq, reject: rejectReq, timer });
    });
    try {
      this.write({ jsonrpc: "2.0", id: rid, method, params });
    } catch (e) {
      const slot = this.pending.get(rid);
      if (slot) {
        clearTimeout(slot.timer);
        this.pending.delete(rid);
        slot.reject(e as Error);
      }
    }
    return promise;
  }

  notify(method: string, params: Dict = {}): void {
    try {
      this.write({ jsonrpc: "2.0", method, params });
    } catch {
      /* 通知失败不阻断 */
    }
  }

  close(): void {
    this.closed = true;
    this.failAll(`MCP server「${this.name}」已关闭`);
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      const sink = proc.stdin as { end(): void };
      sink.end();
    } catch {
      /* ignore */
    }
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- HTTP

class HttpLink implements Link {
  spec: Dict;
  name: string;
  private seq = 0;
  private sessionId = "";

  constructor(spec: Dict) {
    this.spec = spec;
    this.name = str(spec["name"]) || "test";
  }

  private headers(): Record<string, string> {
    const out: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (isDict(this.spec["headers"])) {
      for (const [k, v] of Object.entries(this.spec["headers"])) out[k] = str(v);
    }
    if (this.sessionId) out["Mcp-Session-Id"] = this.sessionId;
    return out;
  }

  private pick(resp: Response, body: string, rid: number): Dict | null {
    if (str(resp.headers.get("Content-Type")).toLowerCase().includes("text/event-stream")) {
      let fallback: Dict | null = null;
      for (const raw of body.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line.startsWith("data:")) continue;
        let msg: Dict;
        try {
          const parsed = JSON.parse(line.slice(5).trim()) as unknown;
          if (!isDict(parsed) || !("result" in parsed || "error" in parsed)) continue;
          msg = parsed;
        } catch {
          continue;
        }
        if (Number(msg["id"]) === rid) return msg;
        if (msg["id"] === undefined && !fallback) fallback = msg;
      }
      return fallback;
    }
    let data: unknown;
    try {
      data = JSON.parse(body) as unknown;
    } catch {
      return null;
    }
    if (Array.isArray(data)) {
      for (const msg of data) {
        if (isDict(msg) && Number(msg["id"]) === rid) return msg;
      }
      return data.length && isDict(data[0]) ? data[0] as Dict : null;
    }
    return isDict(data) ? data : null;
  }

  async request(method: string, params: Dict = {}, timeoutMs = DEFAULT_TIMEOUT * 1000): Promise<Dict> {
    this.seq += 1;
    const rid = this.seq;
    const payload = JSON.stringify({ jsonrpc: "2.0", id: rid, method, params });
    let resp: Response;
    try {
      resp = await fetch(str(this.spec["url"]), {
        method: "POST", headers: this.headers(), body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new McpError(`MCP HTTP 请求失败：${(e as Error).message}`);
    }
    const sid = resp.headers.get("Mcp-Session-Id");
    if (sid) this.sessionId = sid;
    const body = await resp.text();
    if (resp.status >= 400) {
      throw new McpError(`MCP HTTP ${resp.status}：${body.slice(0, 300)}`);
    }
    const msg = this.pick(resp, body, rid);
    if (!msg) throw new McpError(`MCP HTTP 响应里没有 id=${rid} 的结果`);
    if ("error" in msg) throw new McpError(errText(msg["error"]));
    return isDict(msg["result"]) ? msg["result"] as Dict : {};
  }

  async notify(method: string, params: Dict = {}): Promise<void> {
    try {
      await this.request(method, params, 10_000);
    } catch {
      /* 通知失败不阻断 */
    }
  }

  close(): void {
    /* HTTP 无长连接 */
  }
}

// ---------------------------------------------------------------- 对外

async function listTools(link: Link, timeoutMs: number): Promise<Dict[]> {
  const out: Dict[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i += 1) {
    const res = await link.request("tools/list", cursor ? { cursor } : {}, timeoutMs);
    if (Array.isArray(res["tools"])) {
      for (const t of res["tools"]) if (isDict(t)) out.push(t);
    }
    cursor = res["nextCursor"] ? str(res["nextCursor"]) : undefined;
    if (!cursor) break;
  }
  return out;
}

/** 设置页「测试连接」：返回 [ok, 文本]。 */
export async function testServer(sp: unknown): Promise<[boolean, string]> {
  const raw = isDict(sp) ? { ...sp } : {};
  const spec: Dict = { ...raw, name: str(raw["name"]) || "test" };
  let transport = str(raw["transport"]).toLowerCase();
  if (!transport) transport = raw["url"] ? "http" : "stdio";
  spec["transport"] = transport;
  const timeoutMs = timeoutOf(spec) * 1000;
  const link: Link = transport === "http" ? new HttpLink(spec) : new StdioLink(spec);
  try {
    await link.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "galgame-monster", version: "1.0" },
    }, timeoutMs);
    await link.notify("initialized", {});
    const tools = await listTools(link, timeoutMs);
    const names = tools.slice(0, 8).map((t) => str(t["name"])).join("、") || "（无）";
    return [true, `连接成功，发现 ${tools.length} 个工具：${names}`];
  } catch (e) {
    return [false, (e as Error).message];
  } finally {
    link.close();
  }
}
