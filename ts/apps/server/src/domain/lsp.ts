/**
 * pyright 语言服务器客户端（LSP over stdio），对齐 app/lsp.py。
 *
 * - 一个沙箱一个会话（最多 2 个，按最久未用淘汰）；懒启动。
 * - 全量同步：didOpen / didChange 都发整篇，避免增量 range 映射出错。
 * - 失败隔离：所有异常收敛成 Unavailable，绝不让 LSP 拖垮上层。
 * - 只做本机：路径必须落在沙箱内；重命名只出方案，写盘交给调用方复用撤销栈。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readTextFile } from "./agent/io.ts";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { realPath } from "./agent/sandbox.ts";

type Dict = Record<string, unknown>;

export const REQ_TIMEOUT = 25;
export const START_TIMEOUT = 120;
export const DIAG_WAIT = 10;
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_DIAG_FILES = 60;
export const MAX_DIAG_ITEMS = 80;
export const MAX_REFERENCES = 50;
export const MAX_SESSIONS = 2;
export const MAX_SYMBOLS = 120;

const NOISE_CODES = new Set([
  "reportMissingImports", "reportMissingModuleSource", "reportMissingTypeStubs",
]);

const EXCLUDE = [
  "**/node_modules/**", "**/.git/**", "**/__pycache__/**",
  "**/venv/**", "**/.venv/**", "**/dist/**", "**/build/**",
];

const SKIP_DIRS = new Set([
  ".git", "node_modules", "__pycache__", "venv", ".venv", "dist", "build",
]);

export class Unavailable extends Error {}

let launcherOverride: string[] | null = null;

/** 测试用：注入一个假的 LSP 启动命令（null 恢复默认）。 */
export function setLauncherForTest(cmd: string[] | null): void {
  launcherOverride = cmd;
}

// ---------------------------------------------------------------- 路径与启动

function which(name: string): string {
  try {
    return Bun.which(name) ?? "";
  } catch {
    return "";
  }
}

export function uriOf(path: string): string {
  return pathToFileURL(resolve(path)).href;
}

export function pathOf(uri: unknown): string {
  try {
    const u = new URL(String(uri ?? ""));
    if (u.protocol !== "file:") return "";
    return fileURLToPath(u);
  } catch {
    return "";
  }
}

