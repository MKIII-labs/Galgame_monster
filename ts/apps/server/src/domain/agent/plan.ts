/**
 * 执行计划（活文档）：对齐 app/agent/plan.py 的 normalize_plan / apply_plan_patch /
 * plan_brief，以及 chat_accept.py 的 _plan_result_text / _plan_sse。
 *
 * 只做纯状态变换，不碰 SSE / 落库；调用方决定何时发 plan 事件、写进哪条消息。
 */
import { clear as clearStatus, mark as markStatus } from "../sessionStatus.ts";
import { isDict } from "@gm/shared/util";
type Dict = Record<string, unknown>;
export const PLAN_MAX_STEPS = 24;
const PLAN_MAX_MILESTONES = 6;
export const PLAN_MAX_TEXT = 120;
export const PLAN_MAX_VERIFY = 200;
const PLAN_MAX_RETRO = 600;
const PLAN_MAX_ACCEPT = 6;
const PLAN_LOG_MAX = 20;
const PLAN_STATUSES = ["pending", "doing", "done", "blocked"];
function str(v: unknown): string {
  return v == null ? "" : String(v);
}
function planTxt(v: unknown, limit = PLAN_MAX_TEXT): string {
  const t = str(v).trim();
  return t.length > limit ? t.slice(0, limit) + "…" : t;
}
function planStatus(v: unknown): string {
  const s = str(v || "pending").trim().toLowerCase();
  return PLAN_STATUSES.includes(s) ? s : "pending";
}
function planToken(raw: unknown, fallback: string, limit = 16): string {
  const s = str(raw).replace(/[^A-Za-z0-9_-]/g, "").slice(0, limit);
  return s || fallback;
}
function splitList(v: string): string[] {
  return v.split(/[,，;；\s]+/).filter(Boolean);
}
function planDeps(v: unknown): string[] {
  let items: unknown[] = [];
  if (typeof v === "string") items = splitList(v);
  else if (Array.isArray(v)) items = v;
  else return [];
  const out: string[] = [];
  for (const x of items.slice(0, 8)) {
    const s = str(x).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}
function planAccept(v: unknown): string[] {
  let items: unknown[] = [];
  if (typeof v === "string") items = splitList(v);
  else if (Array.isArray(v)) items = v;
  else return [];
  const out: string[] = [];
  for (const x of items.slice(0, PLAN_MAX_ACCEPT)) {
    const s = str(x).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}
function planDoneWhen(v: unknown): string[] {
  const items = typeof v === "string" ? [v] : Array.isArray(v) ? v : [];
  const out: string[] = [];
  for (const x of items.slice(0, 8)) {
    const t = planTxt(x, PLAN_MAX_VERIFY);
    if (t) out.push(t);
  }
  return out;
}
/** 复盘统一成「实际结果 / 与计划的偏差 / 可复用经验」三段文本。 */
function planRetro(v: unknown, base: unknown): string {
  const raw = v !== null && v !== undefined && v !== "" ? v : base;
  if (isDict(raw)) return formatRetroDict(raw);
  return planTxt(raw, PLAN_MAX_RETRO);
}
function formatRetroDict(obj: Dict): string {
  const spec: Array<[string, string[]]> = [["实际结果", ["实际结果", "结果"]], ["与计划的偏差", ["与计划的偏差", "与计划偏差", "偏差"]],
    ["可复用经验", ["可复用经验", "经验"]], ];
  const lines: string[] = [];
  for (const [label, names] of spec) {
    let val = "";
    for (const name of names) {
      val = str(obj[name]).trim();
      if (val) break;
    }
    if (val) lines.push(`${label}：${val}`);
  }
  if (!lines.length) return planTxt(str(obj), PLAN_MAX_RETRO);
  return planTxt(lines.join("\n"), PLAN_MAX_RETRO);
}
function planLog(baseLog: unknown, extra: unknown): Dict {
  const out: Dict = { decisions: [], discoveries: [] };
  const push = (kind: string, at: unknown, text: string): void => {
    if (!text) return;
    (out[kind] as Dict[]).push({ at: Math.trunc(Number(at) || 0), text: planTxt(text, PLAN_MAX_VERIFY) });
  };
  if (isDict(baseLog)) {
    for (const k of ["decisions", "discoveries"]) {
      for (const it of ((baseLog[k] as unknown[]) ?? []).slice(-PLAN_LOG_MAX)) {
        if (isDict(it) && it["text"]) push(k, it["at"], str(it["text"]));
      }
    }
  }
  let items: unknown[] = [];
  if (Array.isArray(extra)) items = extra;
  else if (isDict(extra)) {
    items = Object.entries(extra).filter(([, v]) => typeof v === "string")
      .map(([k, v]) => ({ kind: k, text: v }));
  }
  for (const it of items) {
    if (!isDict(it)) continue;
    let kind = str(it["kind"] || "decision").trim().toLowerCase();
    if (kind === "decision" || kind === "decisions") kind = "decision";
    else if (kind === "discovery" || kind === "discoveries") kind = "discovery";
    else kind = "decision";
    const text = planTxt(it["text"] || it["note"], PLAN_MAX_VERIFY);
    if (text) push(kind === "decision" ? "decisions" : "discoveries", Date.now() / 1000, text);
  }
  for (const k of ["decisions", "discoveries"]) {
    out[k] = (out[k] as Dict[]).slice(-PLAN_LOG_MAX);
  }
  return out;
}
/** 把模型给的 plan 参数收敛成计划对象；返回 [plan, err]。 */
export function normalizePlan(argsIn: unknown, baseIn?: unknown): [Dict | null, string] {
  const args = isDict(argsIn) ? argsIn : {};
  const base = isDict(baseIn) ? baseIn : {};
  let stepsIn: unknown = args["steps"];
  const milestonesIn = args["milestones"];
  if (isDict(stepsIn)) stepsIn = [stepsIn];
  const hasMs = Array.isArray(milestonesIn) && milestonesIn.length > 0;
  if (!hasMs && !stepsIn) {
    return [null, "缺少 steps 或 milestones：简单任务给 1–8 步，"
      + `大型任务给 2–${PLAN_MAX_MILESTONES} 个里程碑（每个 2–6 步）。`];
  }
  const milestones: Dict[] = [];
  const flat: Dict[] = [];
  if (hasMs) {
    for (const m of (milestonesIn as unknown[]).slice(0, PLAN_MAX_MILESTONES)) {
      if (!isDict(m)) continue;
      const title = planTxt(m["title"] || m["text"]);
      if (!title) continue;
      let mid = planToken(m["id"], `M${milestones.length + 1}`, 12);
      if (milestones.some((x) => x["id"] === mid)) mid = `M${milestones.length + 1}`;
      milestones.push({ id: mid, title, done_when: planTxt(m["done_when"], PLAN_MAX_VERIFY) });
      const mSteps = (m["steps"] as unknown[]) ?? [];
      mSteps.forEach((stRaw, i) => {
        const st = typeof stRaw === "string" ? { text: stRaw } : stRaw;
        if (!isDict(st)) return;
        const text = planTxt(st["text"] || st["title"]);
        if (!text) return;
        flat.push({
          id: planToken(st["id"], `${mid}S${i + 1}`),
          text, status: planStatus(st["status"]), milestone: mid,
          verify: planTxt(st["verify"] || st["check"], PLAN_MAX_VERIFY), deps: planDeps(st["deps"]),
          ref: planTxt(st["ref"], 80), accept: planAccept(st["accept"]),
        });
      });
    }
  }
  const steps = Array.isArray(stepsIn) ? stepsIn : [];
  steps.forEach((stRaw, i) => {
    const st = typeof stRaw === "string" ? { text: stRaw } : stRaw;
    if (!isDict(st)) return;
    const text = planTxt(st["text"] || st["title"] || st["step"]);
    if (!text) return;
    let mid = str(st["milestone"]).trim();
    if (!mid && milestones.length === 1) mid = str(milestones[0]["id"]);
    flat.push({
      id: planToken(st["id"], `S${i + 1}`),
      text, status: planStatus(st["status"]), milestone: mid, verify: planTxt(st["verify"] || st["check"], PLAN_MAX_VERIFY),
      deps: planDeps(st["deps"]), ref: planTxt(st["ref"], 80), accept: planAccept(st["accept"]),
    });
  });
  if (!flat.length) return [null, "steps / milestones 里没有可用的步骤文本。"];
  const trimmed = flat.slice(0, PLAN_MAX_STEPS);
  const seen = new Set<string>();
  trimmed.forEach((s, i) => {
    if (seen.has(str(s["id"]))) s["id"] = `S${i + 1}`;
    seen.add(str(s["id"]));
  });
  const mids = new Set(milestones.map((m) => str(m["id"])));
  for (const s of trimmed) {
    if (s["milestone"] && !mids.has(str(s["milestone"]))) {
      s["milestone"] = milestones.length === 1 ? str(milestones[0]["id"]) : "";
    }
  }
  const revision = (Number.parseInt(str(base["revision"] || 0), 10) || 0) + 1;
  const locked = ((base["done_when_locked"] as unknown[]) ?? []).map((x) => String(x)).filter((x) => x.trim()).slice(0, 8);
  const nextDw = planDoneWhen(args["done_when"] || base["done_when"]);
  // update_plan 整份重写也必须守住「用户已确认的完成判据不可删除」；
  // 以前只有 plan_patch 校验，模型改用 update_plan 就能静默换掉验收标准。
  if (locked.length) {
    const keep = new Set(nextDw.map((x) => String(x).trim()));
    const removed = locked.filter((x) => !keep.has(String(x).trim()));
    if (removed.length) {
      return [null, "不能删除用户已确认的完成判据：" + removed.slice(0, 3).join("、")
        + "。确需调整请先向用户确认（或用 plan_patch 说明原因）。"];
    }
  }
  return [{
    goal: planTxt(args["goal"] || base["goal"], 200), done_when: nextDw,
    done_when_locked: locked.filter((x) => nextDw.some((y) => String(y).trim() === String(x).trim())),
    done_when_rev: ((base["done_when_rev"] as unknown[]) ?? [])
      .filter((x): x is Dict => isDict(x)).slice(-10).map((x) => ({ ...x })), revision, milestones, steps: trimmed,
    log: planLog(base["log"], args["log"]), retro: planRetro(args["retro"], base["retro"]),
    note: planTxt(args["note"], PLAN_MAX_TEXT),
  }, ""];
}
/** 在不重发整份计划的前提下改计划；返回 [plan, err, summary]。 */
export function applyPlanPatch(planIn: unknown, argsIn: unknown): [Dict | null, string, string] {
  if (!isDict(planIn) || !Array.isArray(planIn["steps"]) || !planIn["steps"].length) {
    return [null, "还没有计划：先调用 update_plan 建立计划，再用 plan_patch 调整。", ""];
  }
  const plan = planIn;
  const args = isDict(argsIn) ? argsIn : {};
  const reason = planTxt(args["reason"], PLAN_MAX_VERIFY);
  const oldDw = ((plan["done_when"] as unknown[]) ?? []).map(String).filter((x) => x.trim());
  const locked = ((plan["done_when_locked"] as unknown[]) ?? []).map(String).filter((x) => x.trim());
  const newDw = args["done_when"];
  if (Array.isArray(newDw)) {
    const keep = new Set(newDw.map((x) => String(x).trim()).filter(Boolean));
    const removed = locked.filter((x) => !keep.has(x));
    if (removed.length) {
      return [null, "不能删除用户已确认的完成判据：" + removed.slice(0, 3).join("、")
        + "。确需调整请先向用户确认。", ""];
    }
  }
  let milestones = ((plan["milestones"] as unknown[]) ?? []).filter((m): m is Dict => isDict(m)).map((m) => ({ ...m }));
  const mids = new Set(milestones.map((m) => str(m["id"])));
  let steps = ((plan["steps"] as unknown[]) ?? []).filter((s): s is Dict => isDict(s)).map((s) => ({ ...s }));
  const byId = new Map<string, Dict>(steps.map((s) => [str(s["id"]), s]));
  let changed = 0;
  for (const mRaw of (args["add_milestones"] as unknown[]) ?? []) {
    if (!isDict(mRaw)) continue;
    const title = planTxt(mRaw["title"]);
    if (!title) continue;
    let mid = planToken(mRaw["id"], `M${milestones.length + 1}`, 12);
    if (mids.has(mid)) mid = `M${milestones.length + 1}`;
    milestones.push({ id: mid, title, done_when: planTxt(mRaw["done_when"], PLAN_MAX_VERIFY) });
    mids.add(mid);
    changed += 1;
    const ms = (mRaw["steps"] as unknown[]) ?? [];
    ms.forEach((stRaw, i) => {
      if (!isDict(stRaw)) return;
      const text = planTxt(stRaw["text"]);
      if (!text) return;
      let sid = planToken(stRaw["id"], `${mid}S${i + 1}`);
      if (byId.has(sid)) sid = `${mid}S${i + 1}`;
      const item: Dict = {
        id: sid, text, status: planStatus(stRaw["status"]), milestone: mid,
        verify: planTxt(stRaw["verify"], PLAN_MAX_VERIFY), deps: planDeps(stRaw["deps"]), ref: planTxt(stRaw["ref"], 80),
        accept: planAccept(stRaw["accept"]),
      };
      steps.push(item);
      byId.set(sid, item);
      changed += 1;
    });
  }
  let defaultMid = "";
  const doing = steps.find((s) => s["status"] === "doing");
  if (doing) defaultMid = str(doing["milestone"]);
  if (!defaultMid && milestones.length) defaultMid = str(milestones[0]["id"]);
  for (const stRaw of (args["add_steps"] as unknown[]) ?? []) {
    if (!isDict(stRaw)) continue;
    const text = planTxt(stRaw["text"]);
    if (!text) continue;
    let mid = str(stRaw["milestone"] || defaultMid);
    if (mid && !mids.has(mid)) mid = defaultMid;
    let sid = `S${steps.length + 1}`;
    while (byId.has(sid)) sid += "x";
    const item: Dict = {
      id: sid, text, status: planStatus(stRaw["status"]), milestone: mid, verify: planTxt(stRaw["verify"], PLAN_MAX_VERIFY),
      deps: planDeps(stRaw["deps"]), ref: planTxt(stRaw["ref"], 80), accept: planAccept(stRaw["accept"]),
    };
    steps.push(item);
    byId.set(sid, item);
    changed += 1;
  }
  for (const uRaw of (args["update_steps"] as unknown[]) ?? []) {
    if (!isDict(uRaw)) continue;
    const item = byId.get(str(uRaw["id"]).trim());
    if (!item) continue;
    if ("text" in uRaw) item["text"] = planTxt(uRaw["text"]) || item["text"];
    if ("status" in uRaw) item["status"] = planStatus(uRaw["status"]);
    if ("verify" in uRaw) item["verify"] = planTxt(uRaw["verify"], PLAN_MAX_VERIFY);
    if ("milestone" in uRaw) {
      const mid = str(uRaw["milestone"]);
      item["milestone"] = !mid || mids.has(mid) ? mid : (item["milestone"] ?? "");
    }
    if ("deps" in uRaw) item["deps"] = planDeps(uRaw["deps"]);
    if ("ref" in uRaw) item["ref"] = planTxt(uRaw["ref"], 80);
    if ("accept" in uRaw) item["accept"] = planAccept(uRaw["accept"]);
    changed += 1;
  }
  const drop = new Set(((args["remove_steps"] as unknown[]) ?? []).map((x) => str(x)).filter((x) => x.trim()));
  if (drop.size) {
    steps = steps.filter((s) => !drop.has(str(s["id"])));
    changed += drop.size;
  }
  if (!changed && !args["log"] && !args["reason"] && !args["goal"] && !args["done_when"] && !args["retro"]) {
    return [null, "plan_patch 没有可执行的改动：给 add_steps / update_steps / remove_steps / log / retro / reason 之一。", ""];
  }
  const [newp, err] = normalizePlan({
    goal: args["goal"] || plan["goal"] || "", done_when: args["done_when"] || plan["done_when"] || [], milestones, steps,
    log: args["log"] || [], retro: args["retro"] || plan["retro"] || "", note: args["note"] || plan["note"] || "",
  }, plan);
  if (err || !newp) return [null, err, ""];
  if (Array.isArray(newDw) && JSON.stringify(newp["done_when"]) !== JSON.stringify(oldDw)) {
    const rev = ((plan["done_when_rev"] as unknown[]) ?? [])
      .filter((x): x is Dict => isDict(x)).slice(-9).map((x) => ({ ...x }));
    rev.push({
      at: Math.trunc(Date.now() / 1000), old: oldDw, new: [...((newp["done_when"] as unknown[]) ?? [])],
      reason: reason || "调整完成判据",
    });
    newp["done_when_rev"] = rev;
  }
  const keep = new Set(((newp["done_when"] as unknown[]) ?? []).map((x) => String(x).trim()));
  newp["done_when_locked"] = locked.filter((x) => keep.has(x));
  if (reason) {
    const log = newp["log"] as Dict;
    log["decisions"] = ([...((log["decisions"] as Dict[]) ?? []),
      { at: Math.trunc(Date.now() / 1000), text: reason }]).slice(-PLAN_LOG_MAX);
  }
  let summary = `已更新计划 v${newp["revision"] || 1}：`
    + `${((newp["milestones"] as unknown[]) ?? []).length} 个里程碑 / `
    + `${((newp["steps"] as unknown[]) ?? []).length} 步`;
  if (Array.isArray(newDw) && JSON.stringify(newp["done_when"]) !== JSON.stringify(oldDw)) summary += "（完成判据已修订）";
  if (reason) summary += "；变更原因：" + reason;
  return [newp, "", summary];
}
/** 给模型看的一行计划摘要（贴在本轮工具结果末尾）。 */
export function planBrief(planIn: unknown): string {
  const plan = isDict(planIn) ? planIn : {};
  const steps = ((plan["steps"] as unknown[]) ?? []).filter((s): s is Dict => isDict(s),);
  if (!steps.length) return "";
  const done = steps.filter((s) => s["status"] === "done").length;
  const doing = str((steps.find((s) => s["status"] === "doing") ?? {})["text"]);
  const todo = steps.filter((s) => !["done", "blocked"].includes(str(s["status"]))).map((s) => str(s["text"]));
  const blocked = steps.filter((s) => s["status"] === "blocked").map((s) => str(s["text"]));
  let out = `【当前计划】${done}/${steps.length}`;
  const rev = Number.parseInt(str(plan["revision"] || 1), 10) || 1;
  if (rev > 1) out += ` v${rev}`;
  if (done + blocked.length >= steps.length) {
    return out + (blocked.length ? ` · 有 ${blocked.length} 步受阻` : " · 已全部完成");
  }
  if (doing) out += " · 正在：" + doing;
  else if (todo.length) out += " · 下一步：" + todo[0];
  if (todo.length > 1) out += ` · 还剩 ${todo.length} 步`;
  return out;
}
/** 工具结果里的计划清单（带 id / 里程碑 / 验收）。 */
export function planResultText(planIn: unknown): string {
  const plan = isDict(planIn) ? planIn : {};
  const steps = ((plan["steps"] as unknown[]) ?? []).filter((s): s is Dict => isDict(s));
  const mss = ((plan["milestones"] as unknown[]) ?? []).filter((m): m is Dict => isDict(m));
  const mark: Dict = { done: "[x]", doing: "[>]", pending: "[ ]", blocked: "[!]" };
  const lines: string[] = [];
  const goal = str(plan["goal"]).trim();
  if (goal) lines.push("目标：" + goal);
  const dw = (plan["done_when"] as unknown[]) ?? [];
  if (dw.length) lines.push("完成判据：" + dw.map(String).join("；"));
  const used = new Set<Dict>();
  const stepLine = (s: Dict): string => {
    const accept = ((s["accept"] as unknown[]) ?? []).map(String);
    return `${str(s["id"])} ${str(mark[str(s["status"])] ?? "[ ]")} ${str(s["text"])}`
      + (s["verify"] ? "  ↳ 验证：" + str(s["verify"]) : "")
      + (s["ref"] ? "  ↗ " + str(s["ref"]) : "")
      + (accept.length ? "  ⚑ " + accept.join(",") : "");
  };
  for (const m of mss) {
    const mid = str(m["id"]);
    lines.push(`${mid} ${str(m["title"])}`
      + (m["done_when"] ? `（验收：${str(m["done_when"])}）` : ""));
    for (const s of steps) {
      if (str(s["milestone"]) !== mid) continue;
      used.add(s);
      lines.push("  " + stepLine(s));
    }
  }
  for (const s of steps) {
    if (used.has(s)) continue;
    lines.push(stepLine(s));
  }
  const retro = str(plan["retro"]).trim();
  if (retro) lines.push("复盘：" + retro);
  return lines.join("\n");
}
/** 计划卡 SSE 事件。 */
export function planSse(planIn: unknown): Dict {
  const plan = isDict(planIn) ? planIn : {};
  return {
    type: "plan", steps: plan["steps"] ?? [], milestones: plan["milestones"] ?? [], goal: plan["goal"] ?? "",
    done_when: plan["done_when"] ?? [], revision: plan["revision"] ?? 1, log: plan["log"] ?? {}, retro: plan["retro"] ?? "",
    note: plan["note"] ?? "",
  };
}
/** 第一批写 / 多工具调用前是否必须先建计划（纯函数）。 */
export function needsPlanGate(calls: unknown[], agentOn: boolean): boolean {
  const names = calls.map((c) => (isDict(c) ? str(c["tool"]).trim() : ""))
    .filter(Boolean);
  if (!names.length || names.includes("update_plan") || names.includes("plan_patch")) return false;
  if (names.some((n) => ["write_file", "edit_file", "make_dir", "move_file", "copy_file", "delete_file"].includes(n))) {
    return true;
  }
  return agentOn && names.length >= 2;
}
export const MSG_PLAN_FIRST = "（系统）这次需要动手（改文件 / 跑命令 / 多步处理），但还没有执行计划。"
  + "请先调用 update_plan：简单任务给 1–8 步；大型任务给 2–6 个里程碑"
  + "（每个 2–6 步，每步写清「目标 + verify」）。第一件要做的事标成 doing、"
  + "其余 pending；然后再继续调用其他工具。"
  + "确实只有一步的小改动，也先建成单步计划再动手。";
// ---------------- 计划审批（等你批准计划） ----------------
export const PLAN_REVIEW_TIMEOUT = 1800;
export const PLAN_REVIEW_ACTIONS = ["approve", "comment", "edit"];
interface PlanReview {
  sid: string;
  plan: Dict;
  action: string;
  comment: string;
  steps: unknown[] | null;
  resolved: boolean;
  ts: number;
}
const PLAN_REVIEWS = new Map<string, PlanReview>();
function planNotice(plan: unknown): string {
  const p = isDict(plan) ? plan : {};
  let t = str(p["goal"]).trim();
  if (!t) {
    const ms = Array.isArray(p["milestones"]) ? (p["milestones"] as unknown[]) : [];
    if (ms.length && isDict(ms[0])) t = str((ms[0] as Dict)["title"]).trim();
  }
  return t ? "计划：" + t : "计划待批准";
}
function randomHex(n: number): string {
  const bytes = new Uint8Array(Math.ceil(n / 2));
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("hex").slice(0, n);
}
/** 登记一次「等你批准计划」，返回 rid。侧栏会显示「待批准」。 */
export function newPlanReview(sid: string, plan: unknown): string {
  const rid = "pr_" + randomHex(10);
  PLAN_REVIEWS.set(rid, {
    sid, plan: isDict(plan) ? plan : {}, action: "", comment: "", steps: null, resolved: false, ts: Date.now() / 1000,
  });
  markStatus(sid, "approval", planNotice(plan));
  return rid;
}
/** 前端回传审批结果。同一条记录只接受第一次回答。 */
export function resolvePlanReview(rid: string, actionIn: unknown, comment = "", steps: unknown[] | null = null,): boolean {
  const a = str(actionIn).trim().toLowerCase();
  if (!PLAN_REVIEW_ACTIONS.includes(a)) return false;
  const item = PLAN_REVIEWS.get(rid);
  if (!item || item.resolved) return false;
  item.action = a;
  item.comment = str(comment).trim().slice(0, 4000);
  item.steps = Array.isArray(steps) ? steps : null;
  item.resolved = true;
  return true;
}
/** 阻塞直到用户回答 / 超时 / 停止。返回结果或 null。 */
export async function waitPlanReview(rid: string, timeout = PLAN_REVIEW_TIMEOUT, stop?: { isSet(): boolean } | null,
): Promise<Dict | null> {
  const item = PLAN_REVIEWS.get(rid);
  if (!item) return null;
  const deadline = Date.now() / 1000 + Math.max(0.05, Number(timeout) || PLAN_REVIEW_TIMEOUT);
  while (Date.now() / 1000 < deadline) {
    if (item.resolved) break;
    if (stop?.isSet()) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  PLAN_REVIEWS.delete(rid);
  clearStatus(item.sid, "approval");
  if (!item.resolved || !item.action) return null;
  return { action: item.action, comment: item.comment, steps: item.steps };
}
/** 仍在等用户批准的计划（断线 / 刷新后重建计划审批卡用）。 */
export function pendingPlanReviews(sid?: unknown): Dict[] {
  const want = str(sid).trim();
  const rows: Dict[] = [];
  for (const [rid, item] of PLAN_REVIEWS) {
    if (item.resolved) continue;
    if (want && item.sid !== want) continue;
    rows.push({
      kind: "plan_review", sid: item.sid, rid, plan: item.plan, at: item.ts,
    });
  }
  rows.sort((a, b) => Number(a["at"] ?? 0) - Number(b["at"] ?? 0));
  return rows;
}
