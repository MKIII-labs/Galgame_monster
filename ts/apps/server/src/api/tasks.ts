/**
 * 提醒任务 API（对齐 app/api/tasks.py）：列出 / 新增 / 删除 / 启停。
 * 写操作统一委托到 domain/agendaWrite.ts，与统一议程入口共用同一套业务规则。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import * as notify from "../domain/notify.ts";
import { listTasks } from "../domain/scheduler.ts";
import {
  createAgendaItem, deleteAgendaItem, toggleAgendaItem,
} from "../domain/agendaWrite.ts";

route("/api/tasks")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "list").trim();

  if (op === "list") {
    return jsonResponse({
      ok: true, tasks: listTasks(), system_notify: notify.available(),
    }, 200, h.req);
  }

  if (op === "add") {
    const kind = String(body["kind"] ?? "reminder").trim();
    if (kind !== "reminder") {
      return jsonResponse({ ok: false, error: "未知任务类型" }, 400, h.req);
    }
    try {
      const out = createAgendaItem({ ...body, type: "reminder", mirror: false });
      return jsonResponse({ ok: true, task: out["task"] }, 200, h.req);
    } catch (e) {
      return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
    }
  }

  // 设置页「添加提醒」：注册 Windows 计划任务，同时并入工作台日程。
  if (op === "add_reminder") {
    try {
      const out = createAgendaItem({ ...body, type: "reminder" });
      const task = (out["task"] ?? {}) as Record<string, unknown>;
      return jsonResponse({
        ok: true, task_id: task["id"], event: out["event"],
      }, 200, h.req);
    } catch (e) {
      return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
    }
  }

  if (op === "delete") {
    const tid = String(body["id"] ?? "").trim();
    if (!tid) return jsonResponse({ ok: false }, 200, h.req);
    try {
      const out = deleteAgendaItem({ ...body, type: "reminder", scheduler_only: true });
      return jsonResponse({ ok: Boolean(out["removed"]) }, 200, h.req);
    } catch (e) {
      return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
    }
  }

  if (op === "toggle") {
    const tid = String(body["id"] ?? "").trim();
    if (!tid) return jsonResponse({ ok: false, task: null }, 200, h.req);
    try {
      const out = toggleAgendaItem({ ...body, type: "reminder", scheduler_only: true });
      const task = out ? (out["task"] ?? null) : null;
      return jsonResponse({ ok: Boolean(out), task }, 200, h.req);
    } catch (e) {
      return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
    }
  }

  return jsonResponse({ ok: false, error: "未知操作" }, 400, h.req);
});