function diagKey(uri: unknown): string {
  const p = pathOf(uri);
  if (!p) return String(uri ?? "");
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/** 返回启动命令。优先本机 pyright-langserver，否则用 npx 临时拉取。 */
function launcher(): string[] {
  if (launcherOverride) return [...launcherOverride];
  for (const name of ["pyright-langserver.cmd", "pyright-langserver", "pyright-langserver.bat"]) {
    const p = which(name);
    if (p) return [p, "--stdio"];
  }
  const npx = which("npx.cmd") || which("npx");
  if (!npx) return [];
  return [
    npx, "--yes", "--registry=https://registry.npmmirror.com",
    "-p", "pyright", "pyright-langserver", "--stdio",
  ];
}

/** 有没有可用的启动方式（不代表能立刻起来：npx 首次要下载）。 */
export function lspAvailable(): boolean {
  return launcher().length > 0;
}

function intOf(v: unknown, fb = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fb;
}

function langOf(path: string): string {
  const ext = extname(path).toLowerCase();
  return ({
    ".py": "python", ".pyi": "python",
    ".ts": "typescript", ".tsx": "typescriptreact",
    ".js": "javascript", ".jsx": "javascriptreact",
    ".json": "json", ".md": "markdown",
  } as Record<string, string>)[ext] ?? "plaintext";
}

/** 读源码文本：按 UTF-8 / GB18030 自动识别，避免中文 Windows 老项目乱码。 */
export function readText(path: string): string {
  try {
    return readTextFile(path, MAX_FILE_BYTES).text;
  } catch {
    return "";
  }
}

/** 「第几行 + 符号名」换算成 LSP 需要的 character（0 基）。 */
function symbolColumn(text: string, lineNo: number, symbol: string): [number, number] {
  const lines = text.split(/\r?\n/);
  const idx = Math.max(0, Math.min(intOf(lineNo, 1) - 1, lines.length - 1));
  const line = lines.length ? lines[idx] : "";
  if (symbol) {
    const at = line.indexOf(symbol);
    if (at >= 0) return [idx, at];
  }
  return [idx, line.length - line.trimStart().length];
}

/** 光标位置 → [line0, char0]：前端给了列就用列，否则按符号名找一次。 */
function caret(text: string, line: unknown, char: unknown, symbol: string): [number, number] {
  const c = intOf(char, 0);
  if (c > 0) return [intOf(line, 1) - 1, c - 1];
  return symbolColumn(text, intOf(line, 1), symbol);
}

// ---------------------------------------------------------------- 会话

interface PendingSlot {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface DiagEntry {
  version: number;
  items: unknown[];
  at: number;
}

export class LspSession {
  root: string;
  command: string[];
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private gen = 0;
  private seq = 0;
  private pending = new Map<number, PendingSlot>();
  private diags = new Map<string, DiagEntry>();
  private docs = new Map<string, { version: number; text: string }>();
  private stderr: string[] = [];
  private dead = "";
  lastUsed = Date.now() / 1000;

  constructor(root: string, command: string[] = []) {
    this.root = resolve(root);
    this.command = [...command];
  }

  // ---- 生命周期 ----

  /** 进程退出 / 会话关闭时立刻拒绝挂起请求，别让调用方干等 25s 超时。 */
  private rejectPending(reason: string): void {
    for (const [id, slot] of this.pending) {
      clearTimeout(slot.timer);
      slot.reject(new Unavailable(reason));
      this.pending.delete(id);
    }
  }

  async start(): Promise<void> {
    if (this.proc && this.proc.exitCode === null) return;
    const cmd = this.command.length ? this.command : launcher();
    if (!cmd.length) throw new Unavailable("找不到 Node / npx，无法启动 pyright-langserver");
    this.gen += 1;
    const gen = this.gen;
    this.dead = "";
    this.stderr = [];
    const env = { ...process.env, npm_config_registry: "https://registry.npmmirror.com" };
    try {
      this.proc = Bun.spawn({
        cmd, cwd: this.root, env,
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
    } catch (e) {
      throw new Unavailable(`启动 pyright 失败：${(e as Error).message}`);
    }
    void this.readLoop(gen);
    void this.errLoop(gen);
    try {
      await this.initialize();
    } catch (e) {
      this.stop();
      throw e;
    }
  }

  stop(): void {
    const p = this.proc;
    this.proc = null;
    this.gen += 1;
    this.rejectPending("pyright 会话已关闭");
    if (!p) return;
    try {
      if (process.platform === "win32" && p.pid) {
        spawnSync("taskkill", ["/F", "/T", "/PID", String(p.pid)], {
          stdio: "ignore", windowsHide: true,
        });
      } else {
        p.kill();
      }
    } catch {
      try {
        p.kill();
      } catch {
        /* ignore */
      }
    }
  }

  alive(): boolean {
    return Boolean(this.proc && this.proc.exitCode === null && !this.dead);
  }

  // ---- 收发 ----

  private send(payload: Dict): void {
    if (!this.proc || this.proc.exitCode !== null) {
      const tail = this.stderr.length ? `：${this.stderr[this.stderr.length - 1]}` : "";
      throw new Unavailable(`pyright 进程已退出${tail}`);
    }
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const head = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    const sink = this.proc.stdin as {
      write(data: Uint8Array): number;
      flush(): unknown;
    };
    try {
      sink.write(Buffer.concat([head, body]));
      sink.flush();
    } catch (e) {
      throw new Unavailable(`写入 pyright 失败：${(e as Error).message}`);
    }
  }

  private async readLoop(gen: number): Promise<void> {
    const stream = this.proc?.stdout as ReadableStream<Uint8Array> | undefined;
    if (!stream) return;
    const reader = stream.getReader();
    let buf = Buffer.alloc(0);
    while (gen === this.gen) {
      let res: { done: boolean; value?: Uint8Array };
      try {
        res = await reader.read();
      } catch (e) {
        this.dead = `读取失败：${(e as Error).message}`;
        if (gen === this.gen) this.rejectPending(`pyright 进程已退出：${this.dead}`);
        break;
      }
      if (res.done) {
        this.dead = "连接已关闭";
        if (gen === this.gen) this.rejectPending(`pyright 进程已退出：${this.dead}`);
        break;
      }
      buf = Buffer.concat([buf, Buffer.from(res.value ?? new Uint8Array())]);
      for (;;) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) break;
        const head = buf.subarray(0, idx).toString("ascii");
        const m = /content-length:\s*(\d+)/i.exec(head);
        const n = m ? Number(m[1]) : 0;
        if (!n || n > 64 * 1024 * 1024) {
          this.dead = "读取失败：非法 Content-Length";
          if (gen === this.gen) this.rejectPending(`pyright 进程已退出：${this.dead}`);
          return;
        }
        if (buf.length < idx + 4 + n) break;
        const body = buf.subarray(idx + 4, idx + 4 + n);
        buf = buf.subarray(idx + 4 + n);
        try {
          this.dispatch(JSON.parse(body.toString("utf8")) as Dict);
        } catch {
          /* 单条坏帧忽略 */
        }
      }
    }
  }

  private async errLoop(gen: number): Promise<void> {
    const stream = this.proc?.stderr as ReadableStream<Uint8Array> | undefined;
    if (!stream) return;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (gen === this.gen) {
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
        const text = line.trim();
        if (!text) continue;
        this.stderr.push(text);
        if (this.stderr.length > 20) this.stderr.splice(0, this.stderr.length - 20);
      }
    }
  }

  private dispatch(msg: Dict): void {
    // 服务端发来的请求：必须回应，否则 pyright 会一直等
    if (msg["method"] && msg["id"] !== undefined) {
      const method = String(msg["method"]);
      let result: unknown = null;
      if (method === "workspace/configuration") {
        const items = (((msg["params"] as Dict | undefined) ?? {})["items"] as unknown[]) ?? [];
        result = items.map(() => null);
      }
      try {
        this.send({ jsonrpc: "2.0", id: msg["id"], result });
      } catch {
        /* ignore */
      }
      return;
    }
    if (msg["method"] === "textDocument/publishDiagnostics") {
      const p = (msg["params"] as Dict | undefined) ?? {};
      const key = diagKey(p["uri"]);
      if (key) {
        this.diags.set(key, {
          version: intOf(p["version"], 0),
          items: Array.isArray(p["diagnostics"]) ? p["diagnostics"] as unknown[] : [],
          at: Date.now() / 1000,
        });
      }
      return;
    }
    const rid = msg["id"];
    if (rid === undefined || rid === null) return;   // 其他通知（$/progress 等）直接丢
    const slot = this.pending.get(Number(rid));
    if (!slot) return;
    this.pending.delete(Number(rid));
    clearTimeout(slot.timer);
    if (msg["error"]) {
      const err = (msg["error"] as Dict) ?? {};
      slot.reject(new Unavailable(
        `pyright 返回错误（${slot.method}）：${String(err["message"] ?? JSON.stringify(err))}`,
      ));
      return;
    }
    slot.resolve(msg["result"]);
  }

  request(method: string, params: unknown, timeout = REQ_TIMEOUT): Promise<unknown> {
    if (!this.alive()) {
      const tail = this.stderr.length ? `：${this.stderr[this.stderr.length - 1]}` : "";
      throw new Unavailable(`pyright 进程已退出${tail}`);
    }
    this.seq += 1;
    const id = this.seq;
    const promise = new Promise<unknown>((resolveOk, rejectErr) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectErr(new Unavailable(
          `pyright 响应超时（${method}，${Math.round(timeout)}s）`,
        ));
      }, timeout * 1000);
      this.pending.set(id, { method, resolve: resolveOk, reject: rejectErr, timer });
    });
    try {
      this.send({ jsonrpc: "2.0", id, method, params });
    } catch (e) {
      const slot = this.pending.get(id);
      if (slot) {
        clearTimeout(slot.timer);
        this.pending.delete(id);
      }
      throw e;
    }
    return promise.then((v) => {
      this.lastUsed = Date.now() / 1000;
      return v;
    });
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  // ---- 初始化 ----

  private async initialize(): Promise<void> {
    const rootUri = uriOf(this.root);
    await this.request("initialize", {
      processId: process.pid,
      clientInfo: { name: "galgame-monster" },
      rootPath: this.root,
      rootUri,
      capabilities: {
        textDocument: {
          synchronization: { dynamicRegistration: false, didSave: false },
          publishDiagnostics: { relatedInformation: true },
          definition: { linkSupport: false },
          references: {},
          rename: { prepareSupport: false },
        },
        workspace: { workspaceFolders: true, applyEdit: false },
      },
      workspaceFolders: [{
        uri: rootUri,
        name: basename(this.root) || "workspace",
      }],
      initializationOptions: {
        exclude: EXCLUDE,
        typeCheckingMode: "basic",
        autoSearchPaths: true,
        useLibraryCodeForTypes: true,
      },
    }, START_TIMEOUT);
    this.notify("initialized", {});
  }

  // ---- 文档同步 ----

  async sync(absPathIn: string): Promise<[string, number]> {
    const absPath = resolve(absPathIn);
    let text: string;
    try {
      text = readText(absPath);
    } catch (e) {
      throw new Unavailable(`读取文件失败：${(e as Error).message}`);
    }
    const uri = uriOf(absPath);
    const old = this.docs.get(absPath);
    if (!old) {
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: langOf(absPath), version: 1, text },
      });
      this.docs.set(absPath, { version: 1, text });
      return [uri, 1];
    }
    let version = old.version;
    if (old.text !== text) {
      version += 1;
      this.notify("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
      this.docs.set(absPath, { version, text });
    }
    return [uri, version];
  }

  async waitDiagnostics(uri: string, version: number, wait = DIAG_WAIT): Promise<DiagEntry> {
    const key = diagKey(uri);
    const deadline = Date.now() / 1000 + wait;
    let quietUntil = 0;
    while (Date.now() / 1000 < deadline) {
      const item = this.diags.get(key);
      if (item && item.version >= version) {
        if (item.items.length) return item;
        if (!quietUntil) quietUntil = Date.now() / 1000 + 0.5;
        else if (Date.now() / 1000 >= quietUntil) return item;
      }
      await Bun.sleep(50);
    }
    return this.diags.get(key) ?? { version: 0, items: [], at: 0 };
  }
}

