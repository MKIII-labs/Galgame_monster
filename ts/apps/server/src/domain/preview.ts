/**
 * IDE 内置网页预览（对齐 app/preview.py）：
 * - 静态：把沙箱目录挂到 127.0.0.1:<随机端口>，只读、只监听本机；
 * - dev：把本机 dev server 反向代理到带 token 的地址，并注入预览桥（元素选择 / 控制台采集）。
 *
 * 与 Python 的差异：WebSocket（HMR）用 Bun 的 WebSocket 客户端转发，只保证消息级
 * 双向转发，不复制逐字节握手；上游请求用 node:http(s) 发出以便完全控制 Host 等头。
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { isSecretPath } from "./agent/approval.ts";
import { realPath, relPath, resolvePath, SandboxError } from "./agent/sandbox.ts";
import { cleanSandbox } from "./agent.ts";

const BRIDGE_PATH = "/__gm_preview_bridge.js";

const BRIDGE_JS = String.raw`
(function () {
  if (window.__gmPreviewBridge) return;
  window.__gmPreviewBridge = true;
  var MAX = 30;
  var seen = Object.create(null);
  var queue = [];
  var pick = false;
  var last = null;
  var box = null;

  function post(type, data) {
    try { parent.postMessage({ __gmPreview: 1, type: type, data: data }, '*'); } catch (e) {}
  }
  function str(v) {
    try {
      if (v instanceof Error) return v.stack || (v.name + ': ' + v.message);
      if (typeof v === 'string') return v;
      if (typeof v === 'undefined') return 'undefined';
      if (typeof v === 'function') return '[function ' + (v.name || 'anonymous') + ']';
      if (v && typeof v === 'object') return JSON.stringify(v);
      return String(v);
    } catch (e) { return String(v); }
  }
  function report(kind, text, extra) {
    var s = String(text || '').slice(0, 4000);
    if (!s) return;
    var key = kind + '|' + s;
    if (seen[key]) return;
    seen[key] = 1;
    var item = { kind: kind, text: s, time: Date.now(), url: location.href };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) item[k] = extra[k];
      }
    }
    queue.push(item);
    if (queue.length > MAX) queue.shift();
    post('console-batch', queue);
  }

  ['error', 'warn'].forEach(function (kind) {
    var orig = console[kind] ? console[kind].bind(console) : function () {};
    console[kind] = function () {
      var parts = [];
      for (var i = 0; i < arguments.length; i++) parts.push(str(arguments[i]));
      report(kind, parts.join(' '));
      try { orig.apply(console, arguments); } catch (e) {}
    };
  });
  window.addEventListener('error', function (e) {
    if (e && e.target && e.target !== window && e.target.tagName) {
      report('error', 'Failed to load <' + String(e.target.tagName).toLowerCase() + '> ' +
        (e.target.src || e.target.href || ''), { source: 'resource' });
      return;
    }
    var msg = (e && e.message) ? e.message : 'Script error';
    var where = (e && e.filename) ? (e.filename + ':' + (e.lineno || 0) + ':' + (e.colno || 0)) : '';
    report('error', msg + (where ? '\n  at ' + where : ''), { source: 'window.onerror' });
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    report('error', 'Unhandled promise rejection: ' + str(e && e.reason),
      { source: 'unhandledrejection' });
  });

  function overlay() {
    if (box) return box;
    box = document.createElement('div');
    box.setAttribute('data-gm-preview-overlay', '1');
    box.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;' +
      'border:2px solid #4d6bfe;background:rgba(77,107,254,.12);border-radius:2px;' +
      'display:none;box-sizing:border-box;transition:all .05s linear;';
    (document.body || document.documentElement).appendChild(box);
    return box;
  }
  function usable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === box || (el.closest && el.closest('[data-gm-preview-overlay]'))) return false;
    var tag = String(el.tagName || '').toLowerCase();
    return tag !== 'html' && tag !== 'body';
  }
  function selectorOf(el) {
    var parts = [];
    var node = el;
    var depth = 0;
    while (node && node.nodeType === 1 && depth < 4) {
      var s = String(node.tagName).toLowerCase();
      if (node.id) { s += '#' + node.id; parts.unshift(s); break; }
      var cls = (node.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
      var p = node.parentNode;
      if (p && p.children) {
        var same = 0, idx = 0;
        for (var i = 0; i < p.children.length; i++) {
          if (p.children[i].tagName === node.tagName) {
            same++;
            if (p.children[i] === node) idx = same;
          }
        }
        if (same > 1) s += ':nth-of-type(' + idx + ')';
      }
      parts.unshift(s);
      node = node.parentNode;
      depth++;
    }
    return parts.join(' > ');
  }
  function styleOf(el) {
    var c = getComputedStyle(el);
    var keys = ['display', 'position', 'width', 'height', 'color', 'background-color',
      'font-size', 'font-weight', 'line-height', 'padding', 'margin', 'border',
      'border-radius', 'flex', 'grid-template-columns', 'gap', 'opacity'];
    var out = [];
    for (var i = 0; i < keys.length; i++) {
      var v = c.getPropertyValue(keys[i]);
      if (v) out.push(keys[i] + ': ' + v);
    }
    return out.join('; ');
  }
  function infoOf(el) {
    var r = el.getBoundingClientRect();
    var html = '';
    try { html = el.outerHTML || ''; } catch (e) {}
    return {
      tag: String(el.tagName || '').toLowerCase(),
      id: el.id || '',
      classes: (el.getAttribute('class') || '').trim(),
      selector: selectorOf(el),
      text: String(el.innerText || el.textContent || '').trim().slice(0, 300),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      styles: styleOf(el),
      html: html.slice(0, 1200),
      page: location.href,
      title: document.title || ''
    };
  }
  function setPick(on) {
    pick = !!on;
    var b = overlay();
    if (!pick) {
      b.style.display = 'none';
      last = null;
      document.documentElement.style.cursor = '';
    } else {
      document.documentElement.style.cursor = 'crosshair';
    }
    post('pick-state', { on: pick });
  }

  document.addEventListener('mousemove', function (e) {
    if (!pick) return;
    var el = e.target;
    if (!usable(el) || el === last) return;
    last = el;
    var r = el.getBoundingClientRect();
    var b = overlay();
    b.style.display = 'block';
    b.style.left = r.left + 'px';
    b.style.top = r.top + 'px';
    b.style.width = r.width + 'px';
    b.style.height = r.height + 'px';
  }, true);
  document.addEventListener('click', function (e) {
    if (!pick) return;
    var el = e.target;
    if (!usable(el)) return;
    e.preventDefault();
    e.stopPropagation();
    var data = infoOf(el);
    setPick(false);
    post('pick', data);
  }, true);
  document.addEventListener('keydown', function (e) {
    if (pick && (e.key === 'Escape' || e.keyCode === 27)) {
      e.preventDefault();
      setPick(false);
      post('pick-cancel', {});
    }
  }, true);

  window.addEventListener('message', function (e) {
    var d = e.data || {};
    if (d.__gmPreviewCmd === 'pick') setPick(!!d.on);
    else if (d.__gmPreviewCmd === 'clear') {
      queue.length = 0;
      seen = Object.create(null);
      post('console-batch', []);
    } else if (d.__gmPreviewCmd === 'state') {
      post('console-batch', queue);
      post('pick-state', { on: pick });
    }
  });

  post('ready', { url: location.href, title: document.title });
})();
`;

export class PreviewTargetError extends Error {}

interface PreviewState {
  server: ReturnType<typeof Bun.serve> | null;
  mode: "static" | "dev";
  root: string;
  devTarget: string;
  devToken: string;
  devPrefix: string;
  devOpen: string;
}

const STATES = new Map<string, PreviewState>();

/** 每个会话一份预览实例；"" 作为 Agent 等无会话调用的公共槽位。 */
function stateOf(sid: string): PreviewState {
  let st = STATES.get(sid);
  if (!st) {
    st = {
      server: null,
      mode: "static",
      root: "",
      devTarget: "",
      devToken: "",
      devPrefix: "",
      devOpen: "/",
    };
    STATES.set(sid, st);
  }
  return st;
}

