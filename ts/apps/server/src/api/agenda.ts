/**
 * 统一议程 API：
 * - 读：合并日历事件 / 任务截止 / 独立提醒（见 domain/agenda.ts）；
 * - 写：按 type 创建 / 更新 / 删除 / 完成 / 启停（见 domain/agendaWrite.ts），
 *   与旧接口共用同一套镜像与级联规则。
 */
import { jsonResponse, bad } from "../http.ts";
import { route } from "../router.ts";
import { buildAgenda } from "../domain/agenda.ts";
import {
  completeAgendaItem, createAgendaItem, deleteAgendaItem, toggleAgendaItem, updateAgendaItem,
} from "../domain/agendaWrite.ts";

route("/api/agenda")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "").trim();
  if (op && !["range", "list", "read"].includes(op)) {
    try {
      if (op === "create") {
        return jsonResponse({ ok: true, ...createAgendaItem(body) }, 200, h.req);
      }
      if (op === "update") {
        const out = updateAgendaItem(body);
        if (!out) return bad(h, "找不到议程项", 404);
        return jsonResponse({ ok: true, ...out }, 200, h.req);
      }
      if (op === "delete") {
        return jsonResponse({ ok: true, ...deleteAgendaItem(body) }, 200, h.req);
      }
      if (op === "complete") {
        const out = completeAgendaItem(body);
        if (!out) return bad(h, "找不到任务", 404);
        return jsonResponse({ ok: true, ...out }, 200, h.req);
      }
      if (op === "toggle") {
        const out = toggleAgendaItem(body);
        return jsonResponse(out
          ? { ok: true, ...out }
          : { ok: false, error: "找不到提醒" }, 200, h.req);
      }
      return bad(h, `未知操作：${op}`);
    } catch (e) {
      return bad(h, (e as Error).message);
    }
  }
  try {
    const out = buildAgenda(body["start_at"], body["end_at"], {
      include_events: Boolean(body["include_events"]),
    });
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return bad(h, (e as Error).message);
  }
});
