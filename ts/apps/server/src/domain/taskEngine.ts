/**
 * 任务引擎：把「一件事」拆成可执行、可暂停、可恢复的步骤（对齐 app/task_engine.py）。
 *
 * 状态机：
 *   task   pending → running → done / failed / canceled
 *                  ↘ paused ↗（暂停后恢复）
 *   step   pending → running → done / failed / blocked
 *
 * 安全约定：
 * - 写操作必须人工确认：能力权限为 write 的步骤第一次会停在 blocked，
 *   用户点「确认执行」后才继续；
 * - 进程重启后，原本 running 的任务统一转 paused，不自动重跑。
 */
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { cleanSandbox } from "./agent.ts";
import {
  bindTaskEvent, closeTaskEvent, deleteTaskEvent, fmtTime, parseTime,
} from "./calendar.ts";
import {
  capability, getCapability, invokeCapability,
} from "./capabilities.ts";
import { getDb, initDb } from "./db.ts";
import { publish } from "./eventsBus.ts";
import { remember as rememberMemory } from "./memory.ts";
import { findSession, loadSessions } from "./sessions.ts";
import { exactTagPattern, normalizeTags } from "./tags.ts";
// 副作用注册：日历 / 记忆 / 笔记 / 观测 / 文件 / LLM 等能力（对齐 task_engine.py 的 import）
import "./capBuiltin.ts";

type Dict = Record<string, unknown>;

const MAX_STEPS = 20;
const SEM_LIMIT = 2;
const WRITE_TOOLS = new Set(["write_file", "edit_file", "make_dir", "move_file", "delete_file"]);
const ARTIFACT_TOOLS = new Set(["write_file", "edit_file", "move_file"]);
const WORKING_DIRS = new Set([
  "tmp", "temp", ".tmp", "cache", ".cache", "__pycache__",
  ".git", "node_modules", "build", "dist",
]);

function db() {
  initDb();
  return getDb();
}

function now(): number {
  return Date.now() / 1000;
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function intOr(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

function loads(raw: unknown, fallbackType: "object" | "array"): Dict | unknown[] {
  try {
    const v = JSON.parse(String(raw ?? "")) as unknown;
    if (fallbackType === "array") return Array.isArray(v) ? v : [];
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Dict) : {};
  } catch {
    return fallbackType === "array" ? [] : {};
  }
}

function taskDict(row: Dict | null): Dict | null {
  if (!row) return null;
  return { ...row, meta: loads(row["meta"], "object") };
}

function stepDict(row: Dict): Dict {
  return { ...row, args: loads(row["args"], "object"), confirmed: Boolean(row["confirmed"]) };
}

// ---------------------------------------------------------------- 事件

function publishTask(tid: string): void {
  const task = getTask(tid);
  if (task) publish({ type: "task_update", task });
}

// ---------------------------------------------------------------- 状态写入

function setStatus(tid: string, status: string, error?: string | null): void {
  const fields = ["status=?", "updated_at=?"];
  const vals: unknown[] = [status, now()];
  if (error !== undefined && error !== null) {
    fields.push("error=?");
    vals.push(String(error).slice(0, 2000));
  }
  if (status === "running") {
    fields.push("started_at=CASE WHEN started_at=0 THEN ? ELSE started_at END");
    vals.push(now());
  }
  if (status === "done" || status === "failed" || status === "canceled") {
    fields.push("finished_at=?");
    vals.push(now());
  }
  vals.push(tid);
  db().query(`UPDATE tasks SET ${fields.join(", ")} WHERE id=?`).run(...(vals as never[]));
  if (status === "done" || status === "canceled") {
    try {
      closeTaskEvent(tid);
    } catch (e) {
      console.log(`[任务] 关闭截止日程失败：${(e as Error).message}`);
    }
  }
}

function setStep(stepId: string, status: string, fields: Dict = {}): void {
  const cols = ["status=?"];
  const vals: unknown[] = [status];
  for (const [k, v] of Object.entries(fields)) {
    if (["result", "error", "retry", "started_at", "finished_at", "confirmed"].includes(k)) {
      cols.push(`${k}=?`);
      vals.push(k === "confirmed" ? (v ? 1 : 0) : v);
    }
  }
  vals.push(stepId);
  db().query(`UPDATE task_steps SET ${cols.join(", ")} WHERE id=?`).run(...(vals as never[]));
}

// ---------------------------------------------------------------- 步骤参数

/**
 * 把步骤参数里的 {{last}} / {{step.N.result}} 换成前面步骤的实际结果。
 * N 从 1 开始（和界面上看到的序号一致）。
 */
export function renderArgs(obj: unknown, task: Dict | null): unknown {
  const taskObj: Dict = task ?? {};
  const steps = (taskObj["steps"] as Dict[] | undefined) ?? [];
  const done = steps.filter((s) => s["status"] === "done" && s["result"]);
  const ctx: Dict = {
    last: done.length ? done[done.length - 1]["result"] : "",
    "task.title": taskObj["title"] ?? "",
    date: fmtTime(now()).slice(0, 10),
    time: fmtTime(now()).slice(11, 16),
  };
  steps.forEach((s, i) => {
    ctx[`step.${i + 1}.result`] = s["result"] ?? "";
    ctx[`step.${i + 1}.title`] = s["title"] ?? "";
  });
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      return v.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, key: string) =>
        String(ctx[key.trim()] ?? ""));
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Dict = {};
      for (const [k, x] of Object.entries(v as Dict)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return walk(obj);
}

// ---------------------------------------------------------------- 产物

function artifactKind(path: unknown): "working" | "deliverable" {
  const raw = String(path ?? "").replace(/\\/g, "/");
  const segs = raw.toLowerCase().split("/").filter(Boolean);
  if (!segs.length) return "working";
  if (segs[segs.length - 1].startsWith(".")) return "working";
  // 绝对路径只看文件名：用户目录里也可能有 temp/ 之类的段，不能一刀切成临时文件
  if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) return "deliverable";
  if (segs.slice(0, -1).some((s) => WORKING_DIRS.has(s))) return "working";
  return "deliverable";
}