function resetState(st: PreviewState): void {
  if (st.server) {
    try {
      st.server.stop(true);
    } catch {
      /* ignore */
    }
  }
  st.server = null;
  st.mode = "static";
  st.root = "";
  st.devTarget = "";
  st.devToken = "";
  st.devPrefix = "";
  st.devOpen = "/";
}

function bridgeTag(token = ""): string {
  return `<script src="${token ? "/" + token : ""}${BRIDGE_PATH}" data-gm-preview="1"></script>`;
}

/** 把桥接脚本插到 </body> 前；没有 body 就追加。 */
function injectHtml(body: Buffer, tag: string): Buffer {
  const tagBuf = Buffer.from(tag, "utf8");
  if (body.includes(tagBuf)) return body;
  const idx = body.toString("latin1").toLowerCase().lastIndexOf("</body>");
  if (idx >= 0) return Buffer.concat([body.subarray(0, idx), tagBuf, body.subarray(idx)]);
  return Buffer.concat([body, tagBuf]);
}

function bridgeResponse(extra: Record<string, string> = {}): Response {
  return new Response(BRIDGE_JS, {
    status: 200,
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    },
  });
}

function quotePath(rel: string): string {
  return rel.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

/** 预览 URL 里对相对路径做同 `urllib.parse.quote(rel, safe="/")` 的编码。 */
export function quoteRel(rel: string): string {
  return quotePath(rel);
}

// ---------------------------------------------------------------- 静态预览

function startStatic(sid: string, root: string): string {
  const absRoot = realPath(root);
  const st = stateOf(sid);
  const prev = st.server;
  if (prev) {
    try {
      prev.stop(true);
    } catch {
      /* ignore */
    }
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let pathname = url.pathname;
      try {
        pathname = decodeURIComponent(pathname);
      } catch {
        /* 保留原样，下面按非法路径处理 */
      }
      if (pathname === BRIDGE_PATH) return bridgeResponse();
      if (pathname.includes("\u0000")) return new Response("Forbidden", { status: 403 });
      let rel = pathname.replace(/^\/+/, "");
      if (!rel || rel.endsWith("/")) rel += "index.html";
      let abs: string;
      try {
        abs = resolvePath(absRoot, rel, true, true);
        const rootReal = realPath(absRoot);
        if (abs !== rootReal && !abs.startsWith(rootReal + (process.platform === "win32" ? "\\" : "/"))) {
          return new Response("Forbidden", { status: 403 });
        }
        if (isSecretPath(rel)) return new Response("Forbidden", { status: 403 });
      } catch {
        return new Response("Forbidden", { status: 403 });
      }
      let isDir = false;
      try {
        isDir = statSync(abs).isDirectory();
      } catch {
        isDir = false;
      }
      if (isDir) abs = join(abs, "index.html");
      if (!existsSync(abs)) return new Response("Not Found", { status: 404 });
      const ext = abs.toLowerCase();
      if (ext.endsWith(".html") || ext.endsWith(".htm")) {
        try {
          const body = readFileSync(abs);
          return new Response(injectHtml(body, bridgeTag()), {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
          });
        } catch {
          return new Response("Not Found", { status: 404 });
        }
      }
      const file = Bun.file(abs);
      return new Response(file, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    },
  });
  st.server = server;
  st.mode = "static";
  st.root = absRoot;
  st.devTarget = "";
  st.devToken = "";
  st.devPrefix = "";
  st.devOpen = "/";
  return `http://127.0.0.1:${server.port}/`;
}

