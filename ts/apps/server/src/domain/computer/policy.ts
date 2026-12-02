/**
 * Computer Use · 安全策略层（对齐 app/computer/policy.py）。
 *
 * 只做「能不能碰这个地址」的判断，不碰浏览器。
 * 三层闸门：
 *   1. 硬拒绝：自带敏感站点（银行 / 支付 / 邮箱 / 密码管理器）与自身界面
 *   2. 白名单：config.computer_sites，为空表示「一律要授权」
 *   3. 会话内授权：用户点过「本轮都允许」的 host，只活在进程内
 *
 * 设计原则：**宁可多问一次，不可默认放行**。白名单为空时，任何 http(s) 都要授权。
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { DATA_DIR, ROOT } from "@gm/shared";
import { loadConfig } from "../config.ts";

type Dict = Record<string, unknown>;

/** 内置敏感站点（P0 不允许通过配置解除）：命中即拒绝，连授权弹窗都不给。 */
export const SENSITIVE_HOSTS = [
  // 银行
  "*.icbc.com.cn", "*.ccb.com", "*.abchina.com", "*.boc.cn", "*.cmbchina.com",
  "*.bankofchina.com", "*.bankcomm.com", "*.psbc.com", "*.cib.com.cn",
  // 支付
  "*.alipay.com", "*.paypal.com", "*.stripe.com", "*.pay.qq.com",
  // 邮箱
  "mail.google.com", "outlook.live.com", "outlook.office.com",
  "mail.qq.com", "mail.163.com", "mail.126.com",
  // 密码管理器
  "*.1password.com", "*.lastpass.com", "*.bitwarden.com", "*.dashlane.com",
  "*.keeper.io",
];

const ALLOWED_SCHEMES = ["http", "https", "file"];
const SPECIAL_SCHEMES = ["file:", "javascript:", "data:", "chrome:", "edge:"];

const sessionGranted = new Set<string>();

export type Decision = "allow" | "ask" | "deny";

export interface UrlInfo {
  scheme: string;
  host: string;
  port: number;
  path: string;
}

/** 测试可注入配置读取 / 自身端口，避免读真实 data 目录。 */
let configProvider: (() => Dict) | null = null;
let ownPortProvider: (() => number) | null = null;

export function setConfigProvider(fn: (() => Dict) | null): void {
  configProvider = fn;
}

export function setOwnPortProvider(fn: (() => number) | null): void {
  ownPortProvider = fn;
}

function cfg(): Dict {
  try {
    return (configProvider ?? loadConfig)() ?? {};
  } catch {
    return {};
  }
}

/** 本项目服务的端口：从 data/app_port.txt 读，读不到返回 0。 */
export function ownPort(): number {
  if (ownPortProvider) {
    try {
      return Math.trunc(Number(ownPortProvider()) || 0);
    } catch {
      return 0;
    }
  }
  try {
    const raw = readFileSync(join(DATA_DIR, "app_port.txt"), "utf8").trim();
    return Math.trunc(Number.parseInt(raw || "0", 10) || 0);
  } catch {
    return 0;
  }
}

/** fnmatch 的极简版：只处理站点白名单用得到的 * 与 ?。 */
function fnmatchCase(name: string, pattern: string): boolean {
  let re = "^";
  for (const ch of pattern) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  re += "$";
  try {
    return new RegExp(re).test(name);
  } catch {
    return false;
  }
}