// ---------------------------------------------------------------- 会话管理

const SESSIONS = new Map<string, LspSession>();
/** 同一沙箱并发创建会话时合并成一次启动，避免两个 pyright 抢同一个 key。 */
const STARTING = new Map<string, Promise<LspSession>>();

/** 取（必要时创建）某个沙箱的会话。 */
export async function session(rootIn: string, restart = false): Promise<LspSession> {
  const root = resolve(rootIn || "");
  if (!root || !existsSync(root) || !statSync(root).isDirectory()) {
    throw new Unavailable(`沙箱目录不存在：${rootIn || "（空）"}`);
  }
  const inflight = STARTING.get(root);
  if (inflight) return inflight;
  const s = SESSIONS.get(root);
  if (s && s.alive() && !restart) {
    s.lastUsed = Date.now() / 1000;
    return s;
  }
  const task = (async (): Promise<LspSession> => {
    if (s) s.stop();
    if (SESSIONS.size >= MAX_SESSIONS) {
      let victim: LspSession | null = null;
      for (const item of SESSIONS.values()) {
        if (!victim || item.lastUsed < victim.lastUsed) victim = item;
      }
      if (victim) {
        victim.stop();
        SESSIONS.delete(victim.root);
      }
    }
    const created = new LspSession(root);
    SESSIONS.set(root, created);
    try {
      await created.start();
    } catch (e) {
      if (SESSIONS.get(root) === created) SESSIONS.delete(root);
      throw e;
    }
    return created;
  })();
  STARTING.set(root, task);
  try {
    return await task;
  } finally {
    if (STARTING.get(root) === task) STARTING.delete(root);
  }
}

