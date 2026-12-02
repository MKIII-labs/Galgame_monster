/**
 * Computer Use · 浏览器扩展桥（对齐 app/computer/bridge.py）。
 *
 * 扩展用 chrome.debugger 执行 CDP，通过本机 HTTP 长轮询取命令；
 * 所有桥请求必须带 X-Bridge-Key（持久保存在 data/config.json，不是进程 token）。
 * 队列与状态在 bridgeQueue.ts（纯内存），这里只做密钥、地址与事件汇。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { loadConfig, saveConfig } from "./config.ts";
import { mainPort } from "./runtime.ts";
import type { Dict } from "./mobile/types.ts";
import * as queue from "./bridgeQueue.ts";

export {
  BridgeError, available, call, heartbeat, lastSeenMs, poll, postResult, reset,
} from "./bridgeQueue.ts";

const KEY_CACHE_TTL = 1.0;
const keyCache = { value: "", at: 0 };
let eventSink: ((method: string, params: Dict) => void) | null = null;

/** 持久配对密钥：第一次取用时生成并写回配置。 */
export function key(): string {
  const now = Date.now() / 1000;
  if (keyCache.value && now - keyCache.at < KEY_CACHE_TTL) return keyCache.value;
  try {
    const cfg = loadConfig();
    let val = String(cfg["computer_bridge_key"] ?? "").trim();
    if (!val) {
      val = randomBytes(24).toString("base64url");
      cfg["computer_bridge_key"] = val;
      saveConfig(cfg);
    }
    keyCache.value = val;
    keyCache.at = now;
    return val;
  } catch {
    return "";
  }
}

/** 扩展用 ?k= 传密钥（避免自定义头触发 CORS 预检）。 */
export function checkKey(
  headers: { get(n: string): string | null } | null, queryKey = "",
): boolean {
  const want = key();
  if (!want) return false;
  const got = (headers?.get("X-Bridge-Key") ?? "") || queryKey || "";
  return got === want;
}

/** 控制端地址：优先 data/app_port.txt，其次当前进程实际端口。 */
export function baseUrl(): string {
  try {
    const raw = readFileSync(join(DATA_DIR, "app_port.txt"), "utf8").trim();
    const port = Number.parseInt(raw || "0", 10);
    if (port) return `http://127.0.0.1:${port}`;
  } catch {
    /* 没有 app_port.txt */
  }
  const port = mainPort();
  return port ? `http://127.0.0.1:${port}` : "";
}

/** 给用户复制到扩展设置里的一行：地址 + 密钥。 */
export function pairingString(): string {
  return `${baseUrl()}#${key()}`;
}

/** 连接状态 + 控制端地址。 */
export function status(): Dict {
  return { ...queue.statusCore(), base: baseUrl() };
}

export function setEventSink(fn: ((method: string, params: Dict) => void) | null): void {
  eventSink = fn;
}

export function pushEvent(method: string, params: Dict): void {
  const sink = eventSink;
  if (!sink) return;
  try {
    sink(method, params || {});
  } catch {
    /* ignore */
  }
}
