/**
 * Computer Use · 浏览器会话管理（只使用应用内置浏览器）。
 *
 * 内置浏览器是 Electron 主进程里的 WebContentsView（见 desktop/builtin-browser.js），
 * 通过只监听 127.0.0.1 的本地 HTTP 桥转发 CDP 命令与事件；编辑区的浏览器页签和
 * AI 的 computer_* 工具操作的是同一个页面，不再另开外部 Edge 窗口，也不再走扩展桥。
 */
import { isDict } from "@gm/shared/util";
import * as builtin from "./builtin.ts";
import { CDP, CDPError } from "./cdp.ts";
type Dict = Record<string, unknown>;
interface BrowserDeps {
  /** 测试注入：直接给一个 CDP 连接，跳过内置浏览器桥。 */
  connProvider?: (() => CDP | Promise<CDP>) | null;
  sleep?: (ms: number) => Promise<void>;
  navWaitMs?: number;
}
const NAV_WAIT = 15.0;
interface ViewportState {
  width: number;
  height: number;
  dpr: number;
  mobile: boolean;
}
interface BrowserState {
  conns: Map<string, CDP>;
  current: string;
  viewport: ViewportState | null;
}
const state: BrowserState = { conns: new Map(), current: "", viewport: null };
// 内置浏览器：按标签页缓存 CDP（视图在 Electron 主进程里，命令走本地桥）。
const builtinConns = new Map<string, CDP>();
let deps: BrowserDeps = {};
/** 注入 / 清除浏览器依赖（测试用）。 */
export function configureBrowser(next: BrowserDeps | null): void {
  deps = next ?? {};
}
/** 清空连接与状态（测试 / 退出用）。 */
export function resetBrowserState(): void {
  closeAll();
  state.current = "";
  state.viewport = null;
}
function sleep(ms: number): Promise<void> {
  return (deps.sleep ?? ((n: number) => new Promise<void>((r) => setTimeout(r, n))))(ms);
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
/** 确保内置浏览器可用（桥能连上）。 */
export async function ensure(): Promise<number> {
  if (deps.connProvider) return 0;
  if (!(await builtin.probe())) {
    throw new CDPError(
      "内置浏览器未就绪：请通过桌面窗口（Electron）启动本程序，并确认内置浏览器可用。",
    );
  }
  return 0;
}
/** 当前所有 page 标签（来自内置浏览器主进程状态）。 */
export async function pages(): Promise<Dict[]> {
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
  return await builtinConn();
}
/** 在页面里执行一段表达式，返回 JS 值。 */
export async function evaluate(expr: string, timeout = 20): Promise<unknown> {
  const c = await conn();
  const res = await c.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: false }, timeout,);
  const details = res["exceptionDetails"];
  if (isDict(details)) {
    const exception = isDict(details["exception"]) ? details["exception"] : {};
    const desc = String(exception["description"] ?? "")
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
/** 导航到指定地址，返回 [最终 url, 标题]。 */
export async function navigate(url: string): Promise<[string, string]> {
  if (!deps.connProvider) await builtin.reveal();
  const c = await conn();
  c.clearEvents();
  await c.send("Page.navigate", { url }, 15);
  await waitLoaded();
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
    width: v.width, height: v.height, deviceScaleFactor: v.dpr, mobile: v.mobile, screenWidth: v.width,
    screenHeight: v.height,
  }, 10);
  try {
    await c.send("Emulation.setTouchEmulationEnabled", {
      enabled: v.mobile, maxTouchPoints: v.mobile ? 2 : 1,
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
    width: clampInt(opts.width, 240, 3840, 1280), height: clampInt(opts.height, 240, 2160, 900),
    dpr: Math.max(0.5, Math.min(4, Number(opts.dpr) || 1)), mobile: Boolean(opts.mobile),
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
    /* 旧内核：按请求值回报 */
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
interface TabInfo {
  id: string;
  url: string;
  title: string;
  active: boolean;
}
function tabInfo(t: Dict, activeId: string): TabInfo {
  const id = String(t["id"] ?? "");
  return {
    id, url: String(t["url"] ?? ""), title: String(t["title"] ?? ""), active: id === activeId,
  };
}
/** 列出内置浏览器里的页面标签。 */
export async function tabsList(): Promise<TabInfo[]> {
  const list = await pages();
  const current = list.find((t) => t["active"]);
  if (current) state.current = String(current["id"] ?? state.current);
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
  const t = await builtin.newTab(url || "about:blank");
  state.current = String(t["id"] ?? "");
  if (url) await waitLoaded();
  // 加载完成后再读一次列表：标题在 page-title-updated 到达后才准确
  const hit = resolveTab(await pages(), state.current);
  return tabInfo(hit ?? t, state.current);
}
export async function tabSelect(ref: unknown): Promise<TabInfo> {
  const target = resolveTab(await pages(), ref);
  if (!target) throw new CDPError("找不到指定标签页");
  const t = await builtin.selectTab(target["id"]);
  state.current = String(t["id"] ?? "");
  const c = await conn();
  if (state.viewport) await applyViewport(c, state.viewport);
  return tabInfo(t, state.current);
}
export async function tabClose(ref: unknown = null): Promise<void> {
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
  const rest = await pages();
  if (rest.length) {
    const next = rest.find((t) => t["active"]) ?? rest[0];
    state.current = String(next?.["id"] ?? "");
    const c = await conn();
    if (state.viewport) await applyViewport(c, state.viewport);
  }
}
/**
 * 截当前页（base64 PNG）。
 *
 * 页面在后台 / 被遮挡时，Chromium 可能迟迟不产出新帧，
 * `Page.captureScreenshot` 会一直等到超时。先按默认参数试一次；
 * 失败再把页面置前、退回 `fromSurface=false` 重试一次。
 */
export async function capturePng(timeout = 15): Promise<string> {
  // 内置浏览器视图不可见时不渲染新帧：先让编辑区页签展开，再截
  if (!deps.connProvider) {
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
      const res = await c.send("Page.captureScreenshot",
        { format: "png", fromSurface: false, captureBeyondViewport: false }, timeout,);
      return String(res["data"] ?? "");
    } catch (e) {
      const head = first instanceof Error ? first.message : String(first);
      throw new CDPError(`${head}；重试也失败：${e instanceof Error ? e.message : e}`);
    }
  }
}
/** 关掉所有 CDP 连接（内置浏览器视图由主进程管理，不在这里销毁）。 */
function closeAll(): void {
  for (const c of state.conns.values()) {
    try {
      c.close();
    } catch {
      /* ignore */
    }
  }
  state.conns.clear();
  closeBuiltinConns();
}
export function shutdown(): void {
  closeAll();
}