// ---------------------------------------------------------------- dev 代理

/** 把 dev server URL 的路径拆成 [挂载前缀, 要打开的页面]。 */
export function splitTargetPath(pathIn: unknown): [string, string] {
  let p = "";
  try {
    p = decodeURIComponent(String(pathIn ?? ""));
  } catch {
    p = String(pathIn ?? "");
  }
  if (!p || p === "/") return ["", "/"];
  if (p.endsWith("/")) return [p.replace(/\/+$/, ""), "/"];
  const name = p.slice(p.lastIndexOf("/") + 1);
  if (!name.includes(".")) return [p, "/"];
  const d = p.slice(0, p.lastIndexOf("/"));
  return [d.replace(/\/+$/, ""), "/" + name];
}

interface Target {
  scheme: "http" | "https";
  host: string;
  port: number;
  prefix: string;
  openPath: string;
  origin: string;
}

/** 校验 dev server 地址：只允许本机 http(s)、端口 >= 1024。 */
export function parseLocalTarget(raw: unknown): Target {
  let s = String(raw ?? "").trim();
  if (!s) throw new PreviewTargetError("缺少 dev server 地址");
  if (!s.includes("://")) s = "http://" + s;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new PreviewTargetError("dev server 地址不合法");
  }
  if (u.protocol === "file:") {
    throw new PreviewTargetError(
      "url 只接受 http / https；沙箱内的本地文件请改用 path 参数（例如 path=\"index.html\"）",
    );
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new PreviewTargetError("url 只接受 http / https");
  }
  if (u.username || u.password) {
    throw new PreviewTargetError("dev server 地址不能带用户名 / 密码");
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new PreviewTargetError("只允许预览本机 dev server（localhost / 127.0.0.1 / ::1）");
  }
  const port = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
  if (!Number.isFinite(port)) throw new PreviewTargetError("端口不合法");
  if (port < 1024) {
    throw new PreviewTargetError(`拒绝 1024 以下的端口（当前 ${port}）`);
  }
  const [prefix, openPath] = splitTargetPath(u.pathname);
  const hostUrl = host.includes(":") ? `[${host}]` : host;
  return {
    scheme: u.protocol === "https:" ? "https" : "http",
    host, port, prefix, openPath,
    origin: `${u.protocol}//${hostUrl}:${port}`,
  };
}