/** 退出时清理（测试里也用它，避免留下 node 进程）。 */
export function shutdown(): void {
  const items = [...SESSIONS.values()];
  SESSIONS.clear();
  STARTING.clear();
  for (const s of items) s.stop();
}

// 进程正常退出时顺手收掉 pyright；SIGKILL / 崩溃无法执行到这里，
// 由 stop() 里的 taskkill /T 在可控路径上兜底。
process.once("exit", () => {
  try {
    shutdown();
  } catch {
    /* 退出阶段不再抛错 */
  }
});

// ---------------------------------------------------------------- 结果整理

interface Loc {
  rel: string;
  line: number;
  col: number;
}

function relOf(root: string, absPath: string): string {
  const r = realPath(root);
  const p = realPath(absPath);
  if (p === r) return "";
  if (p.startsWith(r + sep)) return p.slice(r.length + 1).replace(/\\/g, "/");
  return absPath.replace(/\\/g, "/");
}

/** definition / references 的返回值统一成 [{rel,line,col}]（0 基）。 */
function collectLocations(root: string, result: unknown): Loc[] {
  if (!result) return [];
  const rows = Array.isArray(result) ? result : [result];
  const out: Loc[] = [];
  for (const it of rows) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
    const row = it as Dict;
    let loc: Dict = row;
    if (row["targetUri"]) {
      loc = {
        uri: row["targetUri"],
        range: row["targetSelectionRange"] ?? row["targetRange"],
      };
    }
    const abs = pathOf(loc["uri"]);
    if (!abs) continue;
    const start = (((loc["range"] as Dict | undefined) ?? {})["start"] as Dict | undefined) ?? {};
    out.push({
      rel: relOf(root, abs),
      line: intOf(start["line"], 0),
      col: intOf(start["character"], 0),
    });
  }
  return out;
}

