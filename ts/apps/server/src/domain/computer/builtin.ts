/**
 * Computer Use · 内置浏览器桥（Electron 主进程）。
 *
 * 内置浏览器不是独立进程：页面在 Electron 主进程的 WebContentsView 里。
 * 主进程在 127.0.0.1 上开一个本地 HTTP 桥，把 `webContents.debugger` 的
 * CDP 命令转发出来；这里只是那套协议的客户端。
 *
 * 连接信息（端口 + 一次性 token）由主进程写进 data/.builtin-browser.json，
 * 只有本机同一用户能读。桥不可达时给出可操作的错误，而不是静默换后端。
 *
 * 事件通道是长轮询：CDP 类本身只处理命令回包，`feed()` 用来把事件喂进去。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { CDP, CDPError } from "./cdp.ts";

type Dict = Record<string, unknown>;

export interface BridgeInfo {
  baseUrl: string;
  token: string;
}

const INFO_FILE = join(DATA_DIR, ".builtin-browser.json");
const MAX_POLL_WAIT = 15;          // 长轮询单次最多挂 15 秒

function bridgeInfo(): BridgeInfo | null {
  try {
    const raw = JSON.parse(readFileSync(INFO_FILE, "utf8")) as Dict;
    const port = Math.trunc(Number(raw["port"]) || 0);
    const token = String(raw["token"] ?? "");
    if (!port || !token) return null;
    return { baseUrl: `http://127.0.0.1:${port}`, token };
  } catch {
    return null;
  }
}

function requireInfo(): BridgeInfo {
  const info = bridgeInfo();
  if (!info) {
    throw new CDPError(
      "内置浏览器未就绪：请通过桌面窗口（Electron）启动本程序，"
      + "或在设置 → Computer Use 里改用「本地受控窗口」。",
    );
  }
  return info;
}

async function request(
  route: string, opts: { method?: string; body?: unknown; timeout?: number } = {},
): Promise<unknown> {
  const info = requireInfo();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, (opts.timeout ?? 8) * 1000));
  try {
    const res = await fetch(info.baseUrl + route, {
      method: opts.method ?? "GET",
      headers: {
        "x-gm-bridge": info.token,
        "Content-Type": "application/json",
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 200);
      throw new CDPError(`内置浏览器桥返回 HTTP ${res.status}${text ? `：${text}` : ""}`);
    }
    return await res.json();
  } catch (e) {
    if (e instanceof CDPError) throw e;
    if ((e as Error)?.name === "AbortError") throw new CDPError("内置浏览器桥请求超时");
    throw new CDPError(
      `内置浏览器桥不可达：${(e as Error)?.message ?? String(e)}。请确认应用窗口仍在运行。`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function isDict(value: unknown): value is Dict {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 桥是否可用（不抛错）。 */
export async function probe(): Promise<boolean> {
  try {
    await request("/state", { timeout: 1.5 });
    return true;
  } catch {
    return false;
  }
}

export async function state(): Promise<Dict> {
  const data = await request("/state");
  return isDict(data) ? data : {};
}

export async function list(): Promise<Dict[]> {
  const data = await request("/json/list");
  return Array.isArray(data) ? data.filter(isDict) : [];
}

export async function activeTabId(): Promise<string> {
  try {
    const data = await request("/state", { timeout: 2 });
    return isDict(data) ? String(data["active"] ?? "") : "";
  } catch {
    return "";
  }
}

async function action(
  name: string, body: Dict = {},
): Promise<Dict> {
  const data = await request("/action", { method: "POST", body: { action: name, ...body } });
  if (isDict(data) && data["ok"] === false) {
    throw new CDPError(String(data["error"] ?? "内置浏览器操作失败"));
  }
  return isDict(data) && isDict(data["result"]) ? data["result"] : {};
}

export async function reveal(): Promise<void> {
  await action("reveal").catch(() => undefined);
}

export async function newTab(url = "about:blank"): Promise<Dict> {
  const res = await action("new", { url });
  const tab = isDict(res["tab"]) ? res["tab"] : {};
  const id = String(tab["id"] ?? "");
  if (!id) throw new CDPError("内置浏览器没有返回新标签页");
  return { id, url: String(tab["url"] ?? url), title: String(tab["title"] ?? "") };
}

export async function selectTab(id: unknown): Promise<Dict> {
  const res = await action("select", { id: String(id ?? "") });
  const tab = isDict(res["tab"]) ? res["tab"] : {};
  return {
    id: String(tab["id"] ?? id ?? ""),
    url: String(tab["url"] ?? ""),
    title: String(tab["title"] ?? ""),
  };
}

export async function closeTab(id: unknown): Promise<void> {
  await action("close", { id: String(id ?? "") });
}

/** 一条 CDP 命令：主进程用 webContents.debugger.sendCommand 执行。 */
export async function sendCdp(
  tabId: string, method: string, params: Dict, timeout: number,
): Promise<Dict> {
  const data = await request("/cdp", {
    method: "POST",
    body: { tab: tabId, method, params: params ?? {} },
    timeout: Math.max(1, Number(timeout) || 20) + 2,
  });
  if (isDict(data) && data["error"]) throw new CDPError(String(data["error"]));
  return isDict(data) && isDict(data["result"]) ? data["result"] : {};
}

interface PollResult {
  events: Array<{ method: string; params: Dict }>;
  next: number;
}

async function pollEvents(
  tabId: string, since: number, waitMs: number,
): Promise<PollResult> {
  const data = await request(
    `/events?tab=${encodeURIComponent(tabId)}&since=${since}&wait=${Math.round(waitMs / 1000)}`,
    { timeout: Math.max(2, waitMs / 1000 + 3) },
  );
  const events: Array<{ method: string; params: Dict }> = [];
  if (isDict(data) && Array.isArray(data["events"])) {
    for (const ev of data["events"]) {
      if (!isDict(ev)) continue;
      const method = String(ev["method"] ?? "");
      if (!method) continue;
      events.push({ method, params: isDict(ev["params"]) ? ev["params"] : {} });
    }
  }
  return { events, next: isDict(data) ? Math.trunc(Number(data["next"]) || since) : since };
}

/**
 * 给某个标签页开一条 CDP 会话：命令走 HTTP，事件由后台长轮询喂进 CDP。
 * 返回的实例关闭后，轮询会在下一轮自动退出。
 */
export function openCdp(tabId: string): CDP {
  const c = new CDP({
    rpc: (method, params, timeout) => sendCdp(tabId, method, params, timeout),
  });
  const pump = async (): Promise<void> => {
    let since = 0;
    while (!c.isClosed()) {
      let nextSince = since;
      try {
        const res = await pollEvents(tabId, since, MAX_POLL_WAIT * 1000);
        nextSince = res.next;
        for (const ev of res.events) c.feed(ev.method, ev.params);
      } catch (e) {
        if (c.isClosed()) break;
        // 标签页被用户从面板关掉后，桥会返回 404：这条会话已经没用了，
        // 不能继续每 500ms 空转（否则关一个标签就留下一个永远不停的长轮询）。
        const msg = (e as Error)?.message ?? String(e);
        if (/没有标签页|HTTP 404/.test(msg)) {
          c.close();
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      since = nextSince;
    }
  };
  pump().catch(() => undefined);
  return c;
}
