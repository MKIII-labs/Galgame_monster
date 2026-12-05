/**
 * 静态资源：对齐 app/httpd.py 的 _static（index.html 注入 CSRF Token、
 * ETag/304、Cache-Control: no-cache）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { WEB_DIR } from "@gm/shared";
import { SECURITY_HEADERS, textResponse } from "./http.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
};

export function staticFilePath(rel: string): string {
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
const STATIC_VERSION = "m2";

export function serveStatic(
  rel: string,
  token: string,
  req: Request,
  uiMode = "solo",
  bootHasMsg = false,
): Response {
  const path = staticFilePath(rel);
  if (!path) return textResponse("not found", 404);

  if (path.endsWith(".html")) {
    const raw = readFileSync(path, "utf8");
    const body = Buffer.from(
      raw.split("%%TOKEN%%").join(token)
        .split("%%UI_MODE%%").join(uiMode)
        .split("%%BOOT_HAS_MSG%%").join(bootHasMsg ? "1" : "0"),
      "utf8",
    );
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(body.length),
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS,
      },
    });
  }

  const st = statSync(path);
  const etag = `"${STATIC_VERSION}-${Math.trunc(st.mtimeMs / 1000).toString(16)}-${st.size.toString(16)}"`;
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const ctype = MIME[ext] ?? "application/octet-stream";
  const headers: Record<string, string> = {
    ETag: etag,
    "Cache-Control": "no-cache",
    // 304 也要带 Content-Type：否则浏览器会沿用缓存里可能已过时的 MIME
    "Content-Type": ctype,
    ...SECURITY_HEADERS,
  };
  if ((req.headers.get("If-None-Match") ?? "").includes(etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (!existsSync(path)) return textResponse("not found", 404);
  const body = readFileSync(path);
  headers["Content-Length"] = String(body.length);
  return new Response(body, { status: 200, headers });
}
