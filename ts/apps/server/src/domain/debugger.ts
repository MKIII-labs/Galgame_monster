/**
 * 轻量调试会话：Node 走 CDP Inspector，Python 走 debugpy 的 DAP。
 *
 * 对齐 app/debugger.py：
 * - 每个会话最多一个调试进程；program 必须位于沙箱内；
 * - 调试器是可选能力：debugpy 未安装时给出明确安装提示；
 * - 只暴露 IDE 需要的动作：断点、继续、单步、调用栈、作用域变量、求值、停止。
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { realPath } from "./agent/sandbox.ts";

type Dict = Record<string, unknown>;

export class DebugError extends Error {}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function intOf(v: unknown, fb = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fb;
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** CDP / DAP 的变量值 → 展示字符串。 */
function valueText(v: unknown): string {
  if (!isDict(v)) return str(v);
  if ("value" in v) return str(v["value"]);
  return str(v["description"] ?? v["type"] ?? "");
}

function relOf(root: string, abs: string): string {
  const r = relative(root, abs);
  if (!r || r.startsWith("..")) return "";
  return r.split(sep).join("/");
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function killTree(proc: { pid?: number; kill(): void }): void {
  const pid = proc.pid;
  try {
    if (process.platform === "win32" && pid) {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore", windowsHide: true,
      });
      return;
    }
  } catch {
    /* 退回 kill */
  }
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
}

