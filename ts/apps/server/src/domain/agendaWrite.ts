/**
 * 统一议程写入口（P3-1）：
 * 把「日历事件 / 任务 / 提醒」三类写操作收口到一个领域层，内部按类型分派到
 * calendar / taskEngine / scheduler，并保留各自的镜像与级联语义：
 * - 任务截止日程由 taskEngine 维护（创建/改期/完成/删除时同步）；
 * - 旧提醒镜像事件由 scheduler.addLegacyReminder 创建，日历修改/删除时同步系统通知。
 *
 * 原有 /api/calendar/events、/api/tasks、/api/work/tasks 作为兼容入口继续保留，
 * 核心写路径全部委托到这里。
 */
import {
  createEvent, deleteEvent, deleteOccurrence, getEvent, updateEvent,
} from "./calendar.ts";
import {
  addLegacyReminder, addTask, findTask, parseAt, removeTask, setEnabled,
} from "./scheduler.ts";
import {
  completeTask, createTask, deleteTask, startTask, updateTask,
} from "./taskEngine.ts";
import { getTemplate } from "./workExtras.ts";

type Dict = Record<string, unknown>;
export type AgendaKind = "event" | "task" | "reminder";

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

/** 从显式 type/kind/source 或 id 前缀判断议程类型。 */
export function agendaKindOf(body: Dict): AgendaKind {
  const raw = str(body["type"] ?? body["kind"] ?? body["source"]).trim().toLowerCase();
  if (["task", "task_due", "work_task"].includes(raw)) return "task";
  if (["reminder", "legacy_reminder", "remind"].includes(raw)) return "reminder";
  if (["event", "calendar"].includes(raw)) return "event";
  const id = str(body["id"]).trim();
  if (id.startsWith("k_")) return "task";
  if (id.startsWith("t_")) return "reminder";
  if (id.startsWith("e_")) return "event";
  if (raw) throw new Error(`未知议程类型：${raw}`);
  return "event";
}

function createEventItem(body: Dict): Dict {
  const ev = createEvent({
    title: body["title"],
    start_at: body["start_at"],
    end_at: body["end_at"],
    all_day: Boolean(body["all_day"]),
    location: body["location"] ?? "",
    notes: body["notes"] ?? "",
    rrule: body["rrule"] ?? "",
    remind_before: body["remind_before"] ?? 0,
    session_id: body["session_id"] ?? "",
  });
  return { kind: "event", item: ev, event: ev };
}

function createTaskItem(body: Dict): Dict {
  const payload: Dict = { ...body };
  const tplId = str(payload["template_id"]).trim();
  if (tplId) {
    const tpl = getTemplate(tplId);
    if (!tpl) throw new Error("模板不存在");
    if (payload["title"] === undefined) payload["title"] = tpl["title"];
    if (payload["steps"] === undefined) payload["steps"] = tpl["steps"];
    if (payload["tags"] === undefined) payload["tags"] = tpl["tags"];
    if (payload["priority"] === undefined) payload["priority"] = tpl["priority"];
    if (payload["estimate_min"] === undefined) payload["estimate_min"] = tpl["estimate_min"];
  }
  let task = createTask(payload["title"], payload["steps"] ?? [], {
    session_id: payload["session_id"] ?? "",
    scene: payload["scene"] ?? "general",
    intent: payload["intent"] ?? "",
    due_at: payload["due_at"],
    remind_before: payload["remind_before"],
    priority: payload["priority"] ?? 0,
    tags: payload["tags"] ?? "",
    parent_id: payload["parent_id"] ?? "",
    depends_on: payload["depends_on"] ?? "",
    repeat_rule: payload["repeat_rule"] ?? "",
    estimate_min: payload["estimate_min"] ?? 0,
  });
  if (body["auto_start"]) task = startTask(task["id"]) as Dict;
  return { kind: "task", item: task, task };
}

