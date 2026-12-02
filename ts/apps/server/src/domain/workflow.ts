/**
 * 工作台工作流：触发器（手动 / 定时 / 事件）→ 按顺序执行一串动作（对齐 app/workflow.py）。
 *
 * 这是 UI 侧的轻量自动化：动作固定、顺序执行、结果写 workflow_runs。
 * 涉及 Python 的脚本动作不再保留；所有动作都在 TS 内执行。
 */
import { randomBytes } from "node:crypto";
import { createEvent } from "./calendar.ts";
import { invokeCapability } from "./capabilities.ts";
import { getDb, initDb } from "./db.ts";
import { publish } from "./eventsBus.ts";
import { mutateSession } from "./sessions.ts";
import { createTask, startTask } from "./taskEngine.ts";
import { run as runAgentJob } from "./agentJob.ts";

type Dict = Record<string, unknown>;

export const ACTION_TYPES = [
  "task.create", "notify", "calendar.create", "session.message",
  "capability", "agent.run",
];
export const TRIGGER_TYPES = ["manual", "time", "event"];
export const EVENT_NAMES = ["task.done", "calendar.due"];
export const TEMPLATES: unknown[] = [];

const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

function db() {
  initDb();
  return getDb();
}

function nowSec(): number {
  return Date.now() / 1000;
}

