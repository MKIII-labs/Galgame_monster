/**
 * 提醒任务 API（对齐 app/api/tasks.py）：列出 / 新增 / 删除 / 启停。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import * as notify from "../domain/notify.ts";
import {
  addLegacyReminder, addTask, listTasks, parseAt, removeTask, setEnabled,
} from "../domain/scheduler.ts";

route("/api/tasks")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "list").trim();

  if (op === "list") {
    return jsonResponse({
      ok: true, tasks: listTasks(), system_notify: notify.available(),
    }, 200, h.req);
  }

  if (op === "add") {
    const sid = String(body["session_id"] ?? "").trim();
    if (!sid) return jsonResponse({ ok: false, error: "缺少 session_id" }, 400, h.req);
    const kind = String(body["kind"] ?? "reminder").trim();
    if (kind !== "reminder") {
      return jsonResponse({ ok: false, error: "未知任务类型" }, 400, h.req);
    }
    const at = parseAt(body["at"]);
    if (at === null) {
      return jsonResponse({ ok: false, error: "时间格式无法识别" }, 400, h.req);
    }
    if (at <= Date.now() / 1000) {
      return jsonResponse({ ok: false, error: "时间已过去" }, 400, h.req);
    }
    const task = addTask(
      sid, at, String(body["text"] ?? ""), "reminder",
      String(body["repeat"] ?? ""), String(body["title"] ?? ""),
    );
    return jsonResponse({ ok: true, task }, 200, h.req);
  }

  // 设置页「添加提醒」：注册 Windows 计划任务，同时并入工作台日程。
  if (op === "add_reminder") {
    const sid = String(body["session_id"] ?? "").trim();
    if (!sid) return jsonResponse({ ok: false, error: "缺少 session_id" }, 400, h.req);
    const at = parseAt(body["at"]);
    if (at === null) {
      return jsonResponse({ ok: false, error: "时间格式无法识别" }, 400, h.req);
    }
    if (at <= Date.now() / 1000) {
      return jsonResponse({ ok: false, error: "时间已过去" }, 400, h.req);
    }
    const text = String(body["text"] ?? "").trim();
    if (!text) return jsonResponse({ ok: false, error: "缺少提醒内容" }, 400, h.req);
    let repeat = String(body["repeat"] ?? "").trim();
    if (!["", "daily", "weekly"].includes(repeat)) repeat = "";
    const { task, event } = addLegacyReminder(
      sid, at, text, repeat, String(body["title"] ?? ""),
    );
    return jsonResponse({ ok: true, task_id: task["id"], event }, 200, h.req);
  }

  if (op === "delete") {
    const tid = String(body["id"] ?? "").trim();
    return jsonResponse({ ok: removeTask(tid) }, 200, h.req);
  }

  if (op === "toggle") {
    const tid = String(body["id"] ?? "").trim();
    const hit = setEnabled(tid, Boolean(body["enabled"]));
    return jsonResponse({ ok: Boolean(hit), task: hit }, 200, h.req);
  }

  return jsonResponse({ ok: false, error: "未知操作" }, 400, h.req);
});