interface Session {
  language: string;
  breakpoints: Dict;
  start(): Promise<void>;
  state(): Promise<Dict>;
  action(act: string): Promise<void>;
  evaluate(expression: string, frameId: string): Promise<Dict>;
  setBreakpoints(mapping: Dict): Promise<void>;
  stop(): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------- Node / CDP

class NodeSession implements Session {
  language = "node";
  root: string;
  program: string;
  args: string[];
  breakpoints: Dict;
  stopOnEntry: boolean;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private ws: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<number, {
    resolve(v: Dict): void;
    reject(e: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private scripts = new Map<string, string>();
  private paused: Dict | null = null;
  private stdout: string[] = [];
  private stderr: string[] = [];

  constructor(root: string, program: string, args: string[], breakpoints: Dict, stopOnEntry: boolean) {
    this.root = root;
    this.program = program;
    this.args = args;
    this.breakpoints = breakpoints;
    this.stopOnEntry = stopOnEntry;
  }

  async start(): Promise<void> {
    const node = Bun.which("node") ?? "node";
    const port = await freePort();
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn({
        cmd: [node, `--inspect-brk=127.0.0.1:${port}`, this.program, ...this.args],
        cwd: this.root, stdout: "pipe", stderr: "pipe",
      });
    } catch (e) {
      throw new DebugError(`启动 node 失败：${(e as Error).message}`);
    }
    this.proc = proc;
    this.readStdout();
    const url = await this.waitWsUrl(proc);
    if (!url) {
      this.stop();
      const tail = this.stderr.slice(-3).join(" / ") || "超时";
      throw new DebugError(`Node 调试端口没有启动：${tail}`);
    }
    try {
      this.ws = await connectWs(url);
    } catch (e) {
      this.stop();
      throw e instanceof DebugError ? e : new DebugError(`调试连接失败：${(e as Error).message}`);
    }
    this.ws.addEventListener("message", (ev) => this.onMessage(ev.data));
    this.ws.addEventListener("close", () => this.failAll("调试连接已关闭"));
    await this.request("Runtime.enable");
    await this.request("Debugger.enable");
    await this.setBreakpoints(this.breakpoints);
    // --inspect-brk 会停在「等待调试器」；必须显式放行才会到第一行断点
    await this.request("Runtime.runIfWaitingForDebugger");
    await this.waitPaused(3000);
    if (!this.stopOnEntry) await this.request("Debugger.resume");
  }

  private async waitWsUrl(proc: ReturnType<typeof Bun.spawn>): Promise<string> {
    const stream = proc.stderr as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let url = "";
    const deadline = Date.now() + 10_000;
    while (!url && Date.now() < deadline) {
      let res: { done: boolean; value?: Uint8Array };
      try {
        res = await reader.read();
      } catch {
        break;
      }
      if (res.done) break;
      buf += dec.decode(res.value ?? new Uint8Array(), { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        this.pushStderr(line);
        const m = /(ws:\/\/\S+)/.exec(line);
        if (m) url = m[1];
      }
    }
    // 继续读剩余 stderr（不阻塞）
    void (async () => {
      for (;;) {
        let res: { done: boolean; value?: Uint8Array };
        try {
          res = await reader.read();
        } catch {
          break;
        }
        if (res.done) break;
        buf += dec.decode(res.value ?? new Uint8Array(), { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) this.pushStderr(line.trim());
      }
    })();
    return url;
  }

  private pushStderr(line: string): void {
    this.stderr.push(line);
    if (this.stderr.length > 100) this.stderr.splice(0, this.stderr.length - 100);
  }

  private readStdout(): void {
    const proc = this.proc;
    if (!proc) return;
    void (async () => {
      const stream = proc.stdout as ReadableStream<Uint8Array>;
      const reader = stream.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        let res: { done: boolean; value?: Uint8Array };
        try {
          res = await reader.read();
        } catch {
          break;
        }
        if (res.done) break;
        buf += dec.decode(res.value ?? new Uint8Array(), { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          this.stdout.push(line);
          if (this.stdout.length > 100) this.stdout.splice(0, this.stdout.length - 100);
        }
      }
    })();
  }

  private failAll(message: string): void {
    for (const [id, slot] of Array.from(this.pending.entries())) {
      clearTimeout(slot.timer);
      this.pending.delete(id);
      slot.reject(new DebugError(message));
    }
  }

  private onMessage(data: unknown): void {
    let msg: Dict;
    try {
      msg = JSON.parse(String(data)) as Dict;
    } catch {
      return;
    }
    const rid = msg["id"];
    if (rid !== undefined && rid !== null) {
      const slot = this.pending.get(Number(rid));
      if (!slot) return;
      this.pending.delete(Number(rid));
      clearTimeout(slot.timer);
      const err = msg["error"];
      if (err) {
        slot.reject(new DebugError(
          `调试请求失败：${str(isDict(err) ? err["message"] : err) || JSON.stringify(err)}`,
        ));
        return;
      }
      slot.resolve(isDict(msg["result"]) ? msg["result"] as Dict : {});
      return;
    }
    const method = str(msg["method"]);
    const params = isDict(msg["params"]) ? msg["params"] : {};
    if (method === "Debugger.scriptParsed") {
      this.scripts.set(str(params["scriptId"]), str(params["url"]));
    } else if (method === "Debugger.paused") {
      this.paused = params;
    } else if (method === "Debugger.resumed") {
      this.paused = null;
    }
  }

  private request(method: string, params: Dict = {}, timeout = 15): Promise<Dict> {
    if (!this.ws) return Promise.reject(new DebugError("调试连接未建立"));
    this.seq += 1;
    const id = this.seq;
    return new Promise<Dict>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new DebugError(`调试请求超时：${method}`));
      }, timeout * 1000);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      try {
        this.ws?.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(new DebugError(`发送调试请求失败：${(e as Error).message}`));
      }
    });
  }

  private async waitPaused(timeout: number): Promise<boolean> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && !this.paused) await sleep(50);
    return Boolean(this.paused);
  }

  private frames(): Dict[] {
    const out: Dict[] = [];
    const callFrames = Array.isArray(this.paused?.["callFrames"])
      ? this.paused?.["callFrames"] as Dict[] : [];
    for (const f of callFrames) {
      const loc = isDict(f["location"]) ? f["location"] as Dict : {};
      const url = str(f["url"]) || this.scripts.get(str(loc["scriptId"])) || "";
      let rel = "";
      if (url.startsWith("file://")) {
        try {
          rel = relOf(this.root, decodeURIComponent(new URL(url).pathname).replace(/^\/([A-Za-z]:)/, "$1"));
        } catch {
          rel = "";
        }
      }
      out.push({
        id: f["callFrameId"],
        name: str(f["functionName"]) || "(anonymous)",
        path: rel,
        line: intOf(loc["lineNumber"], 0) + 1,
        _scopes: Array.isArray(f["scopeChain"]) ? f["scopeChain"] as Dict[] : [],
      });
    }
    return out;
  }

  private async scopes(frame: Dict | undefined): Promise<Dict[]> {
    const out: Dict[] = [];
    if (!frame) return out;
    for (const sc of (frame["_scopes"] as Dict[] | undefined) ?? []) {
      const obj = isDict(sc["object"]) ? sc["object"] : {};
      const oid = str(obj["objectId"]);
      if (!oid) continue;
      let res: Dict;
      try {
        res = await this.request("Runtime.getProperties", { objectId: oid, ownProperties: true });
      } catch {
        continue;
      }
      const vals: Dict[] = [];
      const props = Array.isArray(res["result"]) ? res["result"] as Dict[] : [];
      for (const prop of props.slice(0, 60)) {
        const name = str(prop["name"]);
        if (!name || name === "__proto__") continue;
        const val = isDict(prop["value"]) ? prop["value"] as Dict : {};
        vals.push({ name, value: valueText(val), type: str(val["type"]) });
      }
      out.push({ name: str(sc["type"]) || "scope", variables: vals });
    }
    return out;
  }

  async state(): Promise<Dict> {
    const frames = this.frames();
    return {
      ok: true,
      running: Boolean(this.proc && this.proc.exitCode === null),
      paused: Boolean(this.paused),
      language: "node",
      frames: frames.map((f) => ({
        id: f["id"], name: f["name"], path: f["path"], line: f["line"],
      })),
      scopes: await this.scopes(frames[0]),
      output: (this.stdout.concat(this.stderr)).slice(-40),
    };
  }

  async action(act: string): Promise<void> {
    if (act === "pause") {
      await this.request("Debugger.pause");
      await this.waitPaused(4000);
      return;
    }
    const method = ({
      continue: "Debugger.resume", next: "Debugger.stepOver",
      step_in: "Debugger.stepInto", step_out: "Debugger.stepOut",
    } as Record<string, string>)[act];
    if (!method) throw new DebugError(`未知调试动作：${act}`);
    if (act === "continue") {
      await this.request(method);
      this.paused = null;
      return;
    }
    if (!this.paused) return;
    this.paused = null;
    await this.request(method);
    await this.waitPaused(4000);
  }

  async evaluate(expression: string, frameId = ""): Promise<Dict> {
    const frames = this.frames();
    if (!frames.length) throw new DebugError("当前没有暂停的栈帧");
    const fid = frameId || str(frames[0]["id"]);
    const res = await this.request("Debugger.evaluateOnCallFrame", {
      callFrameId: fid, expression, returnByValue: true,
    });
    return { ok: true, value: valueText(res["result"]) };
  }

  async setBreakpoints(mapping: Dict): Promise<void> {
    for (const [rel, rawLines] of Object.entries(mapping ?? {})) {
      const path = join(this.root, rel);
      const lines = Array.isArray(rawLines) ? rawLines.map((v) => intOf(v)) : [];
      const first = lines.length ? Math.max(0, lines[0] - 1) : 0;
      await this.request("Debugger.setBreakpointByUrl", {
        url: pathToFileURL(path).href, lineNumber: first,
      });
      // CDP 没有「一次设置多行」的接口，逐行设置
      for (const line of lines.slice(1)) {
        await this.request("Debugger.setBreakpointByUrl", {
          url: pathToFileURL(path).href, lineNumber: Math.max(0, line - 1),
        });
      }
    }
  }

  stop(): void {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.failAll("调试会话已停止");
    const proc = this.proc;
    this.proc = null;
    if (proc && proc.exitCode === null) killTree(proc);
  }
}

