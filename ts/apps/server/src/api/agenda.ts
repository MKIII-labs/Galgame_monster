/**
 * 统一议程只读 API（P3-1 第一阶段）：
 * 合并日历事件 / 任务截止 / 独立提醒，返回按时间排序的统一条目。
 */
import { jsonResponse, bad } from "../http.ts";
import { route } from "../router.ts";
import { buildAgenda } from "../domain/agenda.ts";

route("/api/agenda")(async (h) => {
  const body = await h.body();
  try {
    const out = buildAgenda(body["start_at"], body["end_at"]);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return bad(h, (e as Error).message);
  }
});
