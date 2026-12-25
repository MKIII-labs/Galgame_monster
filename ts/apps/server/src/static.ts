/**
 * 静态资源（index.html 注入 CSRF Token、ETag/304、
 * 带 `?v=<mtime+size 版本>` 的不可变长缓存；无版本或版本不匹配时退回 no-cache）。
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
/** 静态资源缓存版本：MIME / 静态语义变化时递增，让浏览器旧缓存整体失效（也作为资源版本前缀）。 */
const STATIC_VERSION = "m3";
/** 单文件版本：mtime(ms) + size；文件改动后查询串变化，旧不可变缓存自然失效。 */
function statVersion(st: { mtimeMs: number; size: number }): string {
  return `${STATIC_VERSION}.${Math.trunc(st.mtimeMs).toString(36)}.${st.size.toString(36)}`;
}
function assetVersion(rel: string, cache?: Map<string, string>): string {
  const hit = cache?.get(rel);
  if (hit) return hit;
  let v = STATIC_VERSION;
  const root = resolve(WEB_DIR);
  const full = resolve(WEB_DIR, rel);
  if (full === root || full.startsWith(root + sep)) {
    try {
      const st = statSync(full);
      if (st.isFile()) v = statVersion(st);
    } catch {
      /* 文件不存在时退回手工版本号 */
    }
  }
  cache?.set(rel, v);
  return v;
}
/** 把 HTML 里引用的 `/static/...` 改成带 `?v=` 的版本化地址（首屏 CSS / JS / 图标都命中不可变长缓存）。 */
function versionStaticUrls(html: string, cache: Map<string, string>): string {
  return html.replace(/(["'])(\/static\/[^"'?#\s]+)\1/g, (_m, q: string, p: string) => {
    return `${q}${p}?v=${assetVersion(p.slice("/static/".length), cache)}${q}`;
  });
}
/** 运行时动态加载的静态资源（不经过 index.html / feature-loader 字面量）：一并纳入版本表。 */
const EXTRA_ASSET_PATHS = [
  "/static/vendor/pdfjs/pdf.min.mjs",
  "/static/vendor/pdfjs/pdf.worker.min.mjs",
  "/static/vendor/katex/katex.min.css",
  "/static/vendor/highlight/github.min.css",
  "/static/vendor/monaco/vs/loader.js",
];
/** 动态静态资源版本表：供 HTML 注入 `window.__GM_ASSET_V` / `__gmAssetUrl`。 */
function lazyAssetVersions(cache: Map<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (p: string) => {
    if (p in out) return;
    const rel = p.slice("/static/".length);
    const v = assetVersion(rel, cache);
    if (v !== STATIC_VERSION) out[p] = v;
  };
  try {
    const src = readFileSync(resolve(WEB_DIR, "feature-loader.js"), "utf8");
    for (const m of src.matchAll(/\/static\/[A-Za-z0-9_./-]+/g)) add(m[0]);
  } catch {
    /* feature-loader 缺失时不影响 HTML 输出 */
  }
  for (const p of EXTRA_ASSET_PATHS) add(p);
  return out;
}
/** 把 CSS 内 `/static/...` 的 url(...) 也改成版本化地址（字体 / 图标等跟随长缓存）。 */
function versionCssUrls(css: string, cache: Map<string, string>): string {
  return css.replace(/url\(\s*(['"]?)(\/static\/[^'")?#\s]+)\1\s*\)/g, (_m, q: string, p: string) => {
    return `url(${q}${p}?v=${assetVersion(p.slice("/static/".length), cache)}${q})`;
  });
}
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
    let html = raw.split("%%TOKEN%%").join(token).split("%%UI_MODE%%").join(uiMode)
      .split("%%BOOT_HAS_MSG%%").join(bootHasMsg ? "1" : "0");
    const verCache = new Map<string, string>();
    html = versionStaticUrls(html, verCache);
    const lazyMap = lazyAssetVersions(verCache);
    if (Object.keys(lazyMap).length) {
      const urlFn = 'window.__gmAssetUrl=function(p){var m=window.__GM_ASSET_V;var v=m&&m[p];'
        + 'if(!v)return p;return p+(p.indexOf("?")>=0?"&":"?")+"v="+encodeURIComponent(v);};';
      const tag = `<script>window.__GM_ASSET_V=${JSON.stringify(lazyMap).replace(/</g, "\\u003c")};${urlFn}</script>`;
      html = html.includes("<head>") ? html.replace("<head>", "<head>\n" + tag) : tag + html;
    }
    const body = Buffer.from(html, "utf8");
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
  const reqVer = new URL(req.url, "http://127.0.0.1").searchParams.get("v");
  const immutable = !!reqVer && reqVer === statVersion(st);
  const headers: Record<string, string> = {
    ETag: etag,
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    // 304 也要带 Content-Type：否则浏览器会沿用缓存里可能已过时的 MIME
    "Content-Type": ctype,...SECURITY_HEADERS,
  };
  if (compressible) headers["Vary"] = "Accept-Encoding";
  if ((req.headers.get("If-None-Match") ?? "").includes(etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (!existsSync(path)) return textResponse("not found", 404);
  let raw = readFileSync(path);
  if (ext === ".css") {
    const verCache = new Map<string, string>();
    raw = Buffer.from(versionCssUrls(raw.toString("utf8"), verCache), "utf8");
  }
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
