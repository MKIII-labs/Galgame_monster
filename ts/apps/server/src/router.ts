/**
 * 路由注册表：对齐 app/registry.py（POST 默认；同一 method+path 重复注册直接报错）。
 */
import type { Ctx } from "./http.ts";
import { jsonResponse } from "./http.ts";

export type Handler = (h: Ctx) => Response | Promise<Response>;

const ROUTES = new Map<string, Handler>();

export function route(
  path: string,
  methods: string[] = ["POST"],
): (fn: Handler) => Handler {
  if (!path.startsWith("/api/")) throw new Error(`只允许注册 /api/ 下的路径：${path}`);
  return (fn: Handler): Handler => {
    for (const m of methods) {
      const key = `${m.toUpperCase()} ${path}`;
      if (ROUTES.has(key)) throw new Error(`路由重复注册：${key}`);
      ROUTES.set(key, fn);
    }
    return fn;
  };
}

export function get(method: string, path: string): Handler | undefined {
  return ROUTES.get(`${String(method ?? "").toUpperCase()} ${path}`);
}

export function snapshot(): Map<string, Handler> {
  return new Map(ROUTES);
}

export function notFound(h: Ctx): Response {
  return jsonResponse({ error: "not found" }, 404, h.req);
}
