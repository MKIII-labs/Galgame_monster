/**
 * 抓取护栏。
 *
 * 只允许公网 http(s)：本机 / 内网 / 链路本地 / 保留地址一律拒绝；
 * 手动跟重定向（最多 3 跳），每一跳都重新校验，防 SSRF。
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
  + " (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
export const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,"
    + "image/avif,image/webp,*/*;q=0.8",
};
function privateIPv4(ip: string): boolean {
  const parts = ip.split(".").map((x) => Number.parseInt(x, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}
function privateIPv6(raw: string): boolean {
  let ip = raw.toLowerCase();
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  if (ip === "::" || ip === "::1") return true;
  // IPv4 mapped（::ffff:127.0.0.1）
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return privateIPv4(mapped[1]);
  if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // fc00::/7
  if (/^fe[89ab]/.test(ip)) return true; // fe80::/10
  if (ip.startsWith("ff")) return true; // 组播
  return false;
}
function privateIP(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return privateIPv4(ip);
  if (kind === 6) return privateIPv6(ip);
  return false;
}
/** 这个 URL 能不能安全抓取？返回 "" 表示通过，否则是拒绝原因。 */
export async function publicUrlError(url: unknown): Promise<string> {
  let u: URL;
  try {
    u = new URL(String(url ?? "").trim());
  } catch {
    return "URL 解析失败";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "只支持 http(s) URL";
  const host = (u.hostname || "").trim().toLowerCase();
  if (!host) return "URL 缺少主机名";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return `不允许访问本机 / 内网地址：${host}`;
  }
  let infos: Array<{ address: string }> = [];
  try {
    infos = await lookup(host, { all: true });
  } catch (e) {
    return `域名解析失败：${(e as Error).message}`;
  }
  for (const info of infos) {
    if (privateIP(info.address)) return `不允许访问内网地址：${host}`;
  }
  return "";
}
interface PublicGetOptions {
  timeout?: number;
  headers?: Record<string, string>;
  maxRedirects?: number;
}
interface PublicGetResult {
  res: Response;
  finalUrl: string;
}
export interface PublicGetOutcome {
  res: Response | null;
  finalUrl: string;
  /** 失败原因（成功时为空串）；供抓取链路把具体原因回传给调用方 / 界面。 */
  error: string;
}
/** 不自动跟随重定向的 GET：每一跳都重新做公网校验；带失败原因版本。 */
export async function publicGetOutcome(url: unknown, opts: PublicGetOptions = {},): Promise<PublicGetOutcome> {
  let cur = String(url ?? "").trim();
  const timeout = opts.timeout ?? 20;
  const headers = opts.headers ?? {};
  const maxRedirects = opts.maxRedirects ?? 3;
  for (let i = 0; i <= maxRedirects; i += 1) {
    const blocked = await publicUrlError(cur);
    if (blocked) return { res: null, finalUrl: cur, error: blocked };
    let res: Response;
    try {
      res = await fetch(cur, {
        method: "GET", redirect: "manual", headers, signal: AbortSignal.timeout(Math.max(1, timeout) * 1000),
      });
    } catch (e) {
      const err = e as Error;
      const msg = String(err?.message || err || "");
      const timedOut = String(err?.name || "") === "TimeoutError" || String(err?.name || "") === "AbortError"
        || /abort|timeout/i.test(msg);
      return { res: null, finalUrl: cur, error: timedOut ? "请求超时" : `网络错误：${msg.slice(0, 80)}` };
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location") || "";
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      if (!loc) return { res: null, finalUrl: cur, error: "重定向缺少 Location" };
      try {
        cur = new URL(loc, cur).href;
      } catch {
        return { res: null, finalUrl: cur, error: "重定向地址无效" };
      }
      continue;
    }
    return { res, finalUrl: cur, error: "" };
  }
  return { res: null, finalUrl: cur, error: "重定向次数过多" };
}
/** 不自动跟随重定向的 GET：每一跳都重新做公网校验。 */
export async function publicGet(url: unknown, opts: PublicGetOptions = {},): Promise<PublicGetResult | null> {
  const out = await publicGetOutcome(url, opts);
  return out.res ? { res: out.res, finalUrl: out.finalUrl } : null;
}