function connectWs(url: string, timeoutMs = 20_000): Promise<WebSocket> {
  return new Promise<WebSocket>((resolveWs, rejectWs) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      rejectWs(new DebugError(`调试连接失败：${(e as Error).message}`));
      return;
    }
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      rejectWs(new DebugError("调试连接超时"));
    }, timeoutMs);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolveWs(ws);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      rejectWs(new DebugError("调试连接失败"));
    });
  });
}

// ---------------------------------------------------------------- Python / DAP

function pythonExe(): string {
  return String(process.env.GM_PYTHON ?? "").trim() || "python";
}

function debugpyAvailable(): boolean {
  try {
    const res = spawnSync(
      pythonExe(),
      ["-c", "import importlib.util,sys;sys.exit(0 if importlib.util.find_spec('debugpy') else 1)"],
      { timeout: 5000, windowsHide: true, stdio: "ignore" },
    );
    return res.status === 0;
  } catch {
    return false;
  }
}

class PySession implements Session {
  language = "python";
  root: string;
  program: string;
  args: string[];
  breakpoints: Dict;
  stopOnEntry: boolean;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private sock: Socket | null = null;
  private seq = 0;
  private pending = new Map<number, {
    resolve(v: Dict): void;
    reject(e: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private stopped: Dict | null = null;
  private threadId: number | null = null;
  private output: string[] = [];
  private stderr: string[] = [];
  private dead = "";

  constructor(root: string, program: string, args: string[], breakpoints: Dict, stopOnEntry: boolean) {
    this.root = root;
    this.program = program;
    this.args = args;
    this.breakpoints = breakpoints;
    this.stopOnEntry = stopOnEntry;
  }

  async start(): Promise<void> {
    if (!debugpyAvailable()) {
      throw new DebugError("未安装 debugpy：请先运行 `python -m pip install debugpy`");
    }
    const port = await freePort();
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn({
        cmd: [
          pythonExe(), "-m", "debugpy", "--listen", `127.0.0.1:${port}`,
          "--wait-for-client", this.program, ...this.args,
        ],
        cwd: this.root, stdout: "pipe", stderr: "pipe",
      });
    } catch (e) {
      throw new DebugError(`启动 debugpy 失败：${(e as Error).message}`);
    }
    this.proc = proc;
    this.readOutput();
    this.readStderr();
    const sock = await this.connectWithRetry(proc, port);
    if (!sock) {
      this.stop();
      throw new DebugError("debugpy 没有监听调试端口（可能启动失败）");
    }
    this.sock = sock;
    this.readSocket(sock);
    await this.request("initialize", {
      clientID: "galgame-monster", adapterID: "python",
      pathFormat: "path", linesStartAt1: true, columnsStartAt1: true,
      supportsRunInTerminalRequest: false,
    });
    await this.request("launch", {
      program: this.program, cwd: this.root, args: this.args,
      justMyCode: false, console: "internalConsole",
    });
    await this.setBreakpoints(this.breakpoints);
    await this.request("configurationDone");
    if (!this.stopOnEntry) await this.action("continue");
  }

  private async connectWithRetry(
    proc: ReturnType<typeof Bun.spawn>, port: number,
  ): Promise<Socket | null> {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const got = await new Promise<Socket | null>((resolveSock) => {
        const sock = connect({ host: "127.0.0.1", port });
        const timer = setTimeout(() => {
          sock.destroy();
          resolveSock(null);
        }, 1000);
        sock.once("connect", () => {
          clearTimeout(timer);
          resolveSock(sock);
        });
        sock.once("error", () => {
          clearTimeout(timer);
          sock.destroy();
          resolveSock(null);
        });
      });
      if (got) return got;
      if (proc.exitCode !== null) return null;
      await sleep(100);
    }
    return null;
  }

