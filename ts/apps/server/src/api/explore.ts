/**
 * 后台探索批次 API：status / result / cancel。
 * 对齐 app/api/explore.py：ok=false 时 HTTP 400。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { cancel, result, status } from "../domain/explore.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

async function batchOf(h: { body(): Promise<Dict> }): Promise<string> {
  const body = await h.body();
  return str(body["batch"]).trim();
}

route("/api/explore/status")(async (h) => {
  const r = status(await batchOf(h));
  return jsonResponse(r, r["ok"] ? 200 : 400, h.req);
});

route("/api/explore/result")(async (h) => {
  const r = result(await batchOf(h));
  return jsonResponse(r, r["ok"] ? 200 : 400, h.req);
});

route("/api/explore/cancel")(async (h) => {
  const r = cancel(await batchOf(h));
  return jsonResponse(r, r["ok"] ? 200 : 400, h.req);
});
