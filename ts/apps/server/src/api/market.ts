/** 插件市场接口：对齐 app/api/market.py（dsh / official）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { dshPage, pluginIndex } from "../domain/market.ts";

route("/api/market")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "dsh").trim();
  if (op === "official") {
    try {
      const out = await pluginIndex(Boolean(body["refresh"]));
      return jsonResponse({ ok: true, ...out }, 200, h.req);
    } catch (err) {
      return jsonResponse({ ok: false, error: (err as Error).message }, 502, h.req);
    }
  }
  if (op !== "dsh") {
    return jsonResponse({ ok: false, error: `未知操作：${op}` }, 400, h.req);
  }
  try {
    const out = await dshPage({
      q: body["q"] ?? "",
      category: body["category"] ?? "",
      page: body["page"] ?? 1,
      size: body["size"] ?? 24,
      force: Boolean(body["refresh"]),
    });
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (err) {
    return jsonResponse({ ok: false, error: (err as Error).message }, 502, h.req);
  }
});