  private readOutput(): void {
    const proc = this.proc;
    if (!proc) return;
    void (async () => {
      const stream = proc.stdout as ReadableStream<Uint8Array>;
      const reader = stream.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        let res: { done: boolean; value?: Uint8Array };
        try {
          res = await reader.read();
        } catch {
          break;
        }
        if (res.done) break;
        buf += dec.decode(res.value ?? new Uint8Array(), { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          this.output.push(line);
          if (this.output.length > 100) this.output.splice(0, this.output.length - 100);
        }
      }
    })();
  }

  private readStderr(): void {
    const proc = this.proc;
    if (!proc) return;
    void (async () => {
      const stream = proc.stderr as ReadableStream<Uint8Array>;
      const reader = stream.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        let res: { done: boolean; value?: Uint8Array };
        try {
          res = await reader.read();
        } catch {
          break;
        }
        if (res.done) break;
        buf += dec.decode(res.value ?? new Uint8Array(), { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          this.stderr.push(line);
          if (this.stderr.length > 100) this.stderr.splice(0, this.stderr.length - 100);
        }
      }
    })();
  }

  /** DAP：Content-Length 头 + JSON 体。 */
  private readSocket(sock: Socket): void {
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) break;
        const head = buf.subarray(0, idx).toString("ascii");
        const m = /content-length:\s*(\d+)/i.exec(head);
        const n = m ? Number(m[1]) : 0;
        if (!n || n > 64 * 1024 * 1024) {
          this.dead = "读取失败：非法 Content-Length";
          this.failAll(this.dead);
          return;
        }
        if (buf.length < idx + 4 + n) break;
        const body = buf.subarray(idx + 4, idx + 4 + n);
        buf = buf.subarray(idx + 4 + n);
        try {
          this.onMessage(JSON.parse(body.toString("utf8")) as Dict);
        } catch {
          /* 单条坏帧忽略 */
        }
      }
    });
    sock.on("close", () => {
      this.dead = "调试连接已关闭";
      this.failAll(this.dead);
    });
    sock.on("error", (e) => {
      this.dead = `读取失败：${e.message}`;
      this.failAll(this.dead);
    });
  }

  private failAll(message: string): void {
    for (const [seq, slot] of Array.from(this.pending.entries())) {
      clearTimeout(slot.timer);
      this.pending.delete(seq);
      slot.reject(new DebugError(message));
    }
  }

  private onMessage(msg: Dict): void {
    if (msg["type"] === "response") {
      const slot = this.pending.get(Number(msg["request_seq"]));
      if (!slot) return;
      this.pending.delete(Number(msg["request_seq"]));
      clearTimeout(slot.timer);
      slot.resolve(msg);
      return;
    }
    if (msg["type"] !== "event") return;
    const ev = str(msg["event"]);
    const body = isDict(msg["body"]) ? msg["body"] as Dict : {};
    if (ev === "stopped") {
      this.stopped = body;
      this.threadId = intOf(body["threadId"], 1);
    } else if (ev === "continued") {
      this.stopped = null;
    } else if (ev === "output") {
      const text = str(body["output"]).replace(/\s+$/, "");
      if (text) {
        this.output.push(text);
        if (this.output.length > 100) this.output.splice(0, this.output.length - 100);
      }
    }
  }

  private request(command: string, args: Dict = {}, timeout = 15): Promise<Dict> {
    if (!this.sock) return Promise.reject(new DebugError("调试连接未建立"));
    this.seq += 1;
    const seq = this.seq;
    return new Promise<Dict>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        rejectReq(new DebugError(`调试请求超时：${command}`));
      }, timeout * 1000);
      this.pending.set(seq, { resolve: resolveReq, reject: rejectReq, timer });
      const payload = Buffer.from(JSON.stringify({
        seq, type: "request", command, arguments: args,
      }), "utf8");
      const head = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, "ascii");
      try {
        this.sock?.write(Buffer.concat([head, payload]));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(seq);
        rejectReq(new DebugError(`发送调试请求失败：${(e as Error).message}`));
      }
    }).then((msg) => {
      const res = msg as Dict;
      if (!res["success"]) {
        const text = str(res["message"]) || `调试请求失败：${command}`;
        throw new DebugError(text);
      }
      return isDict(res["body"]) ? res["body"] as Dict : {};
    });
  }

  private async waitStopped(timeout: number): Promise<boolean> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && !this.stopped) await sleep(50);
    return Boolean(this.stopped);
  }

  async setBreakpoints(mapping: Dict): Promise<void> {
    for (const [rel, rawLines] of Object.entries(mapping ?? {})) {
      const path = join(this.root, rel);
      const lines = Array.isArray(rawLines) ? rawLines.map((v) => intOf(v)) : [];
      await this.request("setBreakpoints", {
        source: { path },
        breakpoints: lines.map((line) => ({ line })),
      });
    }
  }

  async action(act: string): Promise<void> {
    if (act === "pause") {
      await this.request("pause", { threadId: this.threadId ?? 1 });
      await this.waitStopped(4000);
      return;
    }
    const cmd = ({
      continue: "continue", next: "next", step_in: "stepIn", step_out: "stepOut",
    } as Record<string, string>)[act];
    if (!cmd) throw new DebugError(`未知调试动作：${act}`);
    const tid = intOf(this.stopped?.["threadId"], this.threadId ?? 1);
    if (act === "continue") {
      await this.request(cmd, { threadId: tid });
      this.stopped = null;
      return;
    }
    if (!this.stopped) return;
    this.stopped = null;
    await this.request(cmd, { threadId: tid });
    await this.waitStopped(4000);
  }

  private async frames(): Promise<Dict[]> {
    if (!this.stopped) return [];
    const body = await this.request("stackTrace", {
      threadId: intOf(this.stopped["threadId"], 1), startFrame: 0, levels: 20,
    });
    const out: Dict[] = [];
    for (const f of (Array.isArray(body["stackFrames"]) ? body["stackFrames"] as Dict[] : [])) {
      const src = isDict(f["source"]) ? f["source"] : {};
      const path = str(src["path"]);
      out.push({
        id: f["id"], name: str(f["name"]) || "(module)",
        path: path ? relOf(this.root, path) : "", line: intOf(f["line"], 1),
      });
    }
    return out;
  }

  private async scopes(frame: Dict | undefined): Promise<Dict[]> {
    if (!frame) return [];
    const body = await this.request("scopes", { frameId: frame["id"] });
    const out: Dict[] = [];
    for (const sc of (Array.isArray(body["scopes"]) ? body["scopes"] as Dict[] : [])) {
      const ref = intOf(sc["variablesReference"], 0);
      if (!ref) continue;
      const vals: Dict[] = [];
      try {
        const vb = await this.request("variables", { variablesReference: ref });
        for (const v of (Array.isArray(vb["variables"]) ? vb["variables"] as Dict[] : []).slice(0, 80)) {
          vals.push({
            name: str(v["name"]), value: str(v["value"]), type: str(v["type"]),
          });
        }
      } catch {
        /* 单个作用域失败不影响其他 */
      }
      out.push({ name: str(sc["name"]) || "scope", variables: vals });
    }
    return out;
  }

  async state(): Promise<Dict> {
    const frames = await this.frames();
    return {
      ok: true,
      running: Boolean(this.proc && this.proc.exitCode === null),
      paused: Boolean(this.stopped),
      language: "python",
      frames,
      scopes: await this.scopes(frames[0]),
      output: (this.output.concat(this.stderr)).slice(-40),
    };
  }

  async evaluate(expression: string, frameId = ""): Promise<Dict> {
    const frames = await this.frames();
    const args: Dict = { expression, context: "watch" };
    if (frameId) args["frameId"] = intOf(frameId);
    else if (frames.length) args["frameId"] = frames[0]["id"];
    const body = await this.request("evaluate", args);
    return { ok: true, value: str(body["result"]) };
  }

  stop(): void {
    if (this.sock) {
      try {
        this.request("disconnect", { terminateDebuggee: true }, 3).catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
    try {
      this.sock?.destroy();
    } catch {
      /* ignore */
    }
    this.sock = null;
    this.failAll("调试会话已停止");
    const proc = this.proc;
    this.proc = null;
    if (proc && proc.exitCode === null) killTree(proc);
  }
}

// ---------------------------------------------------------------- 会话注册表

const SESSIONS = new Map<string, Session>();

export interface StartOptions {
  language?: string;
  breakpoints?: Dict;
  stopOnEntry?: boolean;
}

export async function start(
  sid: string,
  sandbox: unknown,
  program: unknown,
  args: unknown = [],
  opts: StartOptions = {},
): Promise<Dict> {
  const root = realPath(str(sandbox));
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!root || !isDir) throw new DebugError("沙箱目录不可用");
  const programText = str(program).trim();
  const full = realPath(isAbsolute(programText) ? programText : join(root, programText));
  if (!(full === root || full.startsWith(root + sep)) || !existsSync(full)
    || !statSync(full).isFile()) {
    throw new DebugError(`程序必须位于沙箱内：${programText}`);
  }
  let lang = str(opts.language).toLowerCase();
  if (!lang) lang = /\.pyw?$/i.test(full) ? "python" : "node";
  stop(sid);
  const list = Array.isArray(args) ? args.map((v) => str(v)) : [];
  const breakpoints = isDict(opts.breakpoints) ? opts.breakpoints : {};
  const sess: Session = lang === "python"
    ? new PySession(root, full, list, breakpoints, Boolean(opts.stopOnEntry))
    : new NodeSession(root, full, list, breakpoints, Boolean(opts.stopOnEntry));
  await sess.start();
  SESSIONS.set(sid, sess);
  return { ok: true, language: lang, program: relOf(root, full) };
}