function probeTcp(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("timeout"));
    }, 1000);
    sock.once("connect", () => {
      clearTimeout(timer);
      sock.destroy();
      resolve();
    });
    sock.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function rewriteLocation(value: string, targetOrigin: string, proxyBase: string): string {
  const v = String(value ?? "");
  if (v.startsWith(targetOrigin)) return proxyBase + v.slice(targetOrigin.length);
  if (v.startsWith("/") && !v.startsWith("//")) return proxyBase + v;
  return v;
}

const HOP_HEADERS = new Set([
  "host", "connection", "proxy-connection", "keep-alive",
  "transfer-encoding", "upgrade", "accept-encoding", "content-length",
]);

interface ProxyResult {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: Buffer;
}

function proxyRequest(
  t: Target,
  method: string,
  path: string,
  reqHeaders: Headers,
  body: Buffer | null,
): Promise<ProxyResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of reqHeaders.entries()) {
      const lk = k.toLowerCase();
      if (HOP_HEADERS.has(lk)) continue;
      if (lk === "origin") headers[k] = t.origin;
      else headers[k] = v;
    }
    const hostUrl = t.host.includes(":") ? `[${t.host}]` : t.host;
    headers["Host"] = `${hostUrl}:${t.port}`;
    headers["Accept-Encoding"] = "identity";
    if (body) headers["Content-Length"] = String(body.length);
    const mod = t.scheme === "https" ? https : http;
    const opts: http.RequestOptions = {
      hostname: t.host, port: t.port, path: t.prefix + path, method,
      headers, timeout: 30_000,
    };
    if (t.scheme === "https") (opts as https.RequestOptions).rejectUnauthorized = false;
    const req = mod.request(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const rows: Array<[string, string]> = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          rows.push([res.rawHeaders[i], res.rawHeaders[i + 1]]);
        }
        resolve({
          status: res.statusCode ?? 502,
          statusText: res.statusMessage ?? "",
          headers: rows,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error("upstream timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

interface WsData {
  path: string;
  upstream: WebSocket | null;
  queue: Array<string | Uint8Array>;
  closed: boolean;
}

function startDev(sid: string, raw: unknown): string {
  const t = parseLocalTarget(raw);
  const token = randomBytes(9).toString("base64url");
  const st = stateOf(sid);

  // 复用：同一 target、服务还活着时只更新打开路径
  if (st.mode === "dev" && st.devTarget === t.origin && st.server) {
    st.devPrefix = t.prefix;
    st.devOpen = t.openPath;
    return `http://127.0.0.1:${st.server.port}/${st.devToken}${quotePath(t.openPath)}`;
  }
  if (st.server) {
    try {
      st.server.stop(true);
    } catch {
      /* ignore */
    }
    st.server = null;
  }

  const server = Bun.serve<WsData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const prefix = `/${token}`;
      let path = url.pathname;
      if (path === prefix) path = "/";
      else if (path.startsWith(prefix + "/")) path = path.slice(prefix.length);
      else return new Response("Forbidden", { status: 403 });
      if (path === BRIDGE_PATH) return bridgeResponse({ Connection: "close" });
      if ((req.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
        const ok = srv.upgrade(req, {
          data: { path: path + url.search, upstream: null, queue: [], closed: false },
        });
        return ok ? undefined : new Response("Bad Request", { status: 400 });
      }
      let body: Buffer | null = null;
      if (req.method !== "GET" && req.method !== "HEAD") {
        body = Buffer.from(await req.arrayBuffer());
      }
      let res: ProxyResult;
      try {
        res = await proxyRequest(t, req.method, path + url.search, req.headers, body);
      } catch (e) {
        return new Response(`dev server 连接失败：${(e as Error).message}`, { status: 502 });
      }
      const get = (name: string): string => {
        const hit = res.headers.find(([k]) => k.toLowerCase() === name);
        return hit ? hit[1] : "";
      };
      const ctype = get("content-type");
      const enc = get("content-encoding");
      const inject = ctype.toLowerCase().includes("text/html")
        && (!enc || enc.toLowerCase() === "identity");
      let data = res.body;
      const proxyBase = `http://127.0.0.1:${srv.port}/${token}`;
      if (inject) {
        data = injectHtml(data, bridgeTag(token));
        let text = data.toString("utf8");
        text = text.split(t.origin).join(proxyBase);
        const tWs = t.origin.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
        const pWs = proxyBase.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
        text = text.split(tWs).join(pWs);
        data = Buffer.from(text, "utf8");
      }
      const skip = new Set([
        "connection", "keep-alive", "proxy-connection", "transfer-encoding",
        "content-length", "upgrade", "x-frame-options",
      ]);
      const outHeaders = new Headers();
      for (const [k, v] of res.headers) {
        const lk = k.toLowerCase();
        if (skip.has(lk)) continue;
        if (lk === "content-encoding" && inject) continue;
        if (lk === "location") {
          outHeaders.set(k, rewriteLocation(v, t.origin, proxyBase));
          continue;
        }
        outHeaders.append(k, v);
      }
      outHeaders.set("Content-Length", String(data.length));
      outHeaders.set("Cache-Control", "no-store");
      outHeaders.set("Connection", "close");
      return new Response(req.method === "HEAD" ? null : data, {
        status: res.status,
        statusText: res.statusText || undefined,
        headers: outHeaders,
      });
    },
    websocket: {
      open(ws: ServerWebSocket<WsData>) {
        const d = ws.data;
        const upUrl = t.origin.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://")
          + t.prefix + d.path;
        let up: WebSocket;
        try {
          up = new WebSocket(upUrl);
        } catch {
          ws.close();
          return;
        }
        d.upstream = up;
        up.onopen = () => {
          for (const item of d.queue) {
            try {
              up.send(item);
            } catch {
              /* ignore */
            }
          }
          d.queue = [];
        };
        up.onmessage = (ev) => {
          if (d.closed) return;
          try {
            ws.send(ev.data as string | Uint8Array);
          } catch {
            /* ignore */
          }
        };
        up.onclose = () => ws.close();
        up.onerror = () => ws.close();
      },
      message(ws: ServerWebSocket<WsData>, msg) {
        const d = ws.data;
        if (d.upstream && d.upstream.readyState === WebSocket.OPEN) {
          try {
            d.upstream.send(msg as string | Uint8Array);
          } catch {
            /* ignore */
          }
        } else {
          d.queue.push(msg as string | Uint8Array);
        }
      },
      close(ws: ServerWebSocket<WsData>) {
        ws.data.closed = true;
        try {
          ws.data.upstream?.close();
        } catch {
          /* ignore */
        }
      },
    },
  });
  st.server = server as unknown as ReturnType<typeof Bun.serve>;
  st.mode = "dev";
  st.root = "";
  st.devTarget = t.origin;
  st.devToken = token;
  st.devPrefix = t.prefix;
  st.devOpen = t.openPath;
  return `http://127.0.0.1:${server.port}/${token}${quotePath(t.openPath)}`;
}

/** 启动（或复用）静态预览，返回 base URL。sid 为空时用公共槽位。 */
export function startPreview(rootIn: unknown, sidIn: unknown = ""): string {
  const sid = String(sidIn ?? "");
  const root = realPath(cleanSandbox(rootIn));
  const st = stateOf(sid);
  if (st.mode === "static" && st.server && st.root === root) {
    return `http://127.0.0.1:${st.server.port}/`;
  }
  return startStatic(sid, root);
}

/** 启动（或复用）dev 代理；地址不可达时抛 Error（调用方转 500）。 */
export async function startDevPreview(raw: unknown, sidIn: unknown = ""): Promise<string> {
  const t = parseLocalTarget(raw);
  try {
    await probeTcp(t.host, t.port);
  } catch (e) {
    throw new Error(`dev server 未运行或不可达（${t.host}:${t.port}）：${(e as Error).message}`);
  }
  return startDev(String(sidIn ?? ""), raw);
}

export function stopPreview(sidIn: unknown = ""): void {
  const sid = String(sidIn ?? "");
  const st = STATES.get(sid);
  if (st) {
    resetState(st);
    STATES.delete(sid);
    return;
  }
  // 兼容旧调用：没给会话时清理所有预览
  for (const item of STATES.values()) resetState(item);
  STATES.clear();
}

/** 把前端给的预览路径收敛成沙箱内相对路径；越界 / 敏感文件 / 不存在都抛 SandboxError。 */
export function previewRel(sandbox: unknown, relIn: unknown): string {
  const rel = String(relIn ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  const abs = resolvePath(sandbox, rel, true, true);
  if (isSecretPath(abs)) throw new SandboxError("这是密钥 / 凭据类文件，预览不提供访问");
  if (!existsSync(abs)) throw new SandboxError(`找不到文件：${rel}`);
  const out = relPath(sandbox, abs);
  return out === "." ? "" : out;
}
