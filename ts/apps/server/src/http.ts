/**
 * HTTP 基础设施：安全头、JSON、gzip 判定、Origin/Host 校验。
 * 语义对齐 app/httpd.py（未授权 403、404 返回 {"error": "not found"}）。
 */
import { gzipSync } from "node:zlib";

export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Content-Security-Policy": "frame-ancestors 'self'",
  "Referrer-Policy": "no-referrer",
};

export interface Ctx {
  req: Request;
  url: URL;
  /** 已解析的 JSON 请求体（解析失败为 {}） */
  body(): Promise<Record<string, unknown>>;
  /** 原始请求体字节（上传类接口用） */
  bodyBytes(): Promise<Uint8Array>;
  header(name: string): string;
}

export function makeCtx(req: Request): Ctx {
  let cachedBody: Record<string, unknown> | null = null;
  let cachedBytes: Uint8Array | null = null;
  return {
    req,
    url: new URL(req.url),
    header(name: string): string {
      return req.headers.get(name) ?? "";
    },
    async body(): Promise<Record<string, unknown>> {
      if (cachedBody !== null) return cachedBody;
      try {
        const text = await req.text();
        const obj = text ? JSON.parse(text) : {};
        cachedBody = obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
      } catch {
        cachedBody = {};
      }
      return cachedBody ?? {};
    },
    async bodyBytes(): Promise<Uint8Array> {
      if (cachedBytes !== null) return cachedBytes;
      cachedBytes = new Uint8Array(await req.arrayBuffer());
      return cachedBytes;
    },
  };
}

function acceptsGzip(header: string): boolean {
  for (const part of String(header ?? "").split(",")) {
    const [nameRaw, ...paramParts] = part.split(";");
    const name = nameRaw.trim().toLowerCase();
    if (name !== "gzip" && name !== "*") continue;
    const params = paramParts.join(";").replace(/\s+/g, "").toLowerCase();
    if (params === "q=0" || params === "q=0.0" || params === "q=0.00" || params === "q=0.000") {
      continue;
    }
    return true;
  }
  return false;
}

const JSON_GZIP_MIN = 8192;

export function jsonResponse(
  obj: unknown,
  code = 200,
  req?: Request,
  extra: Record<string, string> = {},
): Response {
  let body = Buffer.from(JSON.stringify(obj), "utf8");
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...extra,
  };
  if (req && body.length >= JSON_GZIP_MIN && acceptsGzip(req.headers.get("Accept-Encoding") ?? "")) {
    body = gzipSync(body, { level: 5 });
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
  }
  return new Response(body, { status: code, headers });
}

export function textResponse(
  text: string | Uint8Array,
  code = 200,
  ctype = "text/plain; charset=utf-8",
  extra: Record<string, string> = {},
): Response {
  const body = typeof text === "string" ? Buffer.from(text, "utf8") : text;
  return new Response(body, {
    status: code,
    headers: {
      "Content-Type": ctype,
      "Content-Length": String(body.length),
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
      ...extra,
    },
  });
}

/** Origin 必须与 Host 同源；没有 Origin（非浏览器客户端）放行。 */
export function sameOriginOk(origin: string, host: string): boolean {
  const o = String(origin ?? "").trim();
  if (!o) return true;
  let parsed: URL;
  try {
    parsed = new URL(o);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!parsed.host) return false;
  return parsed.host.toLowerCase() === String(host ?? "").trim().toLowerCase();
}

export function hostOk(hostHeader: string): boolean {
  const host = String(hostHeader ?? "").split(":")[0];
  return host === "127.0.0.1" || host === "localhost";
}

/** 统一错误响应（API 模块共用）。 */
export function bad(h: { req: Request }, msg: string, code = 400): Response {
  return jsonResponse({ ok: false, error: msg }, code, h.req);
}