function createReminderItem(body: Dict): Dict {
  const sid = str(body["session_id"]).trim();
  if (!sid) throw new Error("缺少 session_id");
  const at = parseAt(body["at"] ?? body["start_at"]);
  if (at === null) throw new Error("时间格式无法识别");
  if (at <= Date.now() / 1000) throw new Error("时间已过去");
  const rawText = str(body["text"] ?? body["notes"]);
  const title = str(body["title"]);
  // mirror=false：只进 tasks.json 的应用内提醒；默认走工作台镜像事件（注册系统通知）
  const mirror = body["mirror"] !== false;
  if (!mirror) {
    const task = addTask(sid, at, rawText, "reminder", str(body["repeat"]), title);
    return { kind: "reminder", item: task, task };
  }
  const text = rawText.trim();
  if (!text) throw new Error("缺少提醒内容");
  let repeat = str(body["repeat"]).trim();
  if (!["", "daily", "weekly"].includes(repeat)) repeat = "";
  const { task, event } = addLegacyReminder(sid, at, text, repeat, title);
  return { kind: "reminder", item: event ?? task, event, task, task_id: task["id"] };
}

/** 统一创建：按 type 创建日历事件 / 任务 / 提醒。 */
export function createAgendaItem(body: Dict): Dict {
  const kind = agendaKindOf(body);
  if (kind === "task") return createTaskItem(body);
  if (kind === "reminder") return createReminderItem(body);
  return createEventItem(body);
}

const TASK_UPDATE_FIELDS = [
  "title", "priority", "tags", "due_at", "remind_before",
  "parent_id", "depends_on", "repeat_rule", "estimate_min", "sort_order",
];

function updateEventItem(id: string, body: Dict, kind: AgendaKind): Dict | null {
  const ev = updateEvent(id, body);
  if (!ev) return null;
  return { kind, item: ev, event: ev };
}

/** 统一更新：事件 / 旧提醒镜像走日历更新，任务走 taskEngine 更新。 */
export function updateAgendaItem(body: Dict): Dict | null {
  const kind = agendaKindOf(body);
  const id = str(body["id"]).trim();
  if (!id) throw new Error("缺少 id");
  if (kind === "task") {
    const fields: Dict = {};
    for (const k of TASK_UPDATE_FIELDS) {
      if (k in body) fields[k] = body[k];
    }
    const task = updateTask(id, fields);
    if (!task) return null;
    return { kind: "task", item: task, task };
  }
  if (kind === "reminder") {
    if (findTask(id)) throw new Error("独立提醒暂不支持修改，请删除后重建");
    if (!getEvent(id)) return null;
    return updateEventItem(id, body, "reminder");
  }
  return updateEventItem(id, body, "event");
}

/** 统一删除：事件支持删除单次 occurrence，任务级联删除截止日程，提醒注销系统任务。 */
export function deleteAgendaItem(body: Dict): Dict {
  const id = str(body["id"]).trim();
  if (!id) throw new Error("缺少 id");
  const kind = agendaKindOf(body);
  if (kind === "task") {
    return { kind, id, removed: deleteTask(id) };
  }
  if (kind === "reminder" && (body["scheduler_only"] || !getEvent(id))) {
    return { kind, id, removed: removeTask(id) };
  }
  const occ = body["occurrence_at"];
  const removed = body["scope"] === "one" && occ
    ? deleteOccurrence(id, occ)
    : deleteEvent(id);
  return { kind, id, removed };
}

/** 统一完成：目前只有任务有完成态（重复任务会返回下一轮 next）。 */
export function completeAgendaItem(body: Dict): Dict | null {
  const kind = agendaKindOf(body);
  if (kind !== "task") throw new Error("只有任务支持完成");
  const id = str(body["id"]).trim();
  if (!id) return null;
  const res = completeTask(id);
  if (!res) return null;
  return { kind: "task", item: res.task, task: res.task, next: res.next };
}

/** 统一启停：独立提醒走 scheduler，旧提醒镜像事件修改 status 并同步系统通知。 */
export function toggleAgendaItem(body: Dict): Dict | null {
  const kind = agendaKindOf(body);
  if (kind === "task") throw new Error("任务不支持启停，请使用开始 / 暂停 / 完成");
  const id = str(body["id"]).trim();
  if (!id) return null;
  const enabled = Boolean(body["enabled"]);
  const task = findTask(id);
  if (task) {
    const hit = setEnabled(id, enabled);
    return hit ? { kind: "reminder", item: hit, task: hit } : null;
  }
  if (body["scheduler_only"]) return null;
  const ev = getEvent(id);
  if (ev && ev["source"] === "legacy_reminder") {
    const updated = updateEvent(id, { status: enabled ? "active" : "done" });
    return updated ? { kind: "reminder", item: updated, event: updated } : null;
  }
  return null;
}
