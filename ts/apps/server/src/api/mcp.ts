/**
 * MCP 设置页：「测试连接」临时起一个连接，拉一次工具清单。
 * 对齐 app/api/misc.py 的 _api_mcp_test。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { testServer } from "../domain/mcpTest.ts";

type Dict = Record<string, unknown>;

route("/api/mcp/test")(async (h) => {
  const body = await h.body();
  const raw = body["server"];
  const sp: Dict = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Dict : body;
  const [ok, text] = await testServer(sp);
  return jsonResponse({ ok, text }, 200, h.req);
});