function hostMatch(host: unknown, pattern: unknown): boolean {
  const h = String(host ?? "").toLowerCase().replace(/^\.+|\.+$/g, "");
  const p = String(pattern ?? "").toLowerCase().trim();
  if (!h || !p) return false;
  if (p.startsWith("*.")) {
    const base = p.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  return fnmatchCase(h, p);
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/** 站点列表兼容三种历史格式：数组、换行分隔、逗号分隔。 */
function patterns(value: unknown): string[] {
  let parts: string[] = [];
  if (typeof value === "string") {
    parts = value.split(/[\s,;，；]+/);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") parts.push(...item.split(/[\s,;，；]+/));
      else if (item) parts.push(String(item));
    }
  } else {
    return [];
  }
  return parts.map((p) => p.trim().toLowerCase()).filter(Boolean);
}

/**
 * 站点授权档位：ask（每次询问）/ auto（自动批准，只拦可疑）/ allow（始终允许）。
 *
 * 新配置读 computer_site_mode；旧配置没有这个键时按 computer_browser_unrestricted 推导，
 * 保证升级后行为不变。
 */
export function siteMode(config?: Dict): string {
  const c = config && typeof config === "object" ? config : cfg();
  const mode = String(c["computer_site_mode"] ?? "").trim().toLowerCase();
  if (mode === "ask" || mode === "auto" || mode === "allow") {
    // 旧配置残留：unrestricted=true 但 mode 被默认值写成了 ask。
    if (mode === "ask" && c["computer_browser_unrestricted"]) return "allow";
    return mode;
  }
  return c["computer_browser_unrestricted"] ? "allow" : "ask";
}

/** auto 档位下需要额外确认的地址：http、IP、非常规端口、punycode、无点主机名。 */
function suspicious(info: UrlInfo): boolean {
  if (!info) return true;
  const host = info.host || "";
  const port = Math.trunc(Number(info.port) || 0);
  if (isLoopback(host)) return false;
  if (info.scheme === "http") return true;
  if (!host) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (host.startsWith("[") || host.includes(":")) return true;
  if (host.includes("xn--")) return true;
  if (!host.includes(".")) return true;
  if (port && port !== 80 && port !== 443) return true;
  return false;
}

/** 最小 URL 解析：不引入边界宽松的解析器，只认 scheme://host[:port]/path。 */
export function splitUrl(url: unknown): UrlInfo | null {
  const raw = String(url ?? "").trim();
  if (!raw) return null;
  const low = raw.toLowerCase();
  let rest = "";
  let matched = false;
  for (const sch of ALLOWED_SCHEMES) {
    if (low.startsWith(`${sch}://`)) {
      rest = raw.slice(sch.length + 3);
      matched = true;
      break;
    }
  }
  if (!matched) {
    if (SPECIAL_SCHEMES.some((p) => low.startsWith(p))) {
      return { scheme: low.split(":", 1)[0] ?? "", host: "", port: 0, path: raw };
    }
    return null;
  }
  const head = rest.split("/", 1)[0] ?? "";
  if (head.includes("@")) return null;          // user:pass@host 一律不接受
  const slash = rest.indexOf("/");
  const path = slash >= 0 ? `/${rest.slice(slash + 1)}` : "/";
  let host = head;
  let port = 0;
  if (head.startsWith("[")) {                  // IPv6
    const close = head.indexOf("]");
    host = head.slice(0, close + 1);
    const tail = head.slice(close + 1);
    if (tail.startsWith(":")) {
      const p = tail.slice(1);
      port = /^\d+$/.test(p) ? Number(p) : 0;
    }
  } else if (head.includes(":")) {
    const idx = head.lastIndexOf(":");
    host = head.slice(0, idx);
    const p = head.slice(idx + 1);
    port = /^\d+$/.test(p) ? Number(p) : 0;
  }
  return { scheme: low.split(":", 1)[0] ?? "", host: host.toLowerCase(), port, path };
}

function insideWebDir(absPath: string): boolean {
  try {
    const web = resolve(ROOT, "web").toLowerCase();
    const p = resolve(absPath).toLowerCase();
    return p === web || p.startsWith(web + sep);
  } catch {
    return false;
  }
}

/**
 * 沙箱内的绝对路径（对齐 resolve_path 的写类语义）。
 * 拿不到 / 越界返回 null；file:// 只允许沙箱内的 HTML。
 */
function resolveSandboxFile(sandbox: unknown, path: string): string | null {
  const rootRaw = String(sandbox ?? "").trim();
  if (!rootRaw) return null;
  try {
    const root = resolve(rootRaw);
    let raw = path.replace(/\\/g, "/");
    const target = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
    const lowerRoot = root.toLowerCase();
    const lowerTarget = target.toLowerCase();
    if (lowerTarget !== lowerRoot && !lowerTarget.startsWith(lowerRoot + sep)) return null;
    return target;
  } catch {
    return null;
  }
}

/** 文件路径 → file:// URL（处理盘符、空格与非 ASCII）。 */
export function urlOfFile(path: unknown): string {
  let p = resolve(String(path ?? "")).replace(/\\/g, "/");
  if (!p.startsWith("/")) p = "/" + p;
  const out: string[] = [];
  for (const ch of p) {
    if (/^[\p{L}\p{N}]$/u.test(ch) || "/:-._~".includes(ch)) {
      out.push(ch);
      continue;
    }
    for (const b of Buffer.from(ch, "utf8")) {
      out.push("%" + b.toString(16).toUpperCase().padStart(2, "0"));
    }
  }
  return "file://" + out.join("");
}

/**
 * 判断一个地址能不能去。返回 [decision, reason]。
 *
 * decision: allow | ask | deny
 * 站点档位见 `siteMode()`：ask 每个新站点都问；auto 自动放行安全地址、
 * 只对 http / IP / 非常规端口 / punycode 等可疑地址询问；allow 始终允许。
 * sandbox：Agent 的沙箱根；file:// 只允许沙箱内的 HTML（避免读本机任意文件）。
 * skipAllowlist：完全放权档位（审批层已放行）下不再要求站点白名单，但内置禁区
 * （银行 / 支付 / 邮箱 / 密码管理器）、设置里的禁止站点、本项目自身界面照旧拒绝。
 */
export function check(
  url: unknown, sandbox: unknown = null, skipAllowlist = false,
): [Decision, string] {
  const info = splitUrl(url);
  if (!info) return ["deny", `地址格式不支持：${String(url ?? "") || "(空)"}`];
  const c = cfg();
  const mode = siteMode(c);
  const skip = Boolean(skipAllowlist) || mode === "allow";

  if (info.scheme === "file") {
    let path = info.path;
    if (path.startsWith("/") && path.length > 2 && path[2] === ":") {
      path = path.slice(1);                     // /D:/x → D:/x
    }
    if (insideWebDir(path)) return ["deny", "拒绝操作本项目界面（web/ 目录）"];
    const abs = resolveSandboxFile(sandbox, path);
    if (!abs) return ["deny", "file:// 只允许 Agent 沙箱内的 .html（当前没有可用沙箱）"];
    if (!/\.(html|htm)$/i.test(abs)) return ["deny", "file:// 只允许 .html / .htm"];
    const why = `打开沙箱内本地页面 ${abs.split(/[\\/]/).pop() ?? ""}`;
    return [skip || mode === "auto" ? "allow" : "ask", why];
  }

  if (info.scheme !== "http" && info.scheme !== "https") {
    return ["deny", `只支持 http / https：${info.scheme}`];
  }

  for (const pat of SENSITIVE_HOSTS) {
    if (hostMatch(info.host, pat)) {
      return ["deny", `内置禁区：${info.host}（银行 / 支付 / 邮箱 / 密码管理器不交给 AI 操作）`];
    }
  }

  // 自身界面：同端口 = 我们自己
  const mine = ownPort();
  if (isLoopback(info.host) && mine && info.port === mine) {
    return ["deny", `拒绝操作本项目界面（端口 ${mine} 是本程序）`];
  }

  for (const pat of patterns(c["computer_extra_block"])) {
    if (hostMatch(info.host, pat)) return ["deny", `设置里的禁止站点：${pat}`];
  }

  // 白名单与本次进程内授权，在任何档位下都直接放行
  for (const pat of patterns(c["computer_sites"])) {
    if (hostMatch(info.host, pat)) return ["allow", ""];
  }
  if (sessionGranted.has(info.host)) return ["allow", ""];

  if (skip) return ["allow", ""];
  if (mode === "auto" && !suspicious(info)) return ["allow", ""];
  return ["ask", `站点 ${info.host} 尚未授权（设置 → Computer Use 可加入白名单）`];
}

export function grantSession(host: unknown): void {
  const h = String(host ?? "").trim().toLowerCase();
  if (h) sessionGranted.add(h);
}

export function clearSession(): void {
  sessionGranted.clear();
}

export function hostOf(url: unknown): string {
  return splitUrl(url)?.host ?? "";
}