export function get(sid: string): Session | undefined {
  return SESSIONS.get(sid);
}

export async function state(sid: string): Promise<Dict> {
  const sess = get(sid);
  if (!sess) {
    return {
      ok: true, running: false, paused: false, frames: [], scopes: [],
      language: "", output: [],
    };
  }
  return sess.state();
}

export async function setBreakpoints(sid: string, mapping: Dict): Promise<Dict> {
  const sess = get(sid);
  if (!sess) return { ok: false, error: "没有进行中的调试会话" };
  sess.breakpoints = mapping ?? {};
  await sess.setBreakpoints(sess.breakpoints);
  return { ok: true };
}

export async function action(sid: string, act: string): Promise<Dict> {
  const sess = get(sid);
  if (!sess) return { ok: false, error: "没有进行中的调试会话" };
  await sess.action(act);
  return { ok: true };
}

export async function evaluate(sid: string, expression: string, frameId = ""): Promise<Dict> {
  const sess = get(sid);
  if (!sess) return { ok: false, error: "没有进行中的调试会话" };
  return sess.evaluate(expression, frameId);
}

export function stop(sid: string): Dict {
  const sess = SESSIONS.get(sid);
  SESSIONS.delete(sid);
  if (sess) sess.stop();
  return { ok: true };
}