function snippetAt(root: string, rel: string, line0: number, width: number): string {
  const src = readText(join(root, rel.split("/").join(sep))).split(/\r?\n/);
  if (line0 >= 0 && line0 < src.length) return "  " + src[line0].trim().slice(0, width);
  return "";
}

function markupText(contents: unknown): string {
  if (typeof contents === "string") return contents;
  if (contents && typeof contents === "object" && !Array.isArray(contents)) {
    const row = contents as Dict;
    return String(row["value"] ?? row["text"] ?? "");
  }
  if (Array.isArray(contents)) {
    return contents.map(markupText).filter(Boolean).join("\n");
  }
  return "";
}

interface FlatSymbol {
  depth: number;
  name: string;
  detail: string;
  line: number;
}

function flatSymbols(items: unknown, depth = 0, out: FlatSymbol[] = []): FlatSymbol[] {
  if (!Array.isArray(items)) return out;
  for (const it of items) {
    if (!it || typeof it !== "object" || Array.isArray(it) || out.length >= MAX_SYMBOLS) break;
    const row = it as Dict;
    const rng = (row["range"] as Dict | undefined)
      ?? (((row["location"] as Dict | undefined) ?? {})["range"] as Dict | undefined) ?? {};
    const line = intOf(((rng["start"] as Dict | undefined) ?? {})["line"], 0) + 1;
    out.push({
      depth, name: String(row["name"] ?? ""),
      detail: String(row["detail"] ?? ""), line,
    });
    flatSymbols(row["children"], depth + 1, out);
  }
  return out;
}

function splitLinesKeepEnds(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** 把 WorkspaceEdit 落到「每个文件的新内容」。返回 [files, 改动处数]。 */
function workspaceEdit(res: Dict, root: string): [Array<Dict>, number] {
  const editsByFile = new Map<string, Dict[]>();
  const changes = (res["changes"] as Dict | undefined) ?? {};
  for (const [uri, edits] of Object.entries(changes)) {
    const list = editsByFile.get(uri) ?? [];
    list.push(...(Array.isArray(edits) ? edits as Dict[] : []));
    editsByFile.set(uri, list);
  }
  const docChanges = Array.isArray(res["documentChanges"]) ? res["documentChanges"] as Dict[] : [];
  for (const ch of docChanges) {
    const td = (ch["textDocument"] as Dict | undefined) ?? {};
    const uri = String(td["uri"] ?? "");
    if (!uri) continue;
    const list = editsByFile.get(uri) ?? [];
    list.push(...(Array.isArray(ch["edits"]) ? ch["edits"] as Dict[] : []));
    editsByFile.set(uri, list);
  }

  const rootReal = realPath(root);
  const files: Dict[] = [];
  let total = 0;
  for (const [uri, edits] of editsByFile) {
    const target = pathOf(uri);
    if (!target || !existsSync(target) || !statSync(target).isFile()) continue;
    const targetReal = realPath(target);
    // 只允许改沙箱内的文件：WorkspaceEdit 可能包含库 / 系统路径
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) continue;
    const src = readText(target);
    const lines = splitLinesKeepEnds(src);
    if (!lines.length) continue;
    // 从后往前改，前面的位置才不会被位移带偏
    const ordered = [...edits].sort((a, b) => {
      const sa = (((a["range"] as Dict | undefined) ?? {})["start"] as Dict | undefined) ?? {};
      const sb = (((b["range"] as Dict | undefined) ?? {})["start"] as Dict | undefined) ?? {};
      const la = intOf(sa["line"], 0);
      const lb = intOf(sb["line"], 0);
      if (la !== lb) return lb - la;
      return intOf(sb["character"], 0) - intOf(sa["character"], 0);
    });
    for (const e of ordered) {
      const rng = (e["range"] as Dict | undefined) ?? {};
      const st = (rng["start"] as Dict | undefined) ?? {};
      const en = (rng["end"] as Dict | undefined) ?? {};
      const l1 = intOf(st["line"], 0);
      const c1 = intOf(st["character"], 0);
      const l2 = intOf(en["line"], 0);
      const c2 = intOf(en["character"], 0);
      if (l1 >= lines.length || l2 >= lines.length) continue;
      const head = lines[l1].slice(0, c1);
      const tail = lines[l2].slice(c2);
      lines.splice(l1, l2 - l1 + 1, head + String(e["newText"] ?? "") + tail);
      total += 1;
    }
    const newText = lines.join("");
    if (newText !== src) {
      files.push({
        path: target, old: src, new: newText, rel: relOf(root, target),
      });
    }
  }
  return [files, total];
}

