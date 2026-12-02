/**
 * 应用窗口标题栏配色 API（对齐 app/httpd.py 的 /api/window/theme）。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { applyWindowTheme } from "../domain/winframe.ts";

route("/api/window/theme")(async (h) => {
  const body = await h.body();
  const dark = String(body["theme"] ?? "") === "dark";
  const bg = String(body["bg"] ?? "").trim();
  return jsonResponse({ ok: applyWindowTheme(dark, bg) }, 200, h.req);
});
