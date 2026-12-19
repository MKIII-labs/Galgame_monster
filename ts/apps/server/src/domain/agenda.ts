/**
 * 统一议程只读视图（P3-1 第一阶段）：
 * 把三套数据源合并成同一份按时间排序的议程，供后续工作台/CLI/Agent 复用：
 * - calendar.listEvents：普通日程、重复日程展开，以及已镜像成日程的任务截止 / 旧提醒；
 * - scheduler.listTasks：尚未镜像的独立提醒（data/tasks.json）；
 * - taskEngine.listTasks：有截止时间但截止日程缺失的未完成任务（兜底，去重后合并）。
 *
 * 本模块只读，不写任何存储，也不改变原有 /api/calendar、/api/work、/api/tasks 行为。
 */
import { dayStart, listEvents, parseTime } from "./calendar.ts";
import { listTasks as listReminders } from "./scheduler.ts";
import { listTasks as listWorkTasks } from "./taskEngine.ts";

type Dict = Record<string, unknown>;

const OPEN_TASK_STATES = new Set(["pending", "running", "paused", "failed"]);
const MAX_RANGE_DAYS = 370;

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function reminderActive(task: Dict): boolean {
  return Boolean(task["enabled"]) && !task["paused"];
}

/** 生成 [start, end) 区间的统一议程；时间非法或超过最长跨度时抛错。 */
export function buildAgenda(
  startIn: unknown,
  endIn: unknown,
  opts: { include_events?: boolean } = {},
): Dict {
  const now = Date.now() / 1000;
  let start = parseTime(startIn);
  let end = parseTime(endIn);
  if (start === null) start = dayStart(now);
  if (end === null) end = start + 7 * 86400;
  if (end <= start) throw new Error("结束时间必须晚于开始时间");
  if (end - start > MAX_RANGE_DAYS * 86400) {
    throw new Error(`时间范围过大（最多 ${MAX_RANGE_DAYS} 天）`);
  }

  const items: Dict[] = [];
  const eventTaskIds = new Set<string>();
  const eventReminderIds = new Set<string>();
  const rawEvents = listEvents(start, end);

  for (const ev of rawEvents) {
    const source = str(ev["source"] || "calendar");
    const sourceId = str(ev["source_id"]);
    if (source === "task" && sourceId) eventTaskIds.add(sourceId);
    if (source === "legacy_reminder" && sourceId) eventReminderIds.add(sourceId);
    const at = num(ev["occurrence_at"], num(ev["start_at"]));
    const eventEnd = num(ev["occurrence_end"], num(ev["end_at"], at));
    items.push({
      type: source === "task" ? "task_due"
        : (source === "legacy_reminder" ? "reminder" : "event"),
      id: str(ev["id"]),
      occurrence_at: at,
      occurrence_end: eventEnd,
      title: str(ev["title"]),
      notes: str(ev["notes"]),
      location: str(ev["location"]),
      all_day: Boolean(ev["all_day"]),
      rrule: str(ev["rrule"]),
      remind_before: num(ev["remind_before"]),
      source,
      source_id: sourceId,
      session_id: str(ev["session_id"]),
      status: str(ev["status"] || "active"),
      readonly: false,
    });
  }

  // 独立提醒：已镜像成 legacy_reminder 日程的跳过，避免同一提醒出现两次
  for (const r of listReminders()) {
    if (!reminderActive(r)) continue;
    const rid = str(r["id"]);
    if (!rid || eventReminderIds.has(rid)) continue;
    const at = num(r["at"]);
    if (at < start || at >= end) continue;
    const text = str(r["text"]);
    items.push({
      type: "reminder",
      id: rid,
      occurrence_at: at,
      occurrence_end: at + 60,
      title: str(r["title"]) || ("提醒：" + text.slice(0, 24)),
      notes: text,
      location: "",
      all_day: false,
      rrule: str(r["repeat"]),
      source: "reminder",
      source_id: rid,
      session_id: str(r["session_id"]),
      status: "active",
      readonly: true,
    });
  }

  // 任务截止兜底：正常已由 bindTaskEvent 镜像成 source=task 的日程，缺失时补进来
  for (const task of listWorkTasks({ limit: 500 })) {
    const status = str(task["status"] || "pending");
    if (!OPEN_TASK_STATES.has(status)) continue;
    const tid = str(task["id"]);
    if (!tid || eventTaskIds.has(tid)) continue;
    const at = num(task["due_at"]);
    if (at <= 0 || at < start || at >= end) continue;
    items.push({
      type: "task_due",
      id: "task:" + tid,
      occurrence_at: at,
      occurrence_end: at + 60,
      title: "任务截止：" + str(task["title"]),
      notes: str(task["intent"]),
      location: "",
      all_day: false,
      rrule: str(task["repeat_rule"]),
      source: "task",
      source_id: tid,
      session_id: str(task["session_id"]),
      status,
      priority: num(task["priority"]),
      readonly: true,
    });
  }

  items.sort((a, b) => {
    const d = num(a["occurrence_at"]) - num(b["occurrence_at"]);
    if (d) return d;
    return (str(a["type"]) + str(a["id"])).localeCompare(str(b["type"]) + str(b["id"]));
  });

  const counts = { event: 0, reminder: 0, task_due: 0 };
  for (const it of items) {
    const t = str(it["type"]);
    if (t === "event" || t === "reminder" || t === "task_due") counts[t] += 1;
  }
  const out: Dict = {
    range: { start_at: start, end_at: end },
    generated_at: now,
    counts,
    total: items.length,
    items,
  };
  // 工作台等调用方一次拿走原始日历事件，避免同范围再请求一次 /api/calendar/events
  if (opts.include_events) out["events"] = rawEvents;
  return out;
}
