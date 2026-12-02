/**
 * 定时提醒调度（对齐 app/scheduler.py）：任务落在 data/tasks.json，每 15 秒扫一次。
 *
 * 分工：
 * - 系统通知由 Windows 计划任务负责（notify.ts）——程序没开也能弹；
 * - 会话消息 + 前端实时插入由这里负责（追加 messages + publish 事件）。
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR, readJson, writeJson } from "@gm/shared";
import { loadConfig } from "./config.ts";
import { publish } from "./eventsBus.ts";
import { findSession, loadSessions, saveSessions } from "./sessions.ts";
import * as notify from "./notify.ts";
import { dueReminders } from "./calendar.ts";

type Dict = Record<string, unknown>;

const DEFAULT_TASKS_FILE = join(DATA_DIR, "tasks.json");
let TASKS_FILE = DEFAULT_TASKS_FILE;
const SCAN_INTERVAL = 15;
const STALE_AFTER = 86400;

/** 仅供测试：把任务文件指向临时目录。 */
export function configureScheduler(path: string): void {
  TASKS_FILE = path;
}

let started = false;

function nowSec(): number {
  return Date.now() / 1000;
}

function newId(): string {
  return "t_" + randomBytes(5).toString("hex");
}

function parseLocal(text: string): number | null {
  const patterns = [
    /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})$/,
    /^(\d{4})-(\d{1,2})-(\d{1,2})T(\d{1,2}):(\d{1,2})$/,
    /^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{1,2})$/,
  ];
  for (const rx of patterns) {
    const m = rx.exec(text);
    if (!m) continue;
    const [y, mo, d, h, mi] = m.slice(1).map((x) => Number(x));
    const dt = new Date(y as number, (mo as number) - 1, d, h, mi, 0, 0);
    if (dt.getFullYear() !== y || dt.getMonth() !== (mo as number) - 1
      || dt.getDate() !== d || dt.getHours() !== h || dt.getMinutes() !== mi) {
      return null;
    }
    return dt.getTime() / 1000;
  }
  return null;
}

/** 把时间解析成 epoch 秒：epoch 数字或几种常见字符串；失败返回 null。 */
export function parseAt(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  const s = String(v ?? "").trim();
  if (!s) return null;
  return parseLocal(s);
}

/** 提醒开关：缺失 / true 都算开。 */
export function switchOn(key: string, def = true, cfg: Dict = loadConfig()): boolean {
  try {
    const v = cfg[key] === undefined ? def : cfg[key];
    if (typeof v === "string") {
      return !["false", "0", "no", "off"].includes(v.trim().toLowerCase());
    }
    return Boolean(v);
  } catch {
    return def;
  }
}

function loadTasks(): { items: Dict[] } {
  const data = readJson<unknown>(TASKS_FILE, null);
  if (!data || typeof data !== "object" || Array.isArray(data)) return { items: [] };
  const items = (data as Dict)["items"];
  return { items: Array.isArray(items) ? items as Dict[] : [] };
}

function saveTasks(data: { items: Dict[] }): void {
  writeJson(TASKS_FILE, data, null, false);
}

export function listTasks(): Dict[] {
  return [...loadTasks().items];
}

export function findTask(taskId: unknown): Dict | null {
  return listTasks().find((t) => t["id"] === taskId) ?? null;
}

function update(taskId: unknown, fields: Dict): Dict | null {
  const data = loadTasks();
  const hit = data.items.find((t) => t["id"] === taskId);
  if (!hit) return null;
  Object.assign(hit, fields);
  saveTasks(data);
  return hit;
}

function defaultTitle(text: string): string {
  const t = (text || "").trim();
  return t ? "提醒：" + t.slice(0, 24) : "提醒";
}

/** 新增提醒；reminder 会同时注册 Windows 计划任务（系统通知的唯一来源）。 */
export function addTask(
  sessionId: string, at: number, text = "", kind = "reminder",
  repeat = "", title = "",
): Dict {
  const task: Dict = {
    id: newId(),
    session_id: sessionId,
    kind,
    at: Number(at),
    text: text || "",
    title: title || defaultTitle(text),
    repeat: repeat || "",
    enabled: true,
    paused: false,
    silent: 0,
    created_at: nowSec(),
    last_fired: 0.0,
    fired: 0,
  };
  const data = loadTasks();
  data.items.push(task);
  saveTasks(data);
  if (kind === "reminder") syncSystemTask(task);
  return task;
}

export function removeTask(taskId: unknown, unregister = true): boolean {
  const data = loadTasks();
  const hit = data.items.find((t) => t["id"] === taskId);
  data.items = data.items.filter((t) => t["id"] !== taskId);
  saveTasks(data);
  if (hit) {
    if (unregister && hit["kind"] === "reminder") {
      notify.unregister(taskId);
      notify.cleanupPayload(taskId);
    }
    return true;
  }
  return false;
}