function nameUsedElsewhere(root: string, absPath: string, symbol: string): boolean {
  if (!symbol) return false;
  const pat = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  let seen = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop() as string;
    let entries: Array<{ name: string; isDir: boolean; full: string }> = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true }).map((d) => ({
        name: d.name, isDir: d.isDirectory(), full: join(dir, d.name),
      }));
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isDir) {
        if (!SKIP_DIRS.has(ent.name)) stack.push(ent.full);
        continue;
      }
      const full = ent.full;
      if (resolve(full).toLowerCase() === resolve(absPath).toLowerCase()) continue;
      if (![".py", ".pyi"].includes(extname(ent.name).toLowerCase())) continue;
      try {
        const size = statSync(full).size;
        if (size > 0 && size <= MAX_FILE_BYTES && pat.test(readText(full))) {
          return true;
        }
      } catch {
        continue;
      }
      seen += 1;
      if (seen >= 200) return false;
    }
  }
  return false;
}

// ---------------------------------------------------------------- 结构化接口

/** 单文件诊断 → [items, error]；items 带 Monaco severity（8 错误 / 4 警告）。 */
export async function diagnosticsItems(
  root: string,
  path: string,
  wait = DIAG_WAIT,
  limit = MAX_DIAG_ITEMS,
): Promise<[Dict[], string]> {
  const abs = resolve(path);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return [[], `文件不存在：${relOf(root, abs)}`];
  }
  let item: DiagEntry;
  try {
    const s = await session(root);
    const [uri, version] = await s.sync(abs);
    item = await s.waitDiagnostics(uri, version, wait);
  } catch (e) {
    return [[], (e as Error).message];
  }
  const out: Dict[] = [];
  for (const d of item.items) {
    if (!d || typeof d !== "object" || Array.isArray(d)) continue;
    const row = d as Dict;
    const code = String(row["code"] ?? row["rule"] ?? "");
    if (NOISE_CODES.has(code)) continue;
    const sev = intOf(row["severity"], 1);
    if (sev > 2) continue;
    const rng = (row["range"] as Dict | undefined) ?? {};
    const st = (rng["start"] as Dict | undefined) ?? {};
    const en = (rng["end"] as Dict | undefined) ?? {};
    const line0 = intOf(st["line"], 0);
    const char0 = intOf(st["character"], 0);
    out.push({
      line: line0, col: char0,
      endLine: intOf(en["line"], line0),
      endCol: intOf(en["character"], char0 + 1),
      severity: sev === 1 ? 8 : 4,
      message: String(row["message"] ?? "").replace(/\n/g, " "),
      code,
    });
    if (out.length >= limit) break;
  }
  return [out, ""];
}

/** 文件内符号（大纲）→ [items, error]；items = {name, detail, line, depth}。 */
export async function symbolItems(root: string, path: string): Promise<[Dict[], string]> {
  const abs = resolve(path);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return [[], `文件不存在：${relOf(root, abs)}`];
  }
  let res: unknown;
  try {
    const s = await session(root);
    const [uri] = await s.sync(abs);
    res = await s.request("textDocument/documentSymbol", { textDocument: { uri } });
  } catch (e) {
    return [[], (e as Error).message];
  }
  return [flatSymbols(res).map((x) => ({
    name: x.name, detail: x.detail, line: x.line, depth: x.depth,
  })), ""];
}

