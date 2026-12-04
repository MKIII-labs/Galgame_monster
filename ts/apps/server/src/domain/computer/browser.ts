/**
 * Computer Use · 浏览器会话管理（对齐 app/computer/browser.py）。
 *
 * 职责：拉起 / 复用一个我们自己的 Edge（独立 profile），拿到页面目标，
 * 建 CDP 连接，负责导航与「等页面加载完」。
 *
 * 为什么独立 profile：
 *   · Chrome/Edge 136 起，默认用户数据目录不允许开远程调试，
 *     「接管你正在用的浏览器」这条路已经封了；
 *   · 独立 profile 也意味着 AI 看不到你主浏览器里的 cookie —— 这是安全基线。
 *   · 复用自己的登录态 = 在这个窗口里登录一次，之后 cookie 留在我们自己 profile 里。
 *
 * 外部进程（浏览器）通过 `configureBrowser({ spawn })` 注入；测试不会真的启动浏览器。
 * 端口发现与存活探测用原生 fetch；端口占用检测用 node:net。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { loadConfig } from "../config.ts";
import { edgePath as webprobeEdgePath } from "../webprobe.ts";
import * as bridge from "./bridge.ts";
import * as builtin from "./builtin.ts";
import { CDP, CDPError } from "./cdp.ts";
import type { CdpRpc } from "./cdp.ts";

type Dict = Record<string, unknown>;

/** 拉起后的浏览器进程只需要这几个能力。 */
export interface LaunchedProcess {
  exitCode: number | null;
  on(event: "exit" | "error", listener: (...args: unknown[]) => void): unknown;
  kill(signal?: string | number): boolean;
}

export type BrowserSpawner = (exe: string, args: string[]) => LaunchedProcess;

export interface BrowserDeps {
  /** 测试可注入配置读取。 */
  configProvider?: (() => Dict) | null;
  /** 可替换的浏览器启动器（默认 node:child_process.spawn）。 */
  spawn?: BrowserSpawner;
  /** 可替换的 fetch（端口发现 / 存活探测）。 */
  fetch?: typeof fetch;
  /** 可替换的浏览器路径发现（默认复用 webprobe.edgePath）。 */
  edgePath?: () => string;
  /** 状态目录 / profile 目录 / 端口文件（默认 data/.computer）。 */
  stateDir?: string;
  profileDir?: string;
  portFile?: string;
  portFree?: (port: number) => Promise<boolean>;
  freePort?: () => Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  /** 测试用：直接给一个 CDP 连接，跳过真实页面发现。 */
  connProvider?: (() => CDP | Promise<CDP>) | null;
  launchWaitMs?: number;
  navWaitMs?: number;
}

export const LAUNCH_WAIT = 25.0;   // 冷启动等待上限（首次创建 profile 会慢）
export const NAV_WAIT = 15.0;
export const DEFAULT_PORT = 9333;  // 固定端口：端口文件丢了也能接上还活着的窗口

export interface ViewportState {
  width: number;
  height: number;
  dpr: number;
  mobile: boolean;
}

interface BrowserState {
  port: number;
  proc: LaunchedProcess | null;
  conns: Map<string, CDP>;
  current: string;
  viewport: ViewportState | null;
}

const state: BrowserState = {
  port: 0, proc: null, conns: new Map(), current: "", viewport: null,
};
const ext: { cdp: CDP | null; opened: boolean } = { cdp: null, opened: false };
// 内置浏览器：按标签页缓存 CDP（视图在 Electron 主进程里，命令走本地桥）。
const builtinConns = new Map<string, CDP>();

let deps: BrowserDeps = {};

/** 注入 / 清除浏览器依赖（测试用）。 */
export function configureBrowser(next: BrowserDeps | null): void {
  deps = next ?? {};
}