function intOr(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

function wfFromRow(row: Dict): Dict {
  let actions: unknown = [];
  try {
    actions = JSON.parse(String(row["actions"] ?? "[]")) as unknown;
  } catch {
    actions = [];
  }
  return { ...row, actions: Array.isArray(actions) ? actions : [], enabled: Boolean(row["enabled"]) };
}

// ---------------------------------------------------------------- 读库

export function listWorkflows(): Dict[] {
  const rows = db().query("SELECT * FROM workflows ORDER BY created_at DESC").all() as Dict[];
  return rows.map(wfFromRow);
}

export function getWorkflow(widIn: unknown): Dict | null {
  const wid = String(widIn ?? "").trim();
  if (!wid) return null;
  const row = db().query("SELECT * FROM workflows WHERE id=?").get(wid) as Dict | null;
  return row ? wfFromRow(row) : null;
}

export function listRuns(widIn = "", limitIn: unknown = 20): Dict[] {
  const limit = Math.max(1, Math.min(intOr(limitIn, 20), 100));
  const wid = String(widIn ?? "").trim();
  if (wid) {
    return db().query(
      "SELECT * FROM workflow_runs WHERE workflow_id=? ORDER BY started_at DESC LIMIT ?",
    ).all(wid, limit) as Dict[];
  }
  return db().query(
    "SELECT * FROM workflow_runs ORDER BY started_at DESC LIMIT ?",
  ).all(limit) as Dict[];
}

// ---------------------------------------------------------------- 校验 / 写入

function cleanActions(actions: unknown): Dict[] {
  const out: Dict[] = [];
  for (const a of Array.isArray(actions) ? actions : []) {
    if (!a || typeof a !== "object" || Array.isArray(a)) continue;
    const row = a as Dict;
    const typ = String(row["type"] ?? "").trim();
    if (!typ) continue;
    if (!ACTION_TYPES.includes(typ)) throw new Error(`不支持的动作：${typ}`);
    const args = row["args"] && typeof row["args"] === "object" && !Array.isArray(row["args"])
      ? (row["args"] as Dict) : {};
    out.push({ type: typ, args });
  }
  return out;
}

function parseHhmm(text: unknown): [number, number] | null {
  const parts = String(text ?? "").trim().split(":");
  if (parts.length !== 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return [h, m];
}

/** Python 的 tm_wday：周一 = 0。 */
function weekdayOf(d: Date): number {
  return (d.getDay() + 6) % 7;
}

/** 下一次定时触发的时间戳；解析不了 / 永不触发返回 0。 */
function nextTimeRun(wf: Dict, nowIn?: number): number {
  const at = parseHhmm(wf["trigger_at"]);
  if (!at) return 0;
  const now = nowIn === undefined ? nowSec() : Number(nowIn);
  const base = new Date(now * 1000);
  const days = String(wf["trigger_weekdays"] ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => /^\d+$/.test(x))
    .map((x) => Number(x));
  for (let offset = 0; offset <= 7; offset += 1) {
    const candDate = new Date(
      base.getFullYear(), base.getMonth(), base.getDate() + offset, at[0], at[1], 0, 0,
    );
    const cand = candDate.getTime() / 1000;
    if (cand <= now + 1) continue;
    if (days.length && !days.includes(weekdayOf(candDate))) continue;
    return cand;
  }
  return 0;
}

function validateTrigger(
  triggerType: string,
  triggerAt: string,
  triggerEvent: string,
): string {
  if (!TRIGGER_TYPES.includes(triggerType)) {
    throw new Error(`不支持的触发方式：${triggerType}`);
  }
  if (triggerType === "time" && !parseHhmm(triggerAt)) {
    throw new Error("定时触发需要 HH:MM 形式的时间");
  }
  if (triggerType === "event" && !EVENT_NAMES.includes(triggerEvent)) {
    return EVENT_NAMES[0];
  }
  return triggerEvent;
}

export interface CreateWorkflowInput {
  name?: unknown;
  trigger_type?: unknown;
  trigger_at?: unknown;
  trigger_weekdays?: unknown;
  trigger_event?: unknown;
  actions?: unknown;
  enabled?: unknown;
}

export function createWorkflow(input: CreateWorkflowInput): Dict {
  const name = String(input.name ?? "").trim();
  if (!name) throw new Error("工作流名称不能为空");
  const triggerType = String(input.trigger_type ?? "manual").trim() || "manual";
  const triggerAt = String(input.trigger_at ?? "").trim();
  const triggerWeekdays = String(input.trigger_weekdays ?? "").trim();
  let triggerEvent = String(input.trigger_event ?? "").trim();
  triggerEvent = validateTrigger(triggerType, triggerAt, triggerEvent);
  const acts = cleanActions(input.actions);
  if (!acts.length) throw new Error("至少添加一个动作");

  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const wid = "w_" + randomBytes(6).toString("hex");
  const now = nowSec();
  const nextRun = triggerType === "time" && enabled
    ? nextTimeRun({ trigger_at: triggerAt, trigger_weekdays: triggerWeekdays }, now)
    : 0;
  db().query(
    "INSERT INTO workflows (id,name,trigger_type,trigger_at,trigger_weekdays,"
    + "trigger_event,actions,enabled,last_run,next_run,created_at,updated_at) "
    + "VALUES (?,?,?,?,?,?,?,?,0,?,?,?)",
  ).run(wid, name, triggerType, triggerAt, triggerWeekdays, triggerEvent,
    JSON.stringify(acts), enabled ? 1 : 0, nextRun, now, now);
  return getWorkflow(wid) as Dict;
}

export function updateWorkflow(widIn: unknown, fields: Dict): Dict | null {
  const wid = String(widIn ?? "");
  const wf = getWorkflow(wid);
  if (!wf) return null;
  const name = String(fields["name"] === undefined ? wf["name"] : fields["name"] ?? "").trim();
  if (!name) throw new Error("工作流名称不能为空");
  const triggerType = String(
    fields["trigger_type"] === undefined ? wf["trigger_type"] : fields["trigger_type"] ?? "manual",
  ).trim() || "manual";
  const triggerAt = String(
    fields["trigger_at"] === undefined ? wf["trigger_at"] : fields["trigger_at"] ?? "",
  ).trim();
  const triggerWeekdays = String(
    fields["trigger_weekdays"] === undefined
      ? wf["trigger_weekdays"] : fields["trigger_weekdays"] ?? "",
  ).trim();
  let triggerEvent = String(
    fields["trigger_event"] === undefined ? wf["trigger_event"] : fields["trigger_event"] ?? "",
  ).trim();
  triggerEvent = validateTrigger(triggerType, triggerAt, triggerEvent);
  const actions = cleanActions(fields["actions"] === undefined ? wf["actions"] : fields["actions"]);
  if (!actions.length) throw new Error("至少添加一个动作");
  const enabled = fields["enabled"] === undefined ? Boolean(wf["enabled"]) : Boolean(fields["enabled"]);
  const now = nowSec();
  const nextRun = triggerType === "time" && enabled
    ? nextTimeRun({ trigger_at: triggerAt, trigger_weekdays: triggerWeekdays }, now)
    : 0;
  db().query(
    "UPDATE workflows SET name=?,trigger_type=?,trigger_at=?,trigger_weekdays=?,"
    + "trigger_event=?,actions=?,enabled=?,next_run=?,updated_at=? WHERE id=?",
  ).run(name, triggerType, triggerAt, triggerWeekdays, triggerEvent,
    JSON.stringify(actions), enabled ? 1 : 0, nextRun, now, wid);
  return getWorkflow(wid);
}

export function deleteWorkflow(widIn: unknown): boolean {
  const wid = String(widIn ?? "").trim();
  if (!wid) return false;
  const conn = db();
  const res = conn.query("DELETE FROM workflows WHERE id=?").run(wid);
  conn.query("DELETE FROM workflow_runs WHERE workflow_id=?").run(wid);
  return Number(res.changes) > 0;
}

export function setEnabled(wid: unknown, enabled: unknown): Dict | null {
  if (!getWorkflow(wid)) return null;
  return updateWorkflow(wid, { enabled: Boolean(enabled) });
}

// ---------------------------------------------------------------- 执行

function placeholders(extra?: Dict): Dict {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  const ctx: Dict = {
    date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    time: `${p(d.getHours())}:${p(d.getMinutes())}`,
    weekday: WEEKDAYS[weekdayOf(d)],
  };
  if (extra) Object.assign(ctx, extra);
  return ctx;
}

function fill(text: unknown, ctx: Dict): string {
  let s = String(text ?? "");
  for (const [k, v] of Object.entries(ctx ?? {})) s = s.split(`{{${k}}}`).join(String(v));
  return s;
}

function clip(text: unknown, n = 800): string {
  const t = String(text ?? "");
  return t.length <= n ? t : t.slice(0, Math.max(0, n - 1)) + "…";
}

function fillValue(value: unknown, ctx: Dict): unknown {
  if (typeof value === "string") return fill(value, ctx);
  if (Array.isArray(value)) return value.map((x) => fillValue(x, ctx));
  if (value && typeof value === "object") {
    const out: Dict = {};
    for (const [k, x] of Object.entries(value as Dict)) out[k] = fillValue(x, ctx);
    return out;
  }
  return value;
}

function notify(title: unknown, text: unknown): void {
  publish({
    type: "notify", kind: "automation",
    title: String(title ?? "工作流"), text: clip(text, 600),
  });
}

/** 执行一个动作，返回一行写进运行历史的文本。 */
async function executeAction(action: Dict, ctx: Dict): Promise<string> {
  const typ = String(action["type"] ?? "");
  const args = (action["args"] as Dict | undefined) ?? {};

  if (typ === "notify") {
    const title = fill(args["title"] ?? "工作流", ctx);
    const text = fill(args["text"] ?? "", ctx);
    notify(title, text);
    return `notify：${clip(title, 60)}`;
  }

  if (typ === "task.create") {
    const title = fill(args["title"] ?? "", ctx).trim();
    if (!title) throw new Error("创建任务缺少标题");
    const steps = ((args["steps"] as unknown[]) ?? [])
      .map((s) => fill(s, ctx)).filter((s) => s.trim());
    const task = createTask(title, steps.length ? steps : [title], {
      session_id: String(args["session_id"] ?? ""),
    });
    if (args["auto_start"] && task) startTask(task["id"]);
    return `task.create：${clip(title, 60)}`;
  }

  if (typ === "calendar.create") {
    const title = fill(args["title"] ?? "", ctx).trim();
    if (!title) throw new Error("创建日程缺少标题");
    const endAt = fill(args["end_at"] ?? "", ctx) || null;
    createEvent({
      title,
      start_at: fill(args["start_at"] ?? "", ctx),
      end_at: endAt,
    });
    return `calendar.create：${clip(title, 60)}`;
  }

  if (typ === "session.message") {
    const sid = String(args["session_id"] ?? ctx["session_id"] ?? "").trim();
    const text = fill(args["text"] ?? "", ctx);
    if (!sid) throw new Error("发消息到会话缺少 session_id");
    const [s] = mutateSession(sid, (sess) => {
      const row = sess as unknown as Dict;
      const msgs = Array.isArray(row["messages"]) ? (row["messages"] as unknown[]) : [];
      row["messages"] = [...msgs, { role: "assistant", content: text, auto: true }];
      row["updated_at"] = nowSec();
      return "";
    });
    if (!s) throw new Error(`会话不存在：${sid}`);
    return `session.message：${clip(text, 60)}`;
  }

  if (typ === "capability") {
    const cid = String(args["id"] ?? "").trim();
    let inner: unknown = args["args"] ?? {};
    if (typeof inner === "string") {
      try {
        inner = inner.trim() ? JSON.parse(inner) as unknown : {};
      } catch {
        throw new Error("能力参数不是合法 JSON");
      }
    }
    const [text] = await invokeCapability(cid, fillValue(inner, ctx), {});
    if (text.startsWith("❌")) throw new Error(text);
    return `capability[${cid}]：${clip(text, 200)}`;
  }

  if (typ === "agent.run") {
    const prompt = fill(args["prompt"] ?? "", ctx).trim();
    const sandbox = fill(args["sandbox"] ?? "", ctx).trim();
    if (!prompt) throw new Error("AI 只读巡检缺少提示词");
    const r = await runAgentJob(prompt, sandbox, Number(args["max_rounds"] ?? 6) || 6);
    const text = String(r["text"] ?? "");
    const report = String(args["report"] ?? "findings");
    if (report === "always" || r["findings"]) {
      notify(`AI 巡检：${String(ctx["workflow"] ?? "")}`, text);
      return "agent:" + clip(text, 800);
    }
    return "agent:skipped（无发现）";
  }

  throw new Error(`不支持的动作：${typ}`);
}

async function executeWorkflow(wf: Dict, runId: string, ctxIn?: Dict): Promise<void> {
  const ctx = placeholders({
    workflow: wf["name"] ?? "",
    session_id: "",
    ...(ctxIn ?? {}),
  });
  const lines: string[] = [];
  let status = "done";
  for (const action of (wf["actions"] as Dict[]) ?? []) {
    try {
      const line = await executeAction(action, ctx);
      if (line) lines.push(line);
    } catch (e) {
      lines.push(`${action["type"]} 失败：${(e as Error).message}`);
      status = "failed";
      break;
    }
  }
  try {
    db().query(
      "UPDATE workflow_runs SET finished_at=?,status=?,detail=? WHERE id=?",
    ).run(nowSec(), status, lines.join("\n"), runId);
  } catch (e) {
    console.log(`[工作流] 写运行记录失败：${(e as Error).message}`);
  }
}

/** 触发一次运行（后台执行），返回 run_id；找不到工作流返回空串。 */
export function runWorkflow(widIn: unknown): string {
  const wf = getWorkflow(widIn);
  if (!wf) return "";
  const rid = "r_" + randomBytes(6).toString("hex");
  const now = nowSec();
  const conn = db();
  conn.query(
    "INSERT INTO workflow_runs (id,workflow_id,started_at,finished_at,status,detail) "
    + "VALUES (?,?,?,0,'running','')",
  ).run(rid, String(wf["id"]), now);
  let nextRun = 0;
  if (wf["trigger_type"] === "time") nextRun = nextTimeRun(wf, now);
  conn.query("UPDATE workflows SET last_run=?,next_run=? WHERE id=?")
    .run(now, nextRun, String(wf["id"]));
  void executeWorkflow(wf, rid);
  return rid;
}

/** 事件触发：把事件派发给订阅它的工作流。 */
export function emit(eventIn: unknown, payloadIn?: unknown): number {
  const event = String(eventIn ?? "").trim();
  if (!EVENT_NAMES.includes(event)) return 0;
  const payload = payloadIn && typeof payloadIn === "object" && !Array.isArray(payloadIn)
    ? (payloadIn as Dict) : {};
  const rows = db().query(
    "SELECT * FROM workflows WHERE enabled=1 AND trigger_type='event' AND trigger_event=?",
  ).all(event) as Dict[];
  for (const row of rows) {
    const wf = wfFromRow(row);
    const rid = "r_" + randomBytes(6).toString("hex");
    const now = nowSec();
    const conn = db();
    conn.query(
      "INSERT INTO workflow_runs (id,workflow_id,started_at,finished_at,status,detail) "
      + "VALUES (?,?,?,0,'running','')",
    ).run(rid, String(wf["id"]), now);
    conn.query("UPDATE workflows SET last_run=? WHERE id=?").run(now, String(wf["id"]));
    const ctx: Dict = {};
    for (const [k, v] of Object.entries(payload)) ctx[`event.${k}`] = v;
    void executeWorkflow(wf, rid, ctx);
  }
  return rows.length;
}

/** 定时源：补 next_run / 到点触发（由 index.ts 的定时器每轮调用）。 */
export function tick(nowIn?: number): void {
  const now = nowIn === undefined ? nowSec() : Number(nowIn);
  let rows: Dict[];
  try {
    rows = db().query("SELECT * FROM workflows WHERE enabled=1").all() as Dict[];
  } catch {
    return;
  }
  for (const row of rows) {
    const wf = wfFromRow(row);
    if (wf["trigger_type"] !== "time") continue;
    let nxt = Number(wf["next_run"] ?? 0) || 0;
    if (!nxt) {
      nxt = nextTimeRun(wf, now);
      db().query("UPDATE workflows SET next_run=? WHERE id=?").run(nxt, String(wf["id"]));
      continue;
    }
    if (nxt <= now) runWorkflow(wf["id"]);
  }
}
