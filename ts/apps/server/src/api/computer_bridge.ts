/**
 * Computer Use · 扩展桥 HTTP 端点（对齐 app/api/computer_bridge.py）。
 *
 * 四个只给扩展用的端点（校验 X-Bridge-Key）：
 *   GET  poll / POST result / POST hello / POST event
 * 另一个给界面用的（同样校验 key）：GET status（含连接码）。
 */
import { hostOk, jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  checkKey, heartbeat, pairingString, poll, postResult, pushEvent, status,
} from "../domain/computerBridge.ts";

type Dict = Record<string, unknown>;

function ok(h: { header(n: string): string; url: URL }): boolean {
  return hostOk(h.header("Host"))
    && checkKey({ get: (n) => h.header(n) }, h.url.searchParams.get("k") ?? "");
}

function deny(req?: Request): Response {
  return jsonResponse({ error: "unauthorized" }, 403, req);
}

route("/api/computer/bridge/poll", ["GET"])(async (h) => {
  if (!ok(h)) return deny(h.req);
  const raw = Number(h.url.searchParams.get("wait") ?? "20");
  const wait = Number.isFinite(raw) ? raw : 20;
  heartbeat();
  const cmd = await poll(Math.min(25, Math.max(0, wait)));
  return jsonResponse(cmd || { op: "" }, 200, h.req);
});

route("/api/computer/bridge/result")(async (h) => {
  if (!ok(h)) return deny(h.req);
  const body = await h.body();
  heartbeat();
  const done = postResult(body["id"], body["ok"], body["data"], String(body["error"] ?? ""));
  return jsonResponse({ ok: done }, 200, h.req);
});

route("/api/computer/bridge/hello")(async (h) => {
  if (!ok(h)) return deny(h.req);
  const body = await h.body();
  heartbeat(String(body["url"] ?? ""), String(body["title"] ?? ""), body["attached"]);
  return jsonResponse({ ok: true, server: "galgame-monster" }, 200, h.req);
});

route("/api/computer/bridge/event")(async (h) => {
  if (!ok(h)) return deny(h.req);
  const body = await h.body();
  const method = String(body["method"] ?? "");
  if (method) {
    heartbeat();
    const params = body["params"];
    pushEvent(method, params && typeof params === "object" && !Array.isArray(params)
      ? params as Dict : {});
  }
  return jsonResponse({ ok: true }, 200, h.req);
});

route("/api/computer/bridge/status", ["GET"])(async (h) => {
  if (!ok(h)) return deny(h.req);
  const st = status();
  st["pairing"] = pairingString();
  st["ok"] = true;
  return jsonResponse(st, 200, h.req);
});