/** 把产物路径解析成绝对路径（相对路径按任务会话的沙箱解析）。 */
export function artifactAbs(path: unknown, task: Dict | null): string {
  const raw = String(path ?? "");
  if (isAbsolute(raw)) return raw;
  const sid = String((task ?? {})["session_id"] ?? "");
  if (!sid) return "";
  let sandbox = "";
  try {
    const s = findSession(loadSessions(false), sid) as Dict | null;
    sandbox = cleanSandbox(s?.["sandbox"]);
  } catch {
    sandbox = "";
  }
  return sandbox ? join(sandbox, raw) : "";
}

function upsertArtifact(
  taskId: string,
  path: string,
  kind: string,
  name: string,
  real = "",
): string {
  let size = 0;
  try {
    if (real && existsSync(real) && statSync(real).isFile()) size = statSync(real).size;
  } catch {
    size = 0;
  }
  const conn = db();
  const row = conn.query("SELECT id FROM artifacts WHERE task_id=? AND path=?")
    .get(taskId, path) as Dict | null;
  let aid: string;
  if (row) {
    // 同一任务重复写同一路径：更新，不再插一条
    aid = String(row["id"]);
    conn.query("UPDATE artifacts SET name=?,kind=?,size=?,created_at=? WHERE id=?")
      .run(name, kind, size, now(), aid);
  } else {
    aid = "a_" + randomBytes(6).toString("hex");
    conn.query(
      "INSERT INTO artifacts (id,task_id,kind,name,path,size,created_at,meta) "
      + "VALUES (?,?,?,?,?,?,?,?)",
    ).run(aid, taskId, kind, name, path, size, now(), "{}");
  }
  publish({ type: "artifact_update" });
  return aid;
}

function addArtifact(taskId: string, step: Dict): void {
  const tool = String(step["tool"] ?? "");
  // 只有「产出文件」的工具才算产物：删除文件、建目录不该出现在产物栏
  if (!ARTIFACT_TOOLS.has(tool)) return;
  const args = (step["args"] as Dict | undefined) ?? {};
  const path = String(args["path"] ?? args["to"] ?? "").trim();
  if (!path) return;
  const task = getTask(taskId);
  const real = artifactAbs(path, task);
  if (real && !(existsSync(real) && statSync(real).isFile())) return;
  const kind = artifactKind(path);
  const name = basename(path.replace(/[/\\]+$/, "")) || path;
  upsertArtifact(taskId, path, kind, name, real);
}

/** 登记「不是任务步骤产出」的文件（例如本地生成的图片）。 */
export function registerArtifact(
  path: unknown,
  name = "",
  kind = "deliverable",
  taskId = "",
): Dict | null {
  const raw = String(path ?? "").trim();
  if (!raw) return null;
  const task = taskId ? getTask(taskId) : null;
  const real = artifactAbs(raw, task);
  if (!real || !(existsSync(real) && statSync(real).isFile())) return null;
  const outName = name || basename(raw.replace(/[/\\]+$/, "")) || raw;
  const aid = upsertArtifact(String(taskId), raw, kind, outName, real);
  return getArtifact(aid);
}

// ---------------------------------------------------------------- 控件 / 调度

interface Control {
  pause: boolean;
  cancel: boolean;
}

const CONTROL = new Map<string, Control>();
const RUNNING = new Map<string, Promise<void>>();

class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];

  async acquire(): Promise<void> {
    while (this.active >= SEM_LIMIT) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
  }

  release(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next) next();
  }
}

const SEM = new Semaphore();

