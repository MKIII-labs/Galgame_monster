/**
 * 静态资源：对齐 app/httpd.py 的 _static（index.html 注入 CSRF Token、
 * ETag/304、Cache-Control: no-cache）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { WEB_DIR } from "@gm/shared";
import { SECURITY_HEADERS, textResponse } from "./http.ts";
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".wasm": "application/wasm", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8", ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8", ".woff2": "font/woff2", ".woff": "font/woff",
  ".ttf": "font/ttf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".ico": "image/x-icon",
};
function staticFilePath(rel: string): string {
  const root = resolve(WEB_DIR);
  const full = resolve(WEB_DIR, rel);
  if (full !== root && !full.startsWith(root + sep)) return "";
  try {
    return statSync(full).isFile() ? full : "";
  } catch {
    return "";
  }
}
/** 静态资源缓存版本：MIME / 静态语义变化时递增，让浏览器旧缓存整体失效。 */
const STATIC_VERSION = "m3";
/** 可压缩类型与压缩缓存（按 mtime + size 失效）：raw 只读一次，按需产出 br / gzip。 */
const COMPRESSIBLE = /\.(?:js|mjs|css|json|svg|txt|xml|md|map|webmanifest)$/i;
const COMPRESS_MIN_BYTES = 1024;
const BROTLI_OPTS = {
  params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: 0 },
};
const GZIP_OPTS = { level: 6 } as const;
const ENC_CACHE = new Map<string, { mtimeMs: number; size: number; br: Buffer | null; gz: Buffer | null }>();
const ENC_CACHE_MAX = 160;
function encodeAsset(path: string, raw: Buffer, mtimeMs: number, size: number): { br: Buffer | null; gz: Buffer | null } {
  const hit = ENC_CACHE.get(path);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit;
  let br: Buffer | null = null;
  let gz: Buffer | null = null;
  try {
    br = brotliCompressSync(raw, BROTLI_OPTS);
    gz = gzipSync(raw, GZIP_OPTS);
  } catch {
    br = null;
    gz = null;
  }
  const entry = { mtimeMs, size, br, gz };
  ENC_CACHE.set(path, entry);
  while (ENC_CACHE.size > ENC_CACHE_MAX) {
    const first = ENC_CACHE.keys().next();
    if (first.done) break;
    ENC_CACHE.delete(first.value);
  }
  return entry;
}
function pickEncoding(req: Request): "br" | "gzip" | "" {
  const ae = String(req.headers.get("accept-encoding") ?? "").toLowerCase();
  if (/\bbr\b/.test(ae)) return "br";
  if (/\bgzip\b/.test(ae)) return "gzip";
  return "";
}
export function serveStatic(rel: string, token: string, req: Request, uiMode = "solo", bootHasMsg = false,): Response {
  const path = staticFilePath(rel);
  if (!path) return textResponse("not found", 404);
  if (path.endsWith(".html")) {
    const raw = readFileSync(path, "utf8");
    const body = Buffer.from(raw.split("%%TOKEN%%").join(token).split("%%UI_MODE%%").join(uiMode)
        .split("%%BOOT_HAS_MSG%%").join(bootHasMsg ? "1" : "0"), "utf8",);
    return new Response(body, {
      status: 200, headers: {
        "Content-Type": "text/html; charset=utf-8", "Content-Length": String(body.length), "Cache-Control": "no-store",
        ...SECURITY_HEADERS,
      },
    });
  }
  const st = statSync(path);
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const ctype = MIME[ext] ?? "application/octet-stream";
  const baseEtag = `"${STATIC_VERSION}-${Math.trunc(st.mtimeMs / 1000).toString(16)}-${st.size.toString(16)}`;
  const compressible = COMPRESSIBLE.test(path) && st.size >= COMPRESS_MIN_BYTES;
  const want = compressible ? pickEncoding(req) : "";
  const etag = want ? `${baseEtag}-${want}"` : `${baseEtag}"`;
  const headers: Record<string, string> = {
    ETag: etag, "Cache-Control": "no-cache",
    // 304 也要带 Content-Type：否则浏览器会沿用缓存里可能已过时的 MIME
    "Content-Type": ctype,...SECURITY_HEADERS,
  };
  if (compressible) headers["Vary"] = "Accept-Encoding";
  if ((req.headers.get("If-None-Match") ?? "").includes(etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (!existsSync(path)) return textResponse("not found", 404);
  const raw = readFileSync(path);
  let body: Buffer = raw;
  if (want) {
    const enc = encodeAsset(path, raw, st.mtimeMs, st.size);
    const picked = want === "br" ? enc.br : enc.gz;
    if (picked && picked.length < raw.length) {
      body = picked;
      headers["Content-Encoding"] = want;
    }
  }
  headers["Content-Length"] = String(body.length);
  return new Response(body, { status: 200, headers });
}