/** 定义 / 引用 / 实现 → [items, error]；items = {path, line, col}（1 基）。 */
export async function gotoItems(
  root: string,
  kind: string,
  path: string,
  line: unknown,
  char: unknown = 0,
  symbol = "",
): Promise<[Dict[], string]> {
  const methods: Record<string, string> = {
    definition: "textDocument/definition",
    references: "textDocument/references",
    implementation: "textDocument/implementation",
  };
  const method = methods[String(kind || "definition").trim().toLowerCase()];
  if (!method) return [[], `未知的 kind：${kind}`];
  const abs = resolve(path);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return [[], `文件不存在：${relOf(root, abs)}`];
  }
  let res: unknown;
  try {
    const [line0, char0] = caret(readText(abs), line, char, symbol);
    const s = await session(root);
    const [uri] = await s.sync(abs);
    const params: Dict = {
      textDocument: { uri },
      position: { line: line0, character: char0 },
    };
    if (method.endsWith("/references")) params["context"] = { includeDeclaration: true };
    res = await s.request(method, params);
  } catch (e) {
    return [[], (e as Error).message];
  }
  return [collectLocations(root, res).map((l) => ({
    path: l.rel, line: l.line + 1, col: l.col + 1,
  })), ""];
}

/** 调用链：incoming = 谁调用了它 / outgoing = 它调用了谁（对齐 Python call_hierarchy）。 */
export async function callsText(
  root: string,
  path: string,
  line: unknown,
  char: unknown = 0,
  symbol = "",
  direction = "incoming",
): Promise<[string, string]> {
  const abs = resolve(path);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return [`❌ 文件不存在：${relOf(root, abs)}`, ""];
  }
  const outgoing = String(direction || "").trim().toLowerCase() === "outgoing";
  let item: Dict;
  let rows: Array<{ name: string; rel: string; line: number; hits: number }> = [];
  try {
    const [line0, char0] = caret(readText(abs), line, char, symbol);
    const s = await session(root);
    const [uri] = await s.sync(abs);
    const pre = await s.request("textDocument/prepareCallHierarchy", {
      textDocument: { uri },
      position: { line: line0, character: char0 },
    });
    const arr = Array.isArray(pre) ? pre : [];
    if (!arr.length || !arr[0] || typeof arr[0] !== "object") {
      return ["该位置不是函数 / 方法，拿不到调用层级。", ""];
    }
    item = arr[0] as Dict;
    const res = await s.request(
      outgoing ? "callHierarchy/outgoingCalls" : "callHierarchy/incomingCalls",
      { item },
    );
    for (const raw of (Array.isArray(res) ? res : []).slice(0, MAX_SYMBOLS)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const call = raw as Dict;
      const node = (outgoing ? call["to"] : call["from"]) as Dict | undefined;
      if (!node || typeof node !== "object") continue;
      const range = (node["selectionRange"] ?? node["range"]) as Dict | undefined;
      const start = (range?.["start"] ?? {}) as Dict;
      const target = pathOf(node["uri"]);
      rows.push({
        name: String(node["name"] ?? "?"),
        rel: target ? relOf(root, target) : "?",
        line: (Number(start["line"]) || 0) + 1,
        hits: Array.isArray(call["fromRanges"]) ? (call["fromRanges"] as unknown[]).length : 0,
      });
    }
  } catch (e) {
    return [`❌ ${(e as Error).message}`, ""];
  }
  if (!rows.length) {
    return [outgoing ? "没有被调用的函数。" : "没有调用者。", ""];
  }
  const title = outgoing ? "下游调用" : "调用者";
  const lines = [
    `${relOf(root, abs)}「${symbol || String(item["name"] ?? "?")}」的${title}（${rows.length} 个）：`,
  ];
  for (const r of rows) {
    lines.push(`  ${r.name}  ${r.rel}:${r.line}  （${r.hits} 处）`);
  }
  return [lines.join("\n"), ""];
}

/** 悬停内容（纯文本）→ [text, error]。 */
export async function hoverText(
  root: string,
  path: string,
  line: unknown,
  char: unknown = 0,
  symbol = "",
): Promise<[string, string]> {
  const abs = resolve(path);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return ["", `文件不存在：${relOf(root, abs)}`];
  }
  let res: unknown;
  try {
    const [line0, char0] = caret(readText(abs), line, char, symbol);
    const s = await session(root);
    const [uri] = await s.sync(abs);
    res = await s.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: line0, character: char0 },
    });
  } catch (e) {
    return ["", (e as Error).message];
  }
  return [markupText(((res as Dict | undefined) ?? {})["contents"]).trim().slice(0, 4000), ""];
}

