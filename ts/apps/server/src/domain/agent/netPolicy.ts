/**
 * 网络域名白名单：对齐 app/agent/net_policy.py。
 *
 * 配置 agent_net_allow：空 = 不限制；非空时只允许命中名单的主机（支持子域名）。
 * 只作用于 fetch_url / download_file 这类「Agent 主动联网取内容」的工具。
 */
import { loadConfig } from "../config.ts";

type Dict = Record<string, unknown>;

function normHost(value: unknown): string {
  let s = String(value ?? "").trim().toLowerCase();
  if (!s) return "";
  if (s.includes("://")) {
    try {
      s = new URL(s).hostname || "";
    } catch {
      return "";
    }
  } else {
    s = s.split("/")[0].split(":")[0];
  }
  if (s.startsWith("*.")) s = s.slice(2);
  return s.replace(/^\.+|\.+$/g, "");
}

/** 当前白名单（去重后的主机名列表）；空列表表示不限制。 */
export function allowlist(conf: Dict | null = null): string[] {
  const cfg = conf ?? (loadConfig() as Dict);
  let raw = cfg["agent_net_allow"] ?? [];
  if (typeof raw === "string") {
    raw = raw.replace(/,/g, "\n").split(/\r?\n/);
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const host = normHost(item);
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

/** 返回 "" 表示放行，否则是拒绝原因（给模型看的文案）。 */
export function checkHost(host: unknown, conf: Dict | null = null): string {
  const allow = allowlist(conf);
  if (!allow.length) return "";
  const h = normHost(host);
  if (!h) return "URL 缺少主机名";
  for (const domain of allow) {
    if (h === domain || h.endsWith("." + domain)) return "";
  }
  return `域名不在白名单：${h}（可在「设置 → Agent → 网络域名白名单」添加，`
    + "留空 = 不限制）";
}

/** 对完整 URL 做白名单校验；返回 "" 表示放行。 */
export function checkUrl(url: unknown, conf: Dict | null = null): string {
  let host = "";
  try {
    host = new URL(String(url ?? "").trim()).hostname || "";
  } catch {
    // Python urlparse 很宽松：解析不出主机时按空主机处理（白名单为空则放行）
    host = "";
  }
  return checkHost(host, conf);
}

export { normHost };
