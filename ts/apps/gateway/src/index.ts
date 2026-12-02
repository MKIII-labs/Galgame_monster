/**
 * 迁移网关：所有请求（静态 / 分享 / 图卡 / API）统一转发给 TS 后端。
 *
 * Python 不再参与分派，也不做未注册路由的兜底。
 * 上游地址：GM_TS_PORT（默认 52666）/ GM_TS_TOKEN。
 */
const GATEWAY_PORT = Number.parseInt(process.env.GM_GATEWAY_PORT ?? "52700", 10);
const TS_PORT = Number.parseInt(process.env.GM_TS_PORT ?? "52666", 10);

interface Upstream {
  port: number;
  token: string;
}

const TS: Upstream = {
  port: Number.parseInt(process.env.GM_TS_PORT ?? String(TS_PORT), 10),
  token: process.env.GM_TS_TOKEN ?? "",
};

/** 逐跳头不转发；X-Auth-Token 由网关注入目标上游的 token。 */
const SKIP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "content-length",
  "expect",
  "x-auth-token",
]);

function headersFor(req: Request, target: Upstream): Headers {
  const out = new Headers();
  for (const [name, value] of req.headers) {
    if (SKIP_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    out.set(name, value);
  }
  if (target.token) out.set("X-Auth-Token", target.token);
  return out;
}

function stripHopHeaders(headers: Headers): Headers {
  const out = new Headers();
  for (const [k, v] of headers) {
    if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k)) {
      continue;
    }
    out.set(k, v);
  }
  return out;
}

async function proxy(
  req: Request, target: Upstream, body: ArrayBuffer | undefined,
): Promise<Response> {
  const url = new URL(req.url);
  const dest = `http://127.0.0.1:${target.port}${url.pathname}${url.search}`;
  const init: RequestInit = {
    method: req.method,
    headers: headersFor(req, target),
    redirect: "manual",
  };
  if (body !== undefined) init.body = body;
  const res = await fetch(dest, init);
  return new Response(res.body, {
    status: res.status, headers: stripHopHeaders(res.headers),
  });
}

/** TS 只会在「路由未注册」时返回 {error:"not found"}；业务 404 不回落。 */
const server = Bun.serve({
  port: GATEWAY_PORT,
  hostname: "127.0.0.1",
  idleTimeout: 255,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    // 扩展桥的 CORS 预检（对齐 Python do_OPTIONS）；正常 ?k= 简单请求用不到。
    if (req.method === "OPTIONS") {
      const origin = req.headers.get("Origin") ?? "";
      if (origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://")) {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, X-Bridge-Key",
            "Access-Control-Max-Age": "600",
            "Content-Length": "0",
          },
        });
      }
      return new Response("forbidden", { status: 403 });
    }
    // 网关鉴权：/api/* 只认 TS token；扩展桥用 X-Bridge-Key 由上游校验；
    // /share/、/archify/ 与静态资源把 URL 当凭证，不在这里拦。
    const bridge = path.startsWith("/api/computer/bridge/");
    if (path.startsWith("/api/") && !bridge
        && !(TS.token && req.headers.get("X-Auth-Token") === TS.token)) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 403,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const body = hasBody ? await req.arrayBuffer() : undefined;
    try {
      const t0 = performance.now();
      const res = await proxy(req, TS, body);
      if (path.startsWith("/api/")) {
        console.log(`[gw] ${req.method} ${path} -> ts ${res.status} `
          + `${Math.round(performance.now() - t0)}ms`);
      }
      return res;
    } catch (err) {
      console.log(`[gw] ${req.method} ${path} -> ts 失败：${(err as Error).message}`);
      return new Response(JSON.stringify({ error: "upstream unavailable" }), {
        status: 502,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
  },
});

console.log(
  `[gw] serving ${server.port}  ts=${TS.port}  `
  + "（Python 不参与分派）",
);
