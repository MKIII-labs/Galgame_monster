/** 统一知识资产检索 API（只读）：POST /api/knowledge/search。 */
import { jsonResponse, bad } from "../http.ts";
import { route } from "../router.ts";
import { searchKnowledge } from "../domain/knowledgeSearch.ts";

route("/api/knowledge/search")(async (h) => {
  const body = await h.body();
  try {
    const out = searchKnowledge(body["q"] ?? body["query"] ?? "", {
      types: body["types"],
      sources: body["sources"],
      scope: body["scope"],
      session_id: body["session_id"],
      kb_ids: body["kb_ids"],
      limit: body["limit"],
      list: Boolean(body["list"]),
    });
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return bad(h, (e as Error).message);
  }
});