function control(tid: string): Control {
  let ctl = CONTROL.get(tid);
  if (!ctl) {
    ctl = { pause: false, cancel: false };
    CONTROL.set(tid, ctl);
  }
  return ctl;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function spawn(tid: string): void {
  const old = RUNNING.get(tid);
  void (async () => {
    // 旧任务刚把状态设成 paused、还没退出时，用户可能已经点了「确认执行」。
    // 先等旧执行收尾，再决定是否起新的。
    if (old) await Promise.race([old.catch(() => undefined), sleep(2000)]);
    if (RUNNING.has(tid)) return;
    const p = run(tid).finally(() => {
      if (RUNNING.get(tid) === p) RUNNING.delete(tid);
    });
    RUNNING.set(tid, p);
  })();
}

// ---------------------------------------------------------------- 依赖 / 删除收尾

function cleanIds(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : String(value ?? "").split(",");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of raw) {
    const id = String(x).trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function validateDepends(tid: string, ids: string[]): void {
  if (!ids.length) return;
  const rows = db().query("SELECT id, depends_on FROM tasks").all() as Dict[];
  const graph = new Map<string, string[]>();
  for (const r of rows) graph.set(String(r["id"]), cleanIds(r["depends_on"]));
  const missing = ids.filter((x) => !graph.has(x));
  if (missing.length) throw new Error(`前置任务不存在：${missing.join("、")}`);
  graph.set(tid, ids);
  const seen = new Set<string>();
  const stack = [...ids];
  while (stack.length) {
    const cur = stack.pop() as string;
    if (cur === tid) throw new Error("前置任务形成环：不能互相等待");
    if (seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...(graph.get(cur) ?? []));
  }
}

function detachReferences(tid: string): void {
  const conn = db();
  conn.query("UPDATE tasks SET parent_id='' WHERE parent_id=?").run(tid);
  const rows = conn.query(
    "SELECT id, depends_on FROM tasks WHERE instr(depends_on, ?) > 0",
  ).all(tid) as Dict[];
  for (const r of rows) {
    const ids = cleanIds(r["depends_on"]);
    if (ids.includes(tid)) {
      conn.query("UPDATE tasks SET depends_on=? WHERE id=?")
        .run(ids.filter((x) => x !== tid).join(","), String(r["id"]));
    }
  }
}

// ---------------------------------------------------------------- 公开接口

export interface CreateTaskInput {
  session_id?: unknown;
  scene?: unknown;
  intent?: unknown;
  due_at?: unknown;
  remind_before?: unknown;
  priority?: unknown;
  tags?: unknown;
  parent_id?: unknown;
  depends_on?: unknown;
  repeat_rule?: unknown;
  estimate_min?: unknown;
}

export function createTask(titleIn: unknown, stepsIn?: unknown, opts: CreateTaskInput = {}): Dict {
  const title = String(titleIn ?? "").trim();
  if (!title) throw new Error("任务标题不能为空");

  const tags = normalizeTags(opts.tags);
  const priority = Math.max(0, Math.min(3, intOr(opts.priority, 0)));

  const dueRaw = String(opts.due_at ?? "").trim();
  let dueTs: number | null = null;
  if (dueRaw) {
    dueTs = parseTime(dueRaw);
    if (dueTs === null) throw new Error("截止时间无法识别");
  }

  const remind = opts.remind_before === undefined || opts.remind_before === null
    ? 600
    : Math.max(0, intOr(opts.remind_before, 600));
  const meta: Dict = {};
  if (dueTs) {
    meta["due_at"] = dueTs;
    meta["remind_before"] = remind;
  }

  let rawSteps: unknown[] = Array.isArray(stepsIn) ? [...stepsIn] : [];
  if (!rawSteps.length) rawSteps = [{ title: "执行任务" }];
  rawSteps = rawSteps.slice(0, MAX_STEPS);

  const tid = "k_" + randomBytes(6).toString("hex");
  const t = now();
  const conn = db();
  const depIds = cleanIds(opts.depends_on);
  validateDepends(tid, depIds);
  conn.query(
    "INSERT INTO tasks (id,session_id,scene,title,intent,status,priority,tags,"
    + "due_at,parent_id,depends_on,repeat_rule,estimate_min,sort_order,"
    + "created_at,updated_at,started_at,finished_at,error,meta) "
    + "VALUES (?,?,?,?,?, 'pending', ?,?, ?,?,?,?,?, ?, ?,?,0,0,'',?)",
  ).run(
    tid, String(opts.session_id ?? ""), String(opts.scene ?? "general") || "general", title,
    String(opts.intent ?? ""), priority, tags, Number(dueTs ?? 0),
    String(opts.parent_id ?? ""), depIds.join(","), String(opts.repeat_rule ?? ""),
    Math.max(0, intOr(opts.estimate_min, 0)), t, t, t,
    JSON.stringify(meta),
  );
  rawSteps.forEach((stIn, i) => {
    let st: Dict;
    if (typeof stIn === "string") st = { title: stIn };
    else st = stIn && typeof stIn === "object" && !Array.isArray(stIn) ? (stIn as Dict) : {};
    conn.query(
      "INSERT INTO task_steps (id,task_id,idx,title,tool,args,status,"
      + "confirmed,result,error,retry,started_at,finished_at) "
      + "VALUES (?,?,?,?,?,?, 'pending', ?, '', '', 0, 0, 0)",
    ).run(
      "p_" + randomBytes(6).toString("hex"), tid, i,
      String(st["title"] ?? `步骤 ${i + 1}`),
      String(st["tool"] ?? ""),
      JSON.stringify(st["args"] ?? {}),
      st["confirmed"] ? 1 : 0,
    );
  });
  if (dueTs) {
    try {
      const ev = bindTaskEvent(tid, title, dueTs, remind, String(opts.session_id ?? ""));
      if (ev) {
        meta["event_id"] = ev["id"];
        conn.query("UPDATE tasks SET meta=? WHERE id=?").run(JSON.stringify(meta), tid);
      }
    } catch (e) {
      console.log(`[任务] 同步截止日程失败：${(e as Error).message}`);
    }
  }
  const task = getTask(tid) as Dict;
  publishTask(tid);
  return task;
}

export function getTask(tidIn: unknown): Dict | null {
  const tid = String(tidIn ?? "");
  const conn = db();
  const row = conn.query("SELECT * FROM tasks WHERE id=?").get(tid) as Dict | null;
  if (!row) return null;
  const task = taskDict(row) as Dict;
  const rows = conn.query("SELECT * FROM task_steps WHERE task_id=? ORDER BY idx")
    .all(String(task["id"])) as Dict[];
  task["steps"] = rows.map(stepDict);
  const steps = task["steps"] as Dict[];
  const total = steps.length;
  const done = steps.filter((s) => s["status"] === "done").length;
  task["progress"] = {
    total, done, percent: total ? Math.trunc((done * 100) / total) : 0,
  };
  return task;
}

interface TaskFilter {
  status?: unknown;
  tag?: unknown;
  priority?: unknown;
  parent_id?: unknown;
  query?: unknown;
}

function taskFilters(f: TaskFilter): { where: string[]; args: unknown[] } {
  const where: string[] = [];
  const args: unknown[] = [];
  const status = String(f.status ?? "");
  if (status) {
    where.push("status=?");
    args.push(status);
  }
  const tag = String(f.tag ?? "").trim();
  if (tag) {
    where.push("(',' || REPLACE(tags, '，', ',') || ',') LIKE ? ESCAPE '\\'");
    args.push(exactTagPattern(tag));
  }
  if (f.priority !== undefined && f.priority !== null && String(f.priority) !== "") {
    const p = intOr(f.priority, Number.NaN);
    if (Number.isFinite(p)) {
      where.push("priority=?");
      args.push(p);
    }
  }
  if (f.parent_id !== undefined && f.parent_id !== null && String(f.parent_id) !== "") {
    where.push("parent_id=?");
    args.push(String(f.parent_id));
  }
  const q = String(f.query ?? "").trim();
  if (q) {
    const like = "%" + q + "%";
    where.push("(title LIKE ? OR tags LIKE ? OR intent LIKE ?)");
    args.push(like, like, like);
  }
  return { where, args };
}

export function listTasks(
  f: TaskFilter & { limit?: unknown; offset?: unknown } = {},
): Dict[] {
  const { where, args } = taskFilters(f);
  let sql = "SELECT id FROM tasks";
  if (where.length) sql += " WHERE " + where.join(" AND ");
  sql += " ORDER BY sort_order DESC, updated_at DESC LIMIT ? OFFSET ?";
  args.push(intOr(f.limit, 50), Math.max(0, intOr(f.offset, 0)));
  const ids = (db().query(sql).all(...(args as never[])) as Dict[]).map((r) => String(r["id"]));
  return ids.map((id) => getTask(id)).filter((t): t is Dict => !!t);
}

export function countTasks(f: TaskFilter = {}): number {
  const { where, args } = taskFilters(f);
  let sql = "SELECT COUNT(*) AS n FROM tasks";
  if (where.length) sql += " WHERE " + where.join(" AND ");
  const row = db().query(sql).get(...(args as never[])) as Dict | null;
  return intOr(row?.["n"], 0);
}

export function listArtifacts(
  taskId = "",
  limit = 50,
  includeWorking = false,
): Dict[] {
  let sql = "SELECT a.*, t.title AS task_title FROM artifacts a "
    + "LEFT JOIN tasks t ON t.id=a.task_id";
  const where: string[] = [];
  const vals: unknown[] = [];
  if (taskId) {
    where.push("a.task_id=?");
    vals.push(taskId);
  }
  if (!includeWorking) where.push("a.kind<>'working'");
  if (where.length) sql += " WHERE " + where.join(" AND ");
  sql += " ORDER BY a.created_at DESC LIMIT ?";
  vals.push(intOr(limit, 50));
  return db().query(sql).all(...(vals as never[])) as Dict[];
}

export function getArtifact(aidIn: unknown): Dict | null {
  return db().query("SELECT * FROM artifacts WHERE id=?").get(String(aidIn ?? "")) as Dict | null;
}

/** 只删登记记录，不动磁盘上的文件（避免误删用户成果）。 */
export function deleteArtifact(aidIn: unknown): boolean {
  const res = db().query("DELETE FROM artifacts WHERE id=?").run(String(aidIn ?? ""));
  const changed = Number(res.changes) > 0;
  if (changed) publish({ type: "artifact_update" });
  return changed;
}

/** 产物的绝对路径；无法解析时返回空串。 */
export function artifactPath(aidIn: unknown): string {
  const art = getArtifact(aidIn);
  if (!art) return "";
  const path = String(art["path"] ?? "");
  if (isAbsolute(path)) return path;
  const task = art["task_id"] ? getTask(art["task_id"]) : null;
  return artifactAbs(path, task);
}

function resetFailedSteps(tid: string): number {
  const conn = db();
  const res = conn.query(
    "UPDATE task_steps SET status='pending', result='', error='', "
    + "retry=retry+1, started_at=0, finished_at=0 "
    + "WHERE task_id=? AND status='failed'",
  ).run(tid);
  conn.query("UPDATE tasks SET error='' WHERE id=?").run(tid);
  return Number(res.changes);
}

export function startTask(tidIn: unknown): Dict | null {
  const tid = String(tidIn ?? "");
  const task = getTask(tid);
  if (!task) return null;
  const status = String(task["status"]);
  if (status === "done" || status === "canceled" || status === "running") return task;
  // 失败任务再点「开始」= 重试失败步骤，否则会立刻又判失败
  if (status === "failed") resetFailedSteps(tid);
  const ctl = control(tid);
  ctl.pause = false;
  ctl.cancel = false;
  setStatus(tid, "running");
  spawn(tid);
  publishTask(tid);
  return getTask(tid);
}

/** 重试失败任务：失败步骤回到 pending 后继续执行。 */
export function retryTask(tidIn: unknown): Dict | null {
  const tid = String(tidIn ?? "");
  const task = getTask(tid);
  if (!task || task["status"] === "running") return task;
  return startTask(tid);
}

export function pauseTask(tidIn: unknown): Dict | null {
  const tid = String(tidIn ?? "");
  const task = getTask(tid);
  if (!task || !["running", "pending"].includes(String(task["status"]))) return task;
  control(tid).pause = true;
  setStatus(tid, "paused");
  publishTask(tid);
  return getTask(tid);
}

export function resumeTask(tidIn: unknown): Dict | null {
  const tid = String(tidIn ?? "");
  const task = getTask(tid);
  if (!task || ["done", "canceled"].includes(String(task["status"]))) return task;
  if (task["status"] === "failed") resetFailedSteps(tid);   // 「继续」对失败任务也应重试
  const ctl = control(tid);
  ctl.pause = false;
  ctl.cancel = false;
  setStatus(tid, "running");
  spawn(tid);
  publishTask(tid);
  return getTask(tid);
}

export function cancelTask(tidIn: unknown): Dict | null {
  const tid = String(tidIn ?? "");
  const task = getTask(tid);
  if (!task) return null;
  control(tid).cancel = true;
  setStatus(tid, "canceled");
  publishTask(tid);
  return getTask(tid);
}

/**
 * 把已完成 / 已取消 / 失败 / 暂停的任务放回「待开始」（看板拖回第一列）。
 * 已完成的任务重开时把步骤也复位，否则一启动就会立刻再次判定完成。
 */
export function reopenTask(tidIn: unknown): Dict | null {
  const tid = String(tidIn ?? "");
  const task = getTask(tid);
  if (!task) return null;
  if (task["status"] === "running") control(tid).cancel = true;
  if (task["status"] === "failed") resetFailedSteps(tid);
  if (task["status"] === "done") {
    db().query("UPDATE task_steps SET status='pending', result='', error='' WHERE task_id=?")
      .run(tid);
  }
  setStatus(tid, "pending");
  publishTask(tid);
  return getTask(tid);
}

export function deleteTask(tidIn: unknown): boolean {
  const tid = String(tidIn ?? "");
  if (!getTask(tid)) return false;
  control(tid).cancel = true;
  try {
    deleteTaskEvent(tid);
  } catch (e) {
    console.log(`[任务] 删除截止日程失败：${(e as Error).message}`);
  }
  const conn = db();
  detachReferences(tid);
  conn.query("DELETE FROM artifacts WHERE task_id=?").run(tid);
  conn.query("DELETE FROM tasks WHERE id=?").run(tid);
  CONTROL.delete(tid);
  publishTask(tid);
  return true;
}

/** 截止时间既接受时间戳，也接受「2026-11-03 10:00」这类文本；空 = 0。 */
function coerceDue(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  const raw = String(value).trim();
  if (!raw) return 0;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 1e9) return n;
  const ts = parseTime(raw);
  if (ts === null) throw new Error("截止时间无法识别");
  return ts;
}

/** 重复任务的下一截止时间：daily / weekly / monthly；无法计算时返回 0。 */
function nextDue(ts: number, ruleIn: unknown): number {
  const rule = String(ruleIn ?? "").trim().toLowerCase();
  if (!ts) return 0;
  if (rule === "daily") return ts + 86400;
  if (rule === "weekly") return ts + 7 * 86400;
  if (rule === "monthly") {
    const d = new Date(ts * 1000);
    let month = d.getMonth() + 2;          // 1-12
    let year = d.getFullYear();
    if (month > 12) {
      month = 1;
      year += 1;
    }
    const lastDay = new Date(year, month, 0).getDate();
    const day = Math.min(d.getDate(), lastDay);
    return new Date(year, month - 1, day, d.getHours(), d.getMinutes(), d.getSeconds())
      .getTime() / 1000;
  }
  return 0;
}

export interface UpdateTaskFields {
  title?: unknown;
  priority?: unknown;
  tags?: unknown;
  due_at?: unknown;
  remind_before?: unknown;
  parent_id?: unknown;
  depends_on?: unknown;
  repeat_rule?: unknown;
  estimate_min?: unknown;
  sort_order?: unknown;
}

/** 改任务字段（运行中也可改，不影响执行）。due_at / remind_before 变化时同步重建截止日程。 */
export function updateTask(tidIn: unknown, fields: UpdateTaskFields): Dict | null {
  const tid = String(tidIn ?? "");
  const task = getTask(tid);
  if (!task) return null;
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (fields.title !== undefined && fields.title !== null) {
    const t = String(fields.title).trim();
    if (!t) throw new Error("任务标题不能为空");
    sets.push("title=?");
    vals.push(t);
  }
  if (fields.priority !== undefined && fields.priority !== null) {
    sets.push("priority=?");
    vals.push(Math.max(0, Math.min(3, intOr(fields.priority, 0))));
  }
  if (fields.tags !== undefined && fields.tags !== null) {
    sets.push("tags=?");
    vals.push(normalizeTags(fields.tags));
  }
  if (fields.parent_id !== undefined && fields.parent_id !== null) {
    sets.push("parent_id=?");
    vals.push(String(fields.parent_id ?? ""));
  }
  if (fields.depends_on !== undefined && fields.depends_on !== null) {
    const depIds = cleanIds(fields.depends_on);
    validateDepends(tid, depIds);
    sets.push("depends_on=?");
    vals.push(depIds.join(","));
  }
  if (fields.repeat_rule !== undefined && fields.repeat_rule !== null) {
    const rule = String(fields.repeat_rule ?? "").trim().toLowerCase();
    if (!["", "daily", "weekly", "monthly"].includes(rule)) {
      throw new Error("重复规则只支持 daily / weekly / monthly");
    }
    sets.push("repeat_rule=?");
    vals.push(rule);
  }
  if (fields.estimate_min !== undefined && fields.estimate_min !== null) {
    sets.push("estimate_min=?");
    vals.push(Math.max(0, intOr(fields.estimate_min, 0)));
  }
  if (fields.sort_order !== undefined && fields.sort_order !== null) {
    sets.push("sort_order=?");
    vals.push(num(fields.sort_order));
  }

  const meta = { ...((task["meta"] as Dict) ?? {}) };
  const dueChanged = fields.due_at !== undefined && fields.due_at !== null;
  const newDue = dueChanged
    ? coerceDue(fields.due_at)
    : num(task["due_at"]);
  if (dueChanged) {
    sets.push("due_at=?");
    vals.push(Number(newDue ?? 0));
    let remind = fields.remind_before === undefined || fields.remind_before === null
      ? num(meta["remind_before"], 600)
      : intOr(fields.remind_before, 600);
    remind = Math.max(0, remind);
    meta["due_at"] = Number(newDue ?? 0);
    meta["remind_before"] = remind;
    sets.push("meta=?");
    vals.push(JSON.stringify(meta));
  }

  if (!sets.length) return task;
  sets.push("updated_at=?");
  vals.push(now(), tid);
  const conn = db();
  conn.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id=?`).run(...(vals as never[]));

  if (dueChanged) {
    try {
      deleteTaskEvent(tid);
      if (newDue) {
        const ev = bindTaskEvent(
          tid, String(fields.title !== undefined ? fields.title : task["title"] ?? ""),
          newDue, intOr(meta["remind_before"], 600), String(task["session_id"] ?? ""),
        );
        if (ev) {
          meta["event_id"] = ev["id"];
          conn.query("UPDATE tasks SET meta=? WHERE id=?").run(JSON.stringify(meta), tid);
        } else {
          delete meta["event_id"];
        }
      }
    } catch (e) {
      console.log(`[任务] 同步截止日程失败：${(e as Error).message}`);
    }
  }
  publishTask(tid);
  return getTask(tid);
}

/** 手动标记完成；带 repeat_rule 的任务会顺手生成下一次。 */
export function completeTask(tidIn: unknown): { task: Dict | null; next: Dict | null } | null {
  const tid = String(tidIn ?? "");
  const task = getTask(tid);
  if (!task) return null;
  if (task["status"] === "done") return { task, next: null };   // 幂等
  if (task["status"] === "running") control(tid).cancel = true;
  setStatus(tid, "done");
  publishTask(tid);
  let next: Dict | null = null;
  try {
    next = spawnRepeat(task);
  } catch (e) {
    console.log(`[任务] 生成重复任务失败：${(e as Error).message}`);
  }
  return { task: getTask(tid), next };
}

function spawnRepeat(task: Dict): Dict | null {
  const rule = String(task["repeat_rule"] ?? "").trim().toLowerCase();
  if (!rule) return null;
  const due = nextDue(num(task["due_at"]), rule);
  const meta = (task["meta"] as Dict) ?? {};
  const steps = ((task["steps"] as Dict[]) ?? []).map((s) => ({
    title: s["title"] ?? "步骤",
    tool: s["tool"] ?? "",
    args: s["args"] ?? {},
  }));
  return createTask(task["title"], steps, {
    session_id: task["session_id"] ?? "",
    scene: task["scene"] ?? "general",
    intent: task["intent"] ?? "",
    due_at: due ? fmtTime(due) : "",
    remind_before: meta["remind_before"] ?? 600,
    priority: task["priority"] ?? 0,
    tags: task["tags"] ?? "",
    parent_id: task["parent_id"] ?? "",
    depends_on: "",              // 下一轮不再依赖上一轮的前置
    repeat_rule: rule,
    estimate_min: task["estimate_min"] ?? 0,
  });
}

/** 按给定顺序重排任务（看板拖拽用）；只更新 sort_order。 */
export function reorderTasks(ids: unknown[]): boolean {
  const conn = db();
  const t = now();
  const total = ids.length;
  ids.forEach((tid, i) => {
    conn.query("UPDATE tasks SET sort_order=?, updated_at=? WHERE id=?")
      .run(total - i, t, String(tid));
  });
  return true;
}

const EDITABLE_TASK = new Set(["pending", "paused", "failed"]);

function editable(tidIn: unknown): Dict {
  const tid = String(tidIn ?? "");
  const task = getTask(tid);
  if (!task) throw new Error("找不到任务");
  if (!EDITABLE_TASK.has(String(task["status"]))) {
    throw new Error("任务正在运行或已结束，不能修改步骤");
  }
  return task;
}

function renumber(tid: string): void {
  const rows = db().query("SELECT id FROM task_steps WHERE task_id=? ORDER BY idx")
    .all(tid) as Dict[];
  rows.forEach((r, i) => {
    db().query("UPDATE task_steps SET idx=? WHERE id=?").run(i, String(r["id"]));
  });
}

function checkTool(toolIn: unknown): string {
  const tool = String(toolIn ?? "").trim();
  if (tool && !getCapability(tool)) throw new Error(`未知能力：${tool}`);
  return tool;
}

export function addStep(
  tidIn: unknown,
  titleIn: unknown,
  toolIn: unknown = "",
  argsIn: unknown = {},
  position?: unknown,
): Dict {
  const tid = String(tidIn ?? "");
  const task = editable(tid);
  const steps = task["steps"] as Dict[];
  if (steps.length >= MAX_STEPS) throw new Error(`步骤最多 ${MAX_STEPS} 个`);
  const title = String(titleIn ?? "").trim();
  if (!title) throw new Error("步骤标题不能为空");
  const tool = checkTool(toolIn);
  const idx = position === undefined || position === null
    ? steps.length
    : Math.max(0, Math.min(steps.length, intOr(position, 0)));
  const conn = db();
  conn.query("UPDATE task_steps SET idx=idx+1 WHERE task_id=? AND idx>=?").run(tid, idx);
  conn.query(
    "INSERT INTO task_steps (id,task_id,idx,title,tool,args,status,confirmed,"
    + "result,error,retry,started_at,finished_at) "
    + "VALUES (?,?,?,?,?,?, 'pending',0,'','',0,0,0)",
  ).run("p_" + randomBytes(6).toString("hex"), tid, idx, title, tool,
    JSON.stringify(argsIn ?? {}));
  publishTask(tid);
  return getTask(tid) as Dict;
}

export function updateStep(
  tidIn: unknown,
  stepIdIn: unknown,
  titleIn?: unknown,
  toolIn?: unknown,
  argsIn?: unknown,
): Dict {
  const tid = String(tidIn ?? "");
  const stepId = String(stepIdIn ?? "");
  const task = editable(tid);
  const step = (task["steps"] as Dict[]).find((s) => s["id"] === stepId);
  if (!step) throw new Error("找不到步骤");
  if (["done", "running"].includes(String(step["status"]))) {
    throw new Error("已完成 / 执行中的步骤不能修改");
  }
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (titleIn !== undefined && titleIn !== null) {
    const t = String(titleIn).trim();
    if (!t) throw new Error("步骤标题不能为空");
    sets.push("title=?");
    vals.push(t);
  }
  if (toolIn !== undefined && toolIn !== null) {
    sets.push("tool=?");
    vals.push(checkTool(toolIn));
    sets.push("confirmed=0");          // 换了工具要重新确认写操作
  }
  if (argsIn !== undefined && argsIn !== null) {
    sets.push("args=?");
    vals.push(JSON.stringify(argsIn ?? {}));
    sets.push("confirmed=0");
  }
  if (step["status"] === "failed") {
    sets.push("status='pending'", "error=''", "result=''",
      "retry=retry+1", "started_at=0", "finished_at=0");
  }
  if (!sets.length) return task;
  vals.push(stepId);
  db().query(`UPDATE task_steps SET ${sets.join(", ")} WHERE id=?`).run(...(vals as never[]));
  publishTask(tid);
  return getTask(tid) as Dict;
}

export function deleteStep(tidIn: unknown, stepIdIn: unknown): Dict {
  const tid = String(tidIn ?? "");
  const stepId = String(stepIdIn ?? "");
  const task = editable(tid);
  const steps = task["steps"] as Dict[];
  const step = steps.find((s) => s["id"] === stepId);
  if (!step) throw new Error("找不到步骤");
  if (["done", "running"].includes(String(step["status"]))) {
    throw new Error("已完成 / 执行中的步骤不能删除");
  }
  if (steps.length <= 1) throw new Error("至少保留一个步骤");
  const conn = db();
  conn.query("DELETE FROM task_steps WHERE id=? AND task_id=?").run(stepId, tid);
  renumber(tid);
  publishTask(tid);
  return getTask(tid) as Dict;
}

/** 上移 / 下移一个步骤（delta = -1 / +1）。 */
export function moveStep(tidIn: unknown, stepIdIn: unknown, delta: unknown): Dict {
  const tid = String(tidIn ?? "");
  const stepId = String(stepIdIn ?? "");
  const task = editable(tid);
  const steps = task["steps"] as Dict[];
  const i = steps.findIndex((s) => s["id"] === stepId);
  if (i < 0) throw new Error("找不到步骤");
  const j = i + (intOr(delta, 1) > 0 ? 1 : -1);
  if (j < 0 || j >= steps.length) return task;
  const a = steps[i];
  const b = steps[j];
  if (["done", "running"].includes(String(a["status"]))
    || ["done", "running"].includes(String(b["status"]))) {
    throw new Error("已完成 / 执行中的步骤不能移动");
  }
  const conn = db();
  conn.query("UPDATE task_steps SET idx=? WHERE id=?").run(num(b["idx"]), String(a["id"]));
  conn.query("UPDATE task_steps SET idx=? WHERE id=?").run(num(a["idx"]), String(b["id"]));
  publishTask(tid);
  return getTask(tid) as Dict;
}

/** 用户确认执行一个被拦下的写操作步骤。 */
export function confirmStep(tidIn: unknown, stepIdIn: unknown): Dict | null {
  const tid = String(tidIn ?? "");
  const stepId = String(stepIdIn ?? "");
  const task = getTask(tid);
  if (!task) return null;
  const step = (task["steps"] as Dict[]).find((s) => s["id"] === stepId);
  if (!step) return task;
  setStep(stepId, "pending", { confirmed: 1, error: "" });
  if (["paused", "failed"].includes(String(task["status"]))) return resumeTask(tid);
  return getTask(tid);
}

/** 手动完成一个步骤（没有绑定工具的步骤）。 */
export function completeStep(tidIn: unknown, stepIdIn: unknown): Dict | null {
  const tid = String(tidIn ?? "");
  const stepId = String(stepIdIn ?? "");
  const task = getTask(tid);
  if (!task) return null;
  const step = (task["steps"] as Dict[]).find((s) => s["id"] === stepId);
  if (!step) return task;
  setStep(stepId, "done", { finished_at: now(), result: "（用户标记完成）" });
  finishOrPause(tid);
  const out = getTask(tid);
  // 下一步如果是能用工具执行的，就自动接着跑；否则停在原地等用户继续勾。
  if (out && out["status"] === "paused") {
    const pending = (out["steps"] as Dict[]).find((s) => s["status"] === "pending");
    if (pending && pending["tool"]) return resumeTask(tid);
  }
  return out;
}

/** 进程重启后的收敛：running → paused，running 步骤 → pending。 */
export function recover(): void {
  const conn = db();
  conn.query("UPDATE tasks SET status='paused' WHERE status='running'").run();
  conn.query("UPDATE task_steps SET status='pending' WHERE status='running'").run();
  // 历史上删除任务时没有清产物，留下了一批指向不存在任务的记录
  conn.query(
    "DELETE FROM artifacts WHERE task_id<>'' AND task_id NOT IN (SELECT id FROM tasks)",
  ).run();
}

// ---------------------------------------------------------------- 执行

function finishOrPause(tid: string): void {
  const task = getTask(tid);
  if (!task) return;
  const wasDone = task["status"] === "done";
  const steps = task["steps"] as Dict[];
  let status: string;
  if (steps.some((s) => ["pending", "running", "blocked"].includes(String(s["status"])))) {
    status = "paused";
    setStatus(tid, status);
  } else if (steps.some((s) => s["status"] === "failed")) {
    status = "failed";
    setStatus(tid, status, (task["error"] as string) || "有步骤执行失败");
  } else {
    status = "done";
    setStatus(tid, status);
  }

  if (status === "done" && !wasDone) {
    // 自动执行跑完也要生成下一次；手动 completeTask 走的是另一条路径
    try {
      spawnRepeat(task);
    } catch (e) {
      console.log(`[任务] 生成重复任务失败：${(e as Error).message}`);
    }
  }

  if (status === "done") {
    // 完成任务写进长期记忆，之后可以直接用 memory.search 找回来
    try {
      const sid = String(task["session_id"] ?? "");
      const summary = `任务《${task["title"]}》已完成：`
        + steps.map((s) => String(s["title"] ?? "")).join(" → ");
      rememberMemory(summary, {
        type: "task",
        importance: 0.45,
        scope: sid ? "session:" + sid : "global",
        source: "task",
        sourceId: tid,
      });
    } catch (e) {
      console.log(`[任务] 写入记忆失败：${(e as Error).message}`);
    }
  }
  if (status === "done" || status === "failed") {
    // 动态导入避免与 workflow.ts（它静态依赖本模块）形成初始化环
    const payload = { task_id: tid, title: task["title"], status };
    void import("./workflow.ts")
      .then((m) => m.emit("task.done", payload))
      .catch((e) => console.log(`[任务] 触发工作流失败：${(e as Error).message}`));
  }
  publishTask(tid);
}

async function run(tid: string): Promise<void> {
  await SEM.acquire();
  try {
    for (;;) {
      const task = getTask(tid);
      if (!task || ["canceled", "done", "failed"].includes(String(task["status"]))) return;
      const ctl = control(tid);
      if (ctl.cancel) {
        setStatus(tid, "canceled");
        publishTask(tid);
        return;
      }
      if (ctl.pause) {
        setStatus(tid, "paused");
        publishTask(tid);
        return;
      }

      const steps = task["steps"] as Dict[];
      const step = steps.find((s) => s["status"] === "pending");
      if (!step) {
        finishOrPause(tid);
        return;
      }

      // 没有绑定工具 = 需要用户自己完成的步骤
      if (!step["tool"]) {
        setStatus(tid, "paused");
        publishTask(tid);
        return;
      }

      const cap = getCapability(step["tool"]);
      if (!cap) {
        setStep(String(step["id"]), "failed", {
          error: `未知工具：${String(step["tool"])}`, finished_at: now(),
        });
        setStatus(tid, "failed", `未知工具：${String(step["tool"])}`);
        publishTask(tid);
        return;
      }

      // 写操作必须由用户点过「确认执行」
      if (cap.permission === "write" && !step["confirmed"]) {
        setStep(String(step["id"]), "blocked");
        setStatus(tid, "paused");
        publishTask(tid);
        return;
      }

      setStep(String(step["id"]), "running", { started_at: now() });
      publishTask(tid);
      const [text] = await invokeCapability(
        step["tool"], renderArgs(step["args"] ?? {}, task),
        { session_id: task["session_id"] ?? "", task_id: tid, source: "task" },
      );
      const ok = !text.replace(/^\s+/, "").startsWith("❌");
      setStep(String(step["id"]), ok ? "done" : "failed", {
        result: text.slice(0, 4000),
        error: ok ? "" : text.slice(0, 1000),
        finished_at: now(),
      });
      if (ok && WRITE_TOOLS.has(String(step["tool"]))) addArtifact(tid, step);
      publishTask(tid);
      if (!ok) {
        setStatus(tid, "failed", text.slice(0, 1000));
        publishTask(tid);
        return;
      }
    }
  } catch (e) {
    setStatus(tid, "failed", `任务执行异常：${(e as Error).message}`);
    publishTask(tid);
  } finally {
    SEM.release();
  }
}

// ---------------------------------------------------------------- 能力

capability(
  "task.create",
  "创建一个可执行任务；有截止时间时传 due_at，系统会同步一条截止日程并提前提醒",
  {
    title: "str", steps: "list", auto_start: "bool?", intent: "str?",
    due_at: "str?", remind_before: "int?", priority: "int?", tags: "str?",
  },
  { permission: "write" },
)((args, ctx) => {
  let steps: unknown[] = Array.isArray(args["steps"]) ? (args["steps"] as unknown[]) : [];
  if (typeof args["steps"] === "string") {
    steps = String(args["steps"]).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  }
  const task = createTask(args["title"], steps, {
    session_id: ctx["session_id"] ?? "",
    scene: args["scene"] ?? "general",
    intent: args["intent"] ?? "",
    due_at: args["due_at"],
    remind_before: args["remind_before"],
    priority: args["priority"] ?? 0,
    tags: args["tags"] ?? "",
  });
  let started = false;
  if (args["auto_start"] === undefined || args["auto_start"]) {
    startTask(task["id"]);
    started = true;
  }
  const lines = [`已创建任务 ${task["id"]}：${task["title"]}（${(task["steps"] as unknown[]).length} 步）`];
  (task["steps"] as Dict[]).forEach((s, i) => {
    lines.push(`${i + 1}. ${s["title"]}${s["tool"] ? `  [${s["tool"]}]` : ""}`);
  });
  const meta = (task["meta"] as Dict) ?? {};
  if (meta["due_at"]) {
    lines.push(`已同步截止日程：${fmtTime(meta["due_at"])}`
      + `（提前 ${Math.trunc(num(meta["remind_before"]) / 60)} 分钟提醒）。`);
  }
  lines.push(`已在工作台${started ? "启动" : "保存"}。`);
  return lines.join("\n");
});

capability(
  "task.list",
  "列出任务及其进度",
  { status: "str?" },
)((args) => {
  const items = listTasks({ status: args["status"] ?? "", limit: 30 });
  if (!items.length) return "当前没有任务。";
  const lines = [`共 ${items.length} 个任务：`];
  for (const t of items) {
    const prog = t["progress"] as Dict;
    lines.push(`- ${t["id"]}  ${t["title"]}  [${t["status"]}]  ${prog["done"]}/${prog["total"]}`);
  }
  return lines.join("\n");
});

capability(
  "task.get",
  "查看某个任务的步骤状态",
  { id: "str" },
)((args) => {
  const t = getTask(args["id"]);
  if (!t) return `❌ 找不到任务：${String(args["id"] ?? "")}`;
  const lines = [`${t["title"]}（${t["status"]}）`];
  (t["steps"] as Dict[]).forEach((s, i) => {
    lines.push(`${i + 1}. [${s["status"]}] ${s["title"]}`
      + (s["result"] ? "  → " + String(s["result"]).slice(0, 120) : ""));
  });
  return lines.join("\n");
});
