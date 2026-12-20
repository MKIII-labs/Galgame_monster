/**
 * 无头浏览器页面渲染（CDP 精确视口）。
 *
 * Windows 下 Edge/Chrome 的 `--window-size=390,844` 会被最小窗口宽度限制到约 500px，
 * 导致窄视口（手机 390）的布局与截图失真。这里用 CDP `Emulation.setDeviceMetricsOverride`
 * 强制真实视口，供 render_check / visual_check 在窄视口时使用；桌面路径仍走原 CLI。
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CDP } from "./computer/cdp.ts";
import { edgePath } from "./webprobe.ts";
import { isDict } from "@gm/shared/util";

type Dict = Record<string, unknown>;

interface HeadlessRenderOptions {
  url: string;
  width: number;
  height: number;
  mobile?: boolean;
  /** 等待该 selector 出现在 DOM（如 "#__probe" / "#vqa"）；为空则只等加载 + waitMs。 */
  selector?: string;
  /** 找到 selector 后读取 textContent 的 selector；默认同 selector。 */
  readSelector?: string;
  /** 加载后的额外等待（毫秒）。 */
  waitMs?: number;
  /** 等待 selector 的超时（毫秒）。 */
  waitTimeoutMs?: number;
  /** 是否截图；默认 false。 */
  screenshot?: boolean;
  /** 整体等待/导航超时（秒）。 */
  timeoutSec?: number;
}

interface HeadlessRenderResult {
  dataText: string;
  innerWidth: number;
  innerHeight: number;
  screenshotB64: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function jsonAt(url: string, timeoutMs = 1500): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function evalValue(cdp: CDP, expression: string, timeout = 10): Promise<unknown> {
  const r = await cdp.send("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true,
  }, timeout);
  if (isDict(r["exceptionDetails"])) return null;
  const inner = isDict(r["result"]) ? r["result"] : {};
  return inner["value"];
}

/** 用 CDP 精确视口打开页面，读探针文本并可截图。调用方负责在 finally 中无残留。 */
export async function renderHeadless(opts: HeadlessRenderOptions): Promise<HeadlessRenderResult> {
  const edge = edgePath();
  if (!edge) throw new Error("没找到 Edge / Chrome，无法做无头渲染");
  const width = Math.max(200, Math.trunc(opts.width));
  const height = Math.max(200, Math.trunc(opts.height));
  const timeoutSec = Math.max(5, Number(opts.timeoutSec) || 60);
  const port = await freePort();
  const profile = join(tmpdir(), `gm-headless-${process.pid}-${Date.now()}-${port}`);
  mkdirSync(profile, { recursive: true });
  const proc = spawn(edge, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--hide-scrollbars",
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    "--window-size=1280,900", "about:blank",
  ], { windowsHide: true, stdio: "ignore" });
  let cdp: CDP | null = null;
  try {
    const deadline = Date.now() + timeoutSec * 1000;
    let target: Dict | null = null;
    while (Date.now() < deadline) {
      const list = await jsonAt(`http://127.0.0.1:${port}/json/list`);
      if (Array.isArray(list)) {
        const page = list.find((x) => isDict(x) && x["type"] === "page");
        if (isDict(page)) {
          target = page;
          break;
        }
      }
      if (proc.exitCode !== null) throw new Error(`浏览器启动后立即退出（${proc.exitCode}）`);
      await sleep(120);
    }
    if (!target) throw new Error("浏览器调试端口未就绪");
    const wsUrl = String(target["webSocketDebuggerUrl"] ?? "");
    if (!wsUrl) throw new Error("页面没有调试地址");
    cdp = new CDP({ wsUrl, timeout: 15000 });
    await cdp.send("Page.enable", {}, 10);
    await cdp.send("Runtime.enable", {}, 10);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: Boolean(opts.mobile),
      screenWidth: width,
      screenHeight: height,
    }, 10);
    await cdp.send("Page.navigate", { url: opts.url }, timeoutSec);
    await cdp.takeEvent("Page.loadEventFired", timeoutSec);
    if (opts.waitMs && opts.waitMs > 0) await sleep(opts.waitMs);
    const selector = String(opts.selector ?? "").trim();
    if (selector) {
      const waitDeadline = Date.now() + Math.max(1000, Number(opts.waitTimeoutMs) || 6000);
      while (Date.now() < waitDeadline) {
        const ok = await evalValue(
          cdp, `!!document.querySelector(${JSON.stringify(selector)})`, 5,
        );
        if (ok === true) break;
        await sleep(120);
      }
    }
    const readSel = String(opts.readSelector ?? selector).trim();
    let dataText = "";
    if (readSel) {
      const raw = await evalValue(
        cdp,
        `(function(){var el=document.querySelector(${JSON.stringify(readSel)});return el?el.textContent||"":"";})()`,
        10,
      );
      dataText = String(raw ?? "");
    }
    const innerWidth = Number(await evalValue(cdp, "window.innerWidth", 5)) || width;
    const innerHeight = Number(await evalValue(cdp, "window.innerHeight", 5)) || height;
    let screenshotB64 = "";
    if (opts.screenshot) {
      const shot = await cdp.send("Page.captureScreenshot", {
        format: "png", fromSurface: true, captureBeyondViewport: false,
      }, 20);
      screenshotB64 = String(shot["data"] ?? "");
    }
    return { dataText, innerWidth, innerHeight, screenshotB64 };
  } finally {
    try {
      cdp?.close();
    } catch {
      /* ignore */
    }
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
    await sleep(150);
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* 浏览器进程可能还占着临时 profile，留给系统清理 */
    }
  }
}

/** HTML 转义，用于把探针 textContent 包装成可被 htmlUnescape 还原的 DOM 片段。 */
export function escapeHtml(text: unknown): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
