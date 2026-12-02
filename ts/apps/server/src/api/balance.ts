/**
 * 账户余额查询 API（对齐 app/httpd.py 的 /api/balance）。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { queryBalance } from "../domain/balance.ts";

route("/api/balance")(async (h) => {
  const body = await h.body();
  return jsonResponse(await queryBalance(body["provider"] ?? "chat"), 200, h.req);
});