/** 清空连接与进程状态（测试 / 退出用，不杀外部进程）。 */
export function resetBrowserState(): void {
  for (const conn of state.conns.values()) {
    try {
      conn.close();
    } catch {
      /* ignore */
    }
  }
  state.conns.clear();
  closeBuiltinConns();
  state.port = 0;
  state.proc = null;
  state.current = "";
  state.viewport = null;
  ext.cdp = null;
  ext.opened = false;
}

function isDict(value: unknown): value is Dict {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return (deps.sleep ?? ((n: number) => new Promise<void>((r) => setTimeout(r, n))))(ms);
}

function fetchImpl(): typeof fetch {
  return deps.fetch ?? fetch;
}

function cfg(): Dict {
  try {
    return (deps.configProvider ?? loadConfig)() ?? {};
  } catch {
    return {};
  }
}

function stateDir(): string {
  return deps.stateDir ?? join(DATA_DIR, ".computer");
}

function profileDir(): string {
  return deps.profileDir ?? join(stateDir(), "profile");
}

function portFile(): string {
  return deps.portFile ?? join(stateDir(), "port.txt");
}

/** 设置里选了扩展模式。 */
export function useExtension(): boolean {
  const backend = String(cfg()["computer_backend"] ?? "local").toLowerCase();
  return backend === "extension";
}

/** 设置里选了内置浏览器（Electron 窗口内的 WebContentsView）。 */
export function useBuiltin(): boolean {
  const backend = String(cfg()["computer_backend"] ?? "local").toLowerCase();
  return backend === "builtin";
}

function closeBuiltinConns(): void {
  for (const conn of builtinConns.values()) {
    try {
      conn.close();
    } catch {
      /* ignore */
    }
  }
  builtinConns.clear();
}

const defaultSpawner: BrowserSpawner = (exe, args) => {
  const child: ChildProcess = spawn(exe, args, {
    stdio: "ignore",
    detached: true,
    windowsHide: false,
  });
  child.unref();
  return child as unknown as LaunchedProcess;
};

async function portFree(port: number): Promise<boolean> {
  if (deps.portFree) return deps.portFree(port);
  return await new Promise<boolean>((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolve(true));
    });
  });
}