/** 向 pyright 要一份 WorkspaceEdit，换成「每个文件的新内容」。 */
export async function renamePlan(
  root: string,
  path: string,
  line: unknown,
  symbol: string,
  newNameIn: unknown,
): Promise<[Dict[] | null, string]> {
  const newName = String(newNameIn ?? "").trim();
  if (!newName) return [null, "❌ 缺少 new_name"];
  const abs = resolve(path);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return [null, `❌ 文件不存在：${relOf(root, abs)}`];
  }
  const [line0, char0] = symbolColumn(readText(abs), intOf(line, 1), symbol);
  let files: Dict[] = [];
  let total = 0;
  try {
    const s = await session(root);
    const [uri] = await s.sync(abs);
    const params = {
      textDocument: { uri },
      position: { line: line0, character: char0 },
      newName,
    };
    const res = await s.request("textDocument/rename", params);
    if (!res) {
      return [null, "pyright 没有给出重命名方案（符号可能无法重命名，或不是可重命名的标识符）"];
    }
    [files, total] = workspaceEdit(res as Dict, root);

    // 首次索引是后台跑的：只改到当前文件、别的文件又出现过这个名字时，等一次再要
    if (files.length <= 1 && nameUsedElsewhere(root, abs, symbol)) {
      await Bun.sleep(900);
      try {
        const res2 = await s.request("textDocument/rename", params);
        if (res2) {
          const [files2, total2] = workspaceEdit(res2 as Dict, root);
          if (files2.length > files.length) {
            files = files2;
            total = total2;
          }
        }
      } catch {
        /* 第二次失败就沿用第一次的方案 */
      }
    }
  } catch (e) {
    return [null, `❌ ${(e as Error).message}`];
  }
  if (!files.length) return [null, "重命名没有产生需要写盘的改动。"];
  const lines = keyLinesNote(symbol, newName, files, total);
  return [files, lines];
}

function keyLinesNote(symbol: string, newName: string, files: Dict[], total: number): string {
  const out = [`重命名「${symbol || "?"}」→「${newName}」：${files.length} 个文件、${total} 处改动`];
  for (const f of files) {
    const oldLines = String(f["old"] ?? "").split("\n").length;
    const newLines = String(f["new"] ?? "").split("\n").length;
    out.push(`  ${String(f["rel"] ?? "")}（${oldLines} → ${newLines} 行）`);
  }
  return out.join("\n");
}

// 供 route 展示「每个文件改了几行」
export function changedLines(file: Dict): number {
  const oldLines = String(file["old"] ?? "").split("\n");
  const newLines = String(file["new"] ?? "").split("\n");
  let diff = 0;
  const n = Math.min(oldLines.length, newLines.length);
  for (let i = 0; i < n; i += 1) if (oldLines[i] !== newLines[i]) diff += 1;
  return diff + Math.abs(oldLines.length - newLines.length);
}

/** 引用 / 实现这类给人看的文本（供后续 Agent 工具复用，API 目前不用）。 */
export async function referencesText(
  root: string,
  path: string,
  line: unknown,
  symbol = "",
): Promise<[string, string]> {
  const abs = resolve(path);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return [`❌ 文件不存在：${relOf(root, abs)}`, ""];
  }
  let res: unknown;
  try {
    const [line0, char0] = symbolColumn(readText(abs), intOf(line, 1), symbol);
    const s = await session(root);
    const [uri] = await s.sync(abs);
    res = await s.request("textDocument/references", {
      textDocument: { uri },
      position: { line: line0, character: char0 },
      context: { includeDeclaration: true },
    });
  } catch (e) {
    return [`❌ ${(e as Error).message}`, ""];
  }
  const locs = collectLocations(root, res);
  if (!locs.length) return ["没有找到引用。", ""];
  const lines = [`引用 ${locs.length} 处（最多列 ${MAX_REFERENCES} 条）：`];
  for (const l of locs.slice(0, MAX_REFERENCES)) {
    lines.push(`  ${l.rel}:${l.line + 1}:${l.col + 1}`);
    const sn = snippetAt(root, l.rel, l.line, 110);
    if (sn) lines.push(sn);
  }
  if (locs.length > MAX_REFERENCES) {
    lines.push(`…（还有 ${locs.length - MAX_REFERENCES} 处未列出）`);
  }
  return [lines.join("\n"), ""];
}