export function setEnabled(taskId: unknown, on: boolean): Dict | null {
  const hit = update(taskId, { enabled: Boolean(on), paused: false });
  if (!hit) return null;
  if (hit["kind"] === "reminder") {
    if (on) syncSystemTask(hit);
    else notify.unregister(taskId);
  }
  return hit;
}

function syncSystemTask(task: Dict): boolean {
  if (task["kind"] !== "reminder" || !notify.available()) return false;
  if (!switchOn("reminders_enabled") || !switchOn("reminder_system_enabled")) return false;
  const at = new Date(Number(task["at"] ?? 0) * 1000);
  const [ok, info] = notify.register(
    task["id"], at, String(task["title"] ?? "提醒"), String(task["text"] ?? ""),
  );
  if (!ok) console.log(`[提醒] 注册系统计划任务失败：${info}`);
  return ok;
}

function appendMessage(sid: unknown, content: string, auto = true): boolean {
  const data = loadSessions();
  const s = findSession(data, sid);
  if (!s) return false;
  const msg: Dict = { role: "assistant", content };
  if (auto) msg["auto"] = true;
  const msgs = Array.isArray(s.messages) ? s.messages as Dict[] : [];
  msgs.push(msg);
  if (!Array.isArray(s.messages)) (s as Dict)["messages"] = msgs;
  s.updated_at = nowSec();
  saveSessions(data);
  return true;
}

function retire(task: Dict): void {
  notify.cleanupPayload(task["id"]);
  const data = loadTasks();
  data.items = data.items.filter((t) => t["id"] !== task["id"]);
  saveTasks(data);
}

function fireReminder(task: Dict, now: number, deliver = true): void {
  const body = String(task["text"] ?? "").trim() || "时间到了";
  if (deliver) {
    appendMessage(task["session_id"], "⏰ **提醒**：" + body);
    publish({
      type: "notify", kind: "reminder",
      session_id: task["session_id"], task_id: task["id"],
      title: task["title"] || "提醒", text: body,
    });
  }
  const repeat = String(task["repeat"] ?? "");
  if (repeat === "daily" || repeat === "weekly") {
    const step = repeat === "daily" ? 86400 : 7 * 86400;
    let nxt = Number(task["at"] ?? now);
    while (nxt <= now) nxt += step;
    const hit = update(task["id"], {
      at: nxt, last_fired: now, fired: Number(task["fired"] ?? 0) + 1,
    });
    if (hit) syncSystemTask(hit);
  } else {
    retire(task);
  }
}

/** 扫一遍到期日程提醒，返回本轮触发的事件 id。 */
function tickCalendar(now: number): string[] {
  if (!switchOn("reminder_calendar_enabled")) return [];
  const inapp = switchOn("reminder_inapp_enabled");
  const fired: string[] = [];
  for (const item of dueReminders(now)) {
    if (inapp && item.session_id) {
      appendMessage(item.session_id, "⏰ **提醒**：" + item.text);
    }
    if (inapp) {
      publish({
        type: "notify", kind: "reminder",
        session_id: item.session_id,
        task_id: item.source_id || item.event_id,
        title: item.title,
        text: item.text,
      });
    }
    fired.push(item.event_id);
  }
  return fired;
}

/** 扫一遍到期任务，返回本轮触发的任务 id 列表（测试用）。 */
export function tick(now = nowSec()): string[] {
  if (!switchOn("reminders_enabled")) return [];
  const fired: string[] = [];
  for (const task of listTasks()) {
    if (!task["enabled"] || task["paused"]) continue;
    const at = Number(task["at"] ?? 0);
    if (at <= 0 || at > now) continue;
    if (task["kind"] !== "reminder") continue;
    if (now - at > STALE_AFTER) {
      retire(task);
      continue;
    }
    try {
      fireReminder(task, now, switchOn("reminder_inapp_enabled"));
      fired.push(String(task["id"]));
    } catch (e) {
      console.log(`[调度] 任务 ${String(task["id"])} 触发失败：${(e as Error).message}`);
    }
  }
  try {
    fired.push(...tickCalendar(now).map((id) => "cal:" + id));
  } catch (e) {
    console.log(`[调度] 日程提醒触发失败：${(e as Error).message}`);
  }
  return fired;
}

/** 启动调度循环（重复调用只生效一次）。 */
export function startScheduler(): void {
  if (started) return;
  started = true;
  setInterval(() => {
    try {
      tick();
    } catch (e) {
      console.log(`[调度] 循环异常：${(e as Error).message}`);
    }
  }, SCAN_INTERVAL * 1000);
  console.log(`[调度] 已启动，当前任务数：${listTasks().length}`);
}