async function freePort(): Promise<number> {
  if (deps.freePort) return deps.freePort();
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** 向受控浏览器发一个短超时 HTTP 请求并解析 JSON。 */
async function httpJson(path: string, method = "GET", timeout = 2.5): Promise<unknown> {
  const port = state.port;
  if (!port) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeout) * 1000);
  try {
    const res = await fetchImpl()(`http://127.0.0.1:${port}${path}`, {
      method,
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 受控浏览器是否还活着。 */
export async function alive(port?: number): Promise<boolean> {
  const p = port || state.port;
  if (!p) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetchImpl()(`http://127.0.0.1:${p}/json/version`, {
      signal: controller.signal,
    });
    return res.status === 200;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function launch(port: number): Promise<LaunchedProcess> {
  const edge = (deps.edgePath ?? webprobeEdgePath)();
  if (!edge) {
    throw new CDPError(
      "没找到 Edge / Chrome，无法启动受控浏览器（可设 GAL_EDGE 指向可执行文件）",
    );
  }
  mkdirSync(profileDir(), { recursive: true });
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir()}`,
    "--no-first-run", "--no-default-browser-check",
    "--disable-session-crashed-bubble",
    "--window-size=1280,900",
    "about:blank",
  ];
  const proc = (deps.spawn ?? defaultSpawner)(edge, args);
  const deadline = Date.now() + (deps.launchWaitMs ?? LAUNCH_WAIT * 1000);
  while (Date.now() < deadline) {
    if (await alive(port)) return proc;
    if (proc.exitCode !== null) {
      throw new CDPError(
        `浏览器启动后立即退出（退出码 ${proc.exitCode}）：`
        + "可能已有一个受控浏览器窗口占着同一个配置目录，先关掉它再试",
      );
    }
    await sleep(200);
  }
  throw new CDPError(`浏览器启动超时（${Math.round(LAUNCH_WAIT)}s）`);
}

function readPortFile(): number {
  try {
    const raw = readFileSync(portFile(), "utf8").trim();
    return Math.trunc(Number.parseInt(raw || "0", 10) || 0);
  } catch {
    return 0;
  }
}

/** 确保有一个可用的受控浏览器，返回调试端口（扩展 / 内置模式返回 0）。 */
export async function ensure(): Promise<number> {
  if (useBuiltin()) {
    if (!(await builtin.probe())) {
      throw new CDPError(
        "内置浏览器未就绪：请用桌面窗口启动本程序，"
        + "或在设置 → Computer Use 里改用「本地受控窗口」。",
      );
    }
    return 0;
  }
  if (useExtension()) {
    if (!bridge.available()) {
      throw new CDPError(
        "浏览器扩展未连接：在扩展设置里粘贴连接码，并保持浏览器打开。"
        + "（设置 → Agent → Computer Use 里可以复制）",
      );
    }
    return 0;
  }
  if (await alive()) return state.port;
  // 端口可能来自上次运行的进程（App 重启后浏览器还活着）
  for (const candidate of [readPortFile(), DEFAULT_PORT]) {
    if (candidate && candidate !== state.port && (await alive(candidate))) {
      state.port = candidate;
      return candidate;
    }
  }
  const port = (await portFree(DEFAULT_PORT)) ? DEFAULT_PORT : await freePort();
  state.port = port;
  state.proc = await launch(port);
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(portFile(), String(port), "utf8");
  return port;
}

/** 当前所有 page 目标（过滤掉 devtools 与浏览器内部页）。 */
export async function pages(): Promise<Dict[]> {
  if (useBuiltin()) {
    try {
      const s = await builtin.state();
      const list = Array.isArray(s["tabs"]) ? s["tabs"] : [];
      return list.filter(isDict).map((t) => ({
        id: String(t["id"] ?? ""),
        type: "page",
        url: String(t["url"] ?? ""),
        title: String(t["title"] ?? ""),
        active: Boolean(t["active"]),
      }));
    } catch {
      return [];
    }
  }
  const data = await httpJson("/json/list");
  if (!Array.isArray(data)) return [];
  const out: Dict[] = [];
  for (const item of data) {
    if (!isDict(item)) continue;
    if (item["type"] !== "page") continue;
    const url = String(item["url"] ?? "");
    if (url.startsWith("devtools://") || url.startsWith("edge://")
      || url.startsWith("chrome://")) continue;
    out.push(item);
  }
  return out;
}

async function createPage(): Promise<Dict> {
  if (useBuiltin()) {
    const t = await builtin.newTab("about:blank");
    return { id: t["id"], type: "page", url: t["url"], title: t["title"] };
  }
  let target = await httpJson("/json/new?url=about:blank", "PUT");
  if (!isDict(target)) {
    // 旧版内核只认 GET
    target = await httpJson("/json/new?url=about:blank");
  }
  if (!isDict(target)) throw new CDPError("无法新建标签页");
  return target;
}

/** 选一个页面目标：优先上次用的，其次第一个，最后新建。 */
async function pageTarget(): Promise<Dict> {
  const targets = await pages();
  if (state.current) {
    for (const target of targets) {
      if (target["id"] === state.current) return target;
    }
  }
  if (targets.length) {
    state.current = String(targets[0]?.["id"] ?? "");
    return targets[0] ?? {};
  }
  const target = await createPage();
  state.current = String(target["id"] ?? "");
  return target;
}

/**
 * 内置浏览器：命令经本地 HTTP 桥转到 Electron 主进程的 webContents.debugger。
 * 事件靠长轮询喂进 CDP；按标签页缓存，切标签后旧连接保留（切回去还能用）。
 */
async function builtinConn(): Promise<CDP> {
  let tid = await builtin.activeTabId();
  if (!tid) {
    const t = await builtin.newTab("about:blank");
    tid = String(t["id"] ?? "");
  }
  if (!tid) throw new CDPError("内置浏览器没有可用标签页");
  state.current = tid;
  // 清掉已经自己停掉的会话（标签页被用户在面板里关掉时会发生）
  for (const [id, c] of builtinConns) {
    if (c.isClosed()) builtinConns.delete(id);
  }
  const old = builtinConns.get(tid);
  if (old) {
    try {
      await old.send("Runtime.evaluate", { expression: "1", returnByValue: true }, 3);
      return old;
    } catch (e) {
      if (!(e instanceof CDPError)) throw e;
      try {
        old.close();
      } catch {
        /* ignore */
      }
      builtinConns.delete(tid);
    }
  }
  const c = builtin.openCdp(tid);
  for (const domain of ["Page", "Runtime", "Log", "Network"]) {
    try {
      await c.send(`${domain}.enable`, {}, 5);
    } catch {
      /* 某些域可能不存在 */
    }
  }
  builtinConns.set(tid, c);
  return c;
}

/** 拿到当前页面的 CDP 连接（懒建 + 缓存）。 */
export async function conn(): Promise<CDP> {
  if (deps.connProvider) return await deps.connProvider();
  if (useBuiltin()) return await builtinConn();
  if (useExtension()) return await extConn();
  const target = await pageTarget();
  const tid = String(target["id"] ?? "");
  const ws = String(target["webSocketDebuggerUrl"] ?? "");
  if (!ws) throw new CDPError("页面没有调试地址（浏览器可能还没准备好）");
  const old = state.conns.get(tid);
  if (old) {
    try {
      await old.send("Runtime.evaluate", { expression: "1", returnByValue: true }, 3);
      return old;
    } catch (e) {
      if (!(e instanceof CDPError)) throw e;
      try {
        old.close();
      } catch {
        /* ignore */
      }
      state.conns.delete(tid);
    }
  }
  const c = new CDP({ wsUrl: ws, timeout: 20000 });
  for (const domain of ["Page", "Runtime", "Log", "Network"]) {
    try {
      await c.send(`${domain}.enable`, {}, 5);
    } catch {
      /* 某些域在旧内核里可能不存在 */
    }
  }
  state.conns.set(tid, c);
  return c;
}

/** 扩展模式：同一条 CDP 命令，改成由扩展用 chrome.debugger 转发。 */
async function extConn(): Promise<CDP> {
  if (!bridge.available()) {
    if (ext.cdp) {
      try {
        ext.cdp.close();
      } catch {
        /* ignore */
      }
    }
    ext.cdp = null;
    throw new CDPError(
      "浏览器扩展未连接：在扩展设置里粘贴连接码，并保持浏览器打开。",
    );
  }
  let fresh = false;
  let c = ext.cdp;
  if (!c) {
    const rpc: CdpRpc = async (method, params, timeout) => {
      const data = await bridge.call("cdp", { method, params }, timeout);
      if (isDict(data) && data["error"]) throw new CDPError(String(data["error"]));
      return isDict(data) && isDict(data["result"]) ? data["result"] : {};
    };
    c = new CDP({ rpc });
    ext.cdp = c;
    fresh = true;
  }
  if (fresh) {
    const current = c;
    bridge.setEventSink((m, p) => current.feed(m, p));
    for (const domain of ["Page", "Runtime", "Log", "Network"]) {
      try {
        await current.send(`${domain}.enable`, {}, 10);
      } catch {
        /* ignore */
      }
    }
  }
  return c;
}

/** 在页面里执行一段表达式，返回 JS 值。 */
export async function evaluate(expr: string, timeout = 20): Promise<unknown> {
  const c = await conn();
  const res = await c.send(
    "Runtime.evaluate",
    { expression: expr, returnByValue: true, awaitPromise: false },
    timeout,
  );
  const details = res["exceptionDetails"];
  if (isDict(details)) {
    const exception = details["exception"];
    const desc = (isDict(exception) ? String(exception["description"] ?? "") : "")
      || String(details["text"] ?? "") || "脚本异常";
    throw new CDPError(desc);
  }
  const result = isDict(res["result"]) ? res["result"] : {};
  return result["value"];
}

/** 等页面加载完：先等 load 事件，再轮询 readyState（单页应用也能落地）。 */
export async function waitLoaded(timeout = NAV_WAIT): Promise<void> {
  const c = await conn();
  const ms = deps.navWaitMs ?? timeout * 1000;
  const deadline = Date.now() + ms;
  await c.takeEvent("Page.loadEventFired", Math.min(4, ms / 1000));
  while (Date.now() < deadline) {
    let readyState = "";
    try {
      readyState = String(await evaluate("document.readyState", 3));
    } catch (e) {
      if (!(e instanceof CDPError)) throw e;
      readyState = "";
    }
    if (readyState === "interactive" || readyState === "complete") break;
    await sleep(150);
  }
  // 给框架一帧渲染时间
  await sleep(250);
}

/**
 * 导航到指定地址，返回 [最终 url, 标题]。
 *
 * 扩展模式第一次打开会**新建标签页**（不动用户正在看的页面），后续复用同一页。
 */
export async function navigate(url: string): Promise<[string, string]> {
  if (useBuiltin()) {
    // AI 要用浏览器时把面板展开（用户手动关掉后，下一次操作会自动再打开）
    await builtin.reveal();
    const c = await conn();
    c.clearEvents();
    await c.send("Page.navigate", { url }, 15);
    await waitLoaded();
  } else if (useExtension()) {
    if (!ext.opened) {
      await bridge.call("open", { url }, 35);
      ext.opened = true;
    } else {
      const c = await extConn();
      c.clearEvents();
      await c.send("Page.navigate", { url }, 15);
    }
    await waitLoaded();
  } else {
    const c = await conn();
    c.clearEvents();
    await c.send("Page.navigate", { url }, 15);
    await waitLoaded();
  }
  // 视口覆盖按 target 生效：新页 / 切换后补一次，保证 1440×900 等设置在导航后仍有效
  if (state.viewport) {
    try {
      await applyViewport(await conn(), state.viewport);
    } catch {
      /* ignore */
    }
  }
  try {
    const info = await evaluate("JSON.stringify({u:location.href,t:document.title})");
    const data = JSON.parse(String(info || "{}")) as Dict;
    return [String(data["u"] || url), String(data["t"] || "")];
  } catch {
    return [url, ""];
  }
}

export async function currentUrl(): Promise<string> {
  try {
    return String((await evaluate("location.href")) || "");
  } catch (e) {
    if (e instanceof CDPError) return "";
    throw e;
  }
}

/** 当前视口覆盖（null = 跟随窗口实际尺寸）。 */
export function viewportState(): ViewportState | null {
  return state.viewport ? { ...state.viewport } : null;
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

async function applyViewport(c: CDP, v: ViewportState): Promise<void> {
  await c.send("Emulation.setDeviceMetricsOverride", {
    width: v.width,
    height: v.height,
    deviceScaleFactor: v.dpr,
    mobile: v.mobile,
    screenWidth: v.width,
    screenHeight: v.height,
  }, 10);
  try {
    await c.send("Emulation.setTouchEmulationEnabled", {
      enabled: v.mobile,
      maxTouchPoints: v.mobile ? 2 : 1,
    }, 5);
  } catch {
    /* 旧内核可能没有触摸模拟，不影响视口 */
  }
}

/**
 * 设置视口 / 设备模拟（CDP Emulation.setDeviceMetricsOverride）。
 * 返回浏览器实际生效的 innerWidth / innerHeight / devicePixelRatio。
 */
export async function setViewport(opts: {
  width?: unknown;
  height?: unknown;
  dpr?: unknown;
  mobile?: unknown;
}): Promise<ViewportState & { actualWidth: number; actualHeight: number }> {
  const v: ViewportState = {
    width: clampInt(opts.width, 240, 3840, 1280),
    height: clampInt(opts.height, 240, 2160, 900),
    dpr: Math.max(0.5, Math.min(4, Number(opts.dpr) || 1)),
    mobile: Boolean(opts.mobile),
  };
  const c = await conn();
  await applyViewport(c, v);
  state.viewport = v;
  await sleep(120);
  let actualWidth = v.width;
  let actualHeight = v.height;
  try {
    const raw = await evaluate("JSON.stringify({w:innerWidth,h:innerHeight})");
    const data = JSON.parse(String(raw || "{}")) as Dict;
    actualWidth = Math.trunc(Number(data["w"])) || v.width;
    actualHeight = Math.trunc(Number(data["h"])) || v.height;
  } catch {
    /* 扩展模式 / 旧内核：按请求值回报 */
  }
  return { ...v, actualWidth, actualHeight };
}

/** 清除设备模拟，恢复跟随窗口实际尺寸。 */
export async function clearViewport(): Promise<void> {
  const c = await conn();
  try {
    await c.send("Emulation.clearDeviceMetricsOverride", {}, 10);
  } catch {
    /* ignore */
  }
  try {
    await c.send("Emulation.setTouchEmulationEnabled", { enabled: false }, 5);
  } catch {
    /* ignore */
  }
  state.viewport = null;
}

export interface TabInfo {
  id: string;
  url: string;
  title: string;
  active: boolean;
}

function tabInfo(t: Dict, activeId: string): TabInfo {
  const id = String(t["id"] ?? "");
  return {
    id,
    url: String(t["url"] ?? ""),
    title: String(t["title"] ?? ""),
    active: id === activeId,
  };
}

/** 列出受控浏览器里的页面标签。扩展模式只能看到扩展当前附着的页面。 */
export async function tabsList(): Promise<TabInfo[]> {
  if (useBuiltin()) {
    const list = await pages();
    // 用户在面板里切过标签时，以桥里的 active 为准
    const current = list.find((t) => t["active"]);
    if (current) state.current = String(current["id"] ?? state.current);
    let active = state.current;
    if (!active && list.length) {
      active = String(list[0]?.["id"] ?? "");
      state.current = active;
    }
    return list.map((t) => tabInfo(t, active));
  }
  if (useExtension()) {
    const url = await currentUrl().catch(() => "");
    return url
      ? [{ id: "extension", url, title: "", active: true }]
      : [];
  }
  const list = await pages();
  let active = state.current;
  if (!active && list.length) {
    active = String(list[0]?.["id"] ?? "");
    state.current = active;
  }
  return list.map((t) => tabInfo(t, active));
}

function resolveTab(list: Dict[], ref: unknown): Dict | null {
  if (ref === null || ref === undefined || ref === "") {
    const cur = list.find((t) => String(t["id"] ?? "") === state.current);
    return cur ?? list[0] ?? null;
  }
  if (typeof ref === "number" || /^\d+$/.test(String(ref))) {
    const idx = Math.max(1, Math.trunc(Number(ref))) - 1;
    return list[idx] ?? null;
  }
  return list.find((t) => String(t["id"] ?? "") === String(ref)) ?? null;
}

export async function tabNew(url = ""): Promise<TabInfo> {
  if (useBuiltin()) {
    const t = await builtin.newTab(url || "about:blank");
    state.current = String(t["id"] ?? "");
    if (url) await waitLoaded();
    // 加载完成后再读一次列表：标题在 page-title-updated 到达后才准确
    const hit = resolveTab(await pages(), state.current);
    return tabInfo(hit ?? t, state.current);
  }
  if (useExtension()) {
    throw new CDPError("扩展模式下暂不支持新建标签页；请用 computer_open 打开页面。");
  }
  await ensure();
  const target = await createPage();
  state.current = String(target["id"] ?? "");
  if (url) await navigate(url);
  const list = await pages();
  const hit = resolveTab(list, state.current);
  return tabInfo(hit ?? { id: state.current, url }, state.current);
}

export async function tabSelect(ref: unknown): Promise<TabInfo> {
  if (useBuiltin()) {
    const target = resolveTab(await pages(), ref);
    if (!target) throw new CDPError("找不到指定标签页");
    const t = await builtin.selectTab(target["id"]);
    state.current = String(t["id"] ?? "");
    const c = await conn();
    if (state.viewport) await applyViewport(c, state.viewport);
    return tabInfo(t, state.current);
  }
  if (useExtension()) {
    throw new CDPError("扩展模式下暂不支持切换标签页；请用 computer_open 打开页面。");
  }
  await ensure();
  const target = resolveTab(await pages(), ref);
  if (!target) throw new CDPError("找不到指定标签页");
  state.current = String(target["id"] ?? "");
  const c = await conn();
  if (state.viewport) await applyViewport(c, state.viewport);
  return tabInfo(target, state.current);
}

export async function tabClose(ref: unknown = null): Promise<void> {
  if (useBuiltin()) {
    const target = resolveTab(await pages(), ref);
    if (!target) return;
    const id = String(target["id"] ?? "");
    await builtin.closeTab(id);
    const old = builtinConns.get(id);
    if (old) {
      try {
        old.close();
      } catch {
        /* ignore */
      }
      builtinConns.delete(id);
    }
    if (state.current === id) state.current = "";
    return;
  }
  if (useExtension()) {
    throw new CDPError("扩展模式下暂不支持关闭标签页。");
  }
  await ensure();
  const list = await pages();
  const target = resolveTab(list, ref);
  if (!target) return;
  const id = String(target["id"] ?? "");
  await httpJson(`/json/close/${encodeURIComponent(id)}`);
  const old = state.conns.get(id);
  if (old) {
    try {
      old.close();
    } catch {
      /* ignore */
    }
    state.conns.delete(id);
  }
  if (state.current === id) state.current = "";
  const rest = await pages();
  if (rest.length) {
    state.current = String(rest[0]?.["id"] ?? "");
    const c = await conn();
    if (state.viewport) await applyViewport(c, state.viewport);
  } else {
    const target2 = await createPage();
    state.current = String(target2["id"] ?? "");
  }
}

/**
 * 截当前页（base64 PNG）。
 *
 * 受控窗口退到后台 / 被遮挡时，Chromium 可能迟迟不产出新帧，
 * `Page.captureScreenshot` 会一直等到超时。先按默认参数试一次；
 * 失败再把页面置前、退回 `fromSurface=false` 重试一次。
 */
export async function capturePng(timeout = 15): Promise<string> {
  // 内置浏览器被用户收起时不渲染新帧：先让面板重新出现，再截
  if (useBuiltin()) {
    await builtin.reveal();
    await sleep(120);
  }
  const c = await conn();
  try {
    const res = await c.send("Page.captureScreenshot", { format: "png" }, timeout);
    return String(res["data"] ?? "");
  } catch (first) {
    try {
      await c.send("Page.bringToFront", {}, 5);
    } catch {
      /* ignore */
    }
    try {
      const res = await c.send(
        "Page.captureScreenshot",
        { format: "png", fromSurface: false, captureBeyondViewport: false },
        timeout,
      );
      return String(res["data"] ?? "");
    } catch (e) {
      const head = first instanceof Error ? first.message : String(first);
      throw new CDPError(`${head}；重试也失败：${e instanceof Error ? e.message : e}`);
    }
  }
}

/** 关掉所有 CDP 连接（不杀浏览器）。 */
export function closeAll(): void {
  for (const c of state.conns.values()) {
    try {
      c.close();
    } catch {
      /* ignore */
    }
  }
  state.conns.clear();
  closeBuiltinConns();
  if (ext.cdp) {
    try {
      ext.cdp.close();
    } catch {
      /* ignore */
    }
    ext.cdp = null;
    ext.opened = false;
    bridge.setEventSink(null);
  }
}

/** 关掉**我们自己拉起的**浏览器（复用的外部实例不动）。测试与退出时用。 */
export function shutdown(): void {
  closeAll();
  const proc = state.proc;
  if (proc && proc.exitCode === null) {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  }
  state.proc = null;
  state.port = 0;
}
