/**
 * 工作台扩展：任务模板、专注计时、周报统计（对齐 app/work_extras.py）。
 * 只做「读多写少」的统计与模板数据，不参与任务状态机。
 */
import { randomBytes } from "node:crypto";
import { getDb, initDb } from "./db.ts";
import { pyDumps } from "./llm/providers.ts";
import { normalizeTags, tagList } from "./tags.ts";

type Dict = Record<string, unknown>;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function intOr(v: unknown, fallback = 0): number {
  const n = typeof v === "number" ? v : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function db() {
  initDb();
  return getDb();
}

function rowList(sql: string, params: unknown[] = []): Dict[] {
  return db().query(sql).all(...(params as never[])) as Dict[];
}

function rowOne(sql: string, params: unknown[] = []): Dict | null {
  return (db().query(sql).get(...(params as never[])) as Dict | undefined) ?? null;
}

/** 本地时区的当天 00:00。 */
function dayStart(ts: number): number {
  const d = new Date(ts * 1000);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000;
}

function parseSteps(raw: unknown): unknown[] {
  try {
    const v = JSON.parse(String(raw ?? "[]")) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- 任务模板

export function listTemplates(): Dict[] {
  return rowList("SELECT * FROM task_templates ORDER BY updated_at DESC").map((r) => ({
    ...r, steps: parseSteps(r["steps"]),
  }));
}

export function getTemplate(tid: unknown): Dict | null {
  const row = rowOne("SELECT * FROM task_templates WHERE id=?", [String(tid ?? "")]);
  if (!row) return null;
  return { ...row, steps: parseSteps(row["steps"]) };
}

export function saveTemplate(input: {
  name: unknown;
  title: unknown;
  steps: unknown;
  tags?: unknown;
  priority?: unknown;
  estimate_min?: unknown;
  tid?: unknown;
}): Dict {
  const name = String(input.name ?? "").trim().slice(0, 60);
  const title = String(input.title ?? "").trim().slice(0, 200);
  if (!name || !title) throw new Error("模板名称与任务标题不能为空");
  let rawSteps: Dict[] = [];
  const steps = Array.isArray(input.steps) ? input.steps.slice(0, 20) : [];
  for (const st of steps) {
    if (typeof st === "string") {
      rawSteps.push({ title: st.trim() });
    } else if (isDict(st)) {
      rawSteps.push({
        title: String(st["title"] ?? "").trim(),
        tool: String(st["tool"] ?? ""),
        args: st["args"] ?? {},
      });
    }
  }
  rawSteps = rawSteps.filter((s) => s["title"]);
  if (!rawSteps.length) rawSteps = [{ title: "执行任务" }];
  let priority = intOr(input.priority, 0);
  priority = Math.max(0, Math.min(3, priority));
  const tags = normalizeTags(input.tags);
  const now = Date.now() / 1000;
  const tid = String(input.tid ?? "");
  if (tid) {
    db().query(
      "UPDATE task_templates SET name=?,title=?,steps=?,tags=?,priority=?,"
      + "estimate_min=?,updated_at=? WHERE id=?",
    ).run(name, title, pyDumps(rawSteps), String(tags ?? ""), priority,
      Math.max(0, intOr(input.estimate_min, 0)), now, tid);
  } else {
    const outId = "t_" + randomBytes(6).toString("hex");
    db().query(
      "INSERT INTO task_templates (id,name,title,steps,tags,priority,"
      + "estimate_min,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(outId, name, title, pyDumps(rawSteps), String(tags ?? ""), priority,
      Math.max(0, intOr(input.estimate_min, 0)), now, now);
    return getTemplate(outId)!;
  }
  return getTemplate(tid)!;
}

export function deleteTemplate(tid: unknown): boolean {
  const res = db().query("DELETE FROM task_templates WHERE id=?").run(String(tid ?? ""));
  return Number(res.changes) > 0;
}

// ---------------------------------------------------------------- 专注计时

export function addFocus(input: {
  task_id?: unknown;
  title?: unknown;
  start_at?: unknown;
  end_at?: unknown;
  minutes?: unknown;
  kind?: unknown;
}): Dict {
  let endAt = num(input.end_at, Date.now() / 1000) || Date.now() / 1000;
  let startAt = num(input.start_at);
  if (startAt <= 0) startAt = endAt - Math.max(0, intOr(input.minutes)) * 60;
  let minutes = intOr(input.minutes);
  if (minutes <= 0) minutes = Math.max(0, Math.round((endAt - startAt) / 60));
  minutes = Math.min(24 * 60, minutes);
  if (minutes <= 0) throw new Error("专注时长必须大于 0 分钟");
  const fid = "f_" + randomBytes(6).toString("hex");
  const kind = input.kind === "break" ? "break" : "focus";
  db().query(
    "INSERT INTO focus_sessions (id,task_id,title,start_at,end_at,minutes,kind,created_at) "
    + "VALUES (?,?,?,?,?,?,?,?)",
  ).run(fid, String(input.task_id ?? ""), String(input.title ?? "").slice(0, 200),
    startAt, endAt, minutes, kind, Date.now() / 1000);
  return {
    id: fid, task_id: String(input.task_id ?? ""), title: String(input.title ?? ""),
    start_at: startAt, end_at: endAt, minutes, kind,
  };
}

export function listFocus(startAt = 0, endAt = 0, limit = 200): Dict[] {
  let sql = "SELECT * FROM focus_sessions";
  const where: string[] = [];
  const args: unknown[] = [];
  if (startAt) {
    where.push("end_at>=?");
    args.push(Number(startAt));
  }
  if (endAt) {
    where.push("start_at<=?");
    args.push(Number(endAt));
  }
  if (where.length) sql += " WHERE " + where.join(" AND ");
  sql += " ORDER BY start_at DESC LIMIT ?";
  args.push(Math.max(1, Math.min(1000, intOr(limit, 200))));
  return rowList(sql, args);
}

// ---------------------------------------------------------------- 周报统计

export function workSummary(daysIn: unknown = 7): Dict {
  const days = Math.max(1, Math.min(90, intOr(daysIn, 7)));
  const now = Date.now() / 1000;
  const start = dayStart(now) - (days - 1) * 86400;
  const prevStart = start - days * 86400;
  const endDays = Array.from({ length: days }, (_, i) => dayStart(start + i * 86400));

  const tasks = rowList(
    "SELECT id,title,status,priority,tags,due_at,parent_id,depends_on,"
    + "created_at,updated_at,finished_at,estimate_min FROM tasks",
  );
  const openStates = new Set(["pending", "running", "paused", "failed"]);
  const doneByDay = Array(days).fill(0);
  const createdByDay = Array(days).fill(0);
  let estimateMinutes = 0;
  let prevDone = 0;
  let prevCreated = 0;
  for (const t of tasks) {
    const fin = num(t["finished_at"]);
    if (t["status"] === "done" && fin >= start) {
      const idx = Math.trunc((dayStart(fin) - start) / 86400);
      if (idx >= 0 && idx < days) doneByDay[idx] += 1;
      estimateMinutes += intOr(t["estimate_min"]);
    } else if (t["status"] === "done" && fin >= prevStart && fin < start) {
      prevDone += 1;
    }
    const cre = num(t["created_at"]);
    if (cre >= start) {
      const idx = Math.trunc((dayStart(cre) - start) / 86400);
      if (idx >= 0 && idx < days) createdByDay[idx] += 1;
    } else if (cre >= prevStart && cre < start) {
      prevCreated += 1;
    }
  }

  const focus = listFocus(start, now, 1000);
  const prevFocus = listFocus(prevStart, start, 1000)
    .filter((f) => f["kind"] !== "break")
    .reduce((s, f) => s + intOr(f["minutes"]), 0);
  const focusByDay = Array(days).fill(0);
  let focusTotal = 0;
  for (const f of focus) {
    if (f["kind"] === "break") continue;
    focusTotal += intOr(f["minutes"]);
    const fin = num(f["end_at"]);
    const idx = Math.trunc((dayStart(fin) - start) / 86400);
    if (idx >= 0 && idx < days) focusByDay[idx] += intOr(f["minutes"]);
  }

  const overdue = tasks.filter((t) => openStates.has(String(t["status"]))
    && num(t["due_at"]) > 0 && num(t["due_at"]) < now);
  const statusCount: Dict = {};
  for (const t of tasks) {
    const key = String(t["status"] || "pending");
    statusCount[key] = Number(statusCount[key] ?? 0) + 1;
  }
  const tagCount = new Map<string, number>();
  for (const t of tasks) {
    if (!openStates.has(String(t["status"]))) continue;
    if (num(t["created_at"]) < start) continue;   // 与同页周期指标口径一致
    for (const tag of tagList(t["tags"])) {
      tagCount.set(tag, (tagCount.get(tag) ?? 0) + 1);
    }
  }
  const tagRows = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);

  return {
    days,
    start_at: start,
    end_at: now,
    days_at: endDays,
    done_by_day: doneByDay,
    created_by_day: createdByDay,
    focus_by_day: focusByDay,
    focus_minutes: focusTotal,
    estimate_minutes: estimateMinutes,
    focus_sessions: focus.filter((f) => f["kind"] !== "break").length,
    overdue: overdue.length,
    overdue_tasks: overdue.slice(0, 8).map((t) => ({
      id: t["id"], title: t["title"], due_at: t["due_at"],
    })),
    status_count: statusCount,
    prev: { done: prevDone, created: prevCreated, focus: prevFocus },
    tag_count: tagRows,
  };
}
