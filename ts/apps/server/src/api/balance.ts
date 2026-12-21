/**
 * 账户余额查询 API。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { queryBalance } from "../domain/balance.ts";
route("/api/balance")(async (h) => {
  const body = await h.body();
  return jsonResponse(await queryBalance(body["provider"] ?? "chat"), 200, h.req);
});
