/** 工作台接口：模板 / 专注 / 统计 / 快速添加 / 任务 / 产物 / 能力 / AI 助手。 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { cleanSandbox } from "../domain/agent.ts";
import { createQuickEvent, listEvents } from "../domain/calendar.ts";
import { capIds, getCapability } from "../domain/capabilities.ts";
import { getApiConf } from "../domain/config.ts";
import { jsonResponse } from "../http.ts";
import { quickChat } from "../domain/llm/quick.ts";
import { findSession, loadSessions } from "../domain/sessions.ts";
import {
  addFocus, deleteTemplate, getTemplate, listFocus, listTemplates,
  saveTemplate, workSummary,
} from "../domain/workExtras.ts";
import {
  addStep, completeStep, completeTask, confirmStep, countTasks, createTask,
  deleteArtifact, deleteStep, deleteTask, getArtifact, getTask, listArtifacts,
  listTasks, moveStep, pauseTask, reopenTask, reorderTasks, resumeTask,
  retryTask, startTask, updateStep, updateTask, cancelTask,
} from "../domain/taskEngine.ts";
import { route } from "../router.ts";

type Dict = Record<string, unknown>;

const TEXT_EXT = new Set([".txt", ".md", ".markdown", ".json", ".csv", ".tsv", ".log",
  ".py", ".js", ".ts", ".css", ".html", ".htm", ".xml", ".yaml",
  ".yml", ".ini", ".toml", ".bat", ".ps1", ".sh", ".sql"]);
const IMG_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]);
const IMG_MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml",
};
const PREVIEW_MAX = 256 * 1024;
const IMAGE_MAX = 5 * 1024 * 1024;

function bad(h: { req: Request }, msg: string, code = 400) {
  return jsonResponse({ ok: false, error: msg }, code, h.req);
}

function intOr(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

route("/api/work/quick_add")(async (h) => {
  const body = await h.body();
  try {
    const ev = createQuickEvent(body["text"]);
    return jsonResponse({ ok: true, event: ev }, 200, h.req);
  } catch (err) {
    return bad(h, (err as Error).message);
  }
});

route("/api/work/templates")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "list").trim();
  if (op === "list") {
    return jsonResponse({ ok: true, templates: listTemplates() }, 200, h.req);
  }
  if (op === "save") {
    try {
      const tpl = saveTemplate({
        name: body["name"],
        title: body["title"],
        steps: body["steps"] ?? [],
        tags: body["tags"] ?? "",
        priority: body["priority"] ?? 0,
        estimate_min: body["estimate_min"] ?? 0,
        tid: body["id"] ?? "",
      });
      return jsonResponse({ ok: true, template: tpl }, 200, h.req);
    } catch (err) {
      return bad(h, (err as Error).message);
    }
  }
  if (op === "delete") {
    return jsonResponse({ ok: deleteTemplate(body["id"]) }, 200, h.req);
  }
  return bad(h, `未知操作：${op}`);
});

route("/api/work/focus")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "list").trim();
  if (op === "list") {
    return jsonResponse({
      ok: true,
      sessions: listFocus(
        Number(body["start_at"] ?? 0) || 0,
        Number(body["end_at"] ?? 0) || 0,
        Number(body["limit"] ?? 200) || 200,
      ),
    }, 200, h.req);
  }
  if (op === "add") {
    try {
      const item = addFocus({
        task_id: body["task_id"] ?? "",
        title: body["title"] ?? "",
        start_at: body["start_at"] ?? 0,
        end_at: body["end_at"] ?? 0,
        minutes: body["minutes"] ?? 0,
        kind: body["kind"] ?? "focus",
      });
      return jsonResponse({ ok: true, session: item }, 200, h.req);
    } catch (err) {
      return bad(h, (err as Error).message);
    }
  }
  return bad(h, `未知操作：${op}`);
});

route("/api/work/stats")(async (h) => {
  const body = await h.body();
  return jsonResponse(
    { ok: true, stats: workSummary(body["days"] ?? 7) },
    200,
    h.req,
  );
});

// ---------------------------------------------------------------- AI 工作助手
// 只做「建议」：计划 / 任务拆解 / 复盘都返回结构化结果，写不写由前端等用户确认。
// 模型不可用时返回本地规则兜底（ai=false），保证工作台基础功能不受影响。

const OPEN_STATES = new Set(["pending", "running", "paused", "failed"]);

function dayRange(days = 1): [number, number] {
  const d = new Date();
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000;
  return [start, start + Math.max(1, intOr(days, 1)) * 86400];
}

/** 对齐 Python 的 %H:%M / %m-%d %H:%M；空值返回空串。 */
function fmtTs(ts: unknown, withDate = false): string {
  const n = num(ts);
  if (!n) return "";
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return "";
  const p = (x: number) => String(x).padStart(2, "0");
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return withDate ? `${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}` : time;
}

/** 尽量把模型输出的 JSON 解出来（容忍前后杂质与尾逗号）。 */
function loadsLoose(raw: unknown): unknown {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    /* 继续尝试截取 */
  }
  const i = text.indexOf("{");
  const j = text.lastIndexOf("}");
  if (i >= 0 && j > i) {
    const frag = text.slice(i, j + 1);
    for (const cand of [frag, frag.replace(/,\s*([}\]])/g, "$1")]) {
      try {
        return JSON.parse(cand) as unknown;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function cfgOrNull(): [string, string, string] | null {
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  return apiKey ? [apiKey, apiUrl, apiModel] : null;
}

/** 调用当前聊天模型并解析 JSON。返回 [data, error]。 */
async function assistJson(prompt: string, maxTokens = 900): Promise<[Dict | null, string]> {
  const conf = cfgOrNull();
  if (!conf) return [null, "未配置聊天 API 密钥"];
  const [apiKey, apiUrl, apiModel] = conf;
  let raw = "";
  try {
    raw = await quickChat({
      apiKey, apiUrl, apiModel,
      messages: [
        { role: "system", content: "你是个人工作助理。只输出 JSON，不要解释，不要 Markdown 围栏。" },
        { role: "user", content: prompt },
      ],
      maxTokens, source: "work", temperature: 0.3, useCache: false,
    });
  } catch (e) {
    return [null, "调用失败：" + ((e as Error).message ?? e)];
  }
  const data = loadsLoose(raw);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return [null, "模型没有返回 JSON"];
  }
  return [data as Dict, ""];
}

/** 调用聊天模型取纯文本（复盘这种本来就要求 Markdown 的场景）。 */
async function assistText(prompt: string, maxTokens = 900): Promise<[string, string]> {
  const conf = cfgOrNull();
  if (!conf) return ["", "未配置聊天 API 密钥"];
  const [apiKey, apiUrl, apiModel] = conf;
  try {
    const txt = await quickChat({
      apiKey, apiUrl, apiModel,
      messages: [
        { role: "system", content: "你是个人工作助理，回答简洁、只依据用户给的数据。" },
        { role: "user", content: prompt },
      ],
      maxTokens, source: "work", temperature: 0.4, useCache: false,
    });
    return [String(txt ?? "").trim(), ""];
  } catch (e) {
    return ["", "调用失败：" + ((e as Error).message ?? e)];
  }
}

/** 本地兜底：按优先级 / 截止时间挑 3 个最该推进的任务。 */
function planFallback(tasks: Dict[]): Dict {
  const key = (t: Dict): [number, number, number] => {
    const due = num(t["due_at"]);
    return [-intOr(t["priority"]), due || 9e18, -num(t["updated_at"])];
  };
  const top = tasks.filter((t) => OPEN_STATES.has(String(t["status"])))
    .sort((a, b) => {
      const ka = key(a);
      const kb = key(b);
      for (let i = 0; i < 3; i += 1) {
        if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
      }
      return 0;
    })
    .slice(0, 3);
  return {
    focus: top.map((t) => ({ id: t["id"], why: "按优先级与截止时间排在最前" })),
    blocks: [],
    note: "先用本地规则列出今天最值得推进的任务；配置聊天模型后可生成时间块。",
  };
}

async function assistPlan(): Promise<Dict> {
  const tasks = listTasks({ limit: 120 });
  const [start, end] = dayRange(1);
  const events = listEvents(start, end);
  const evLines = events.slice(0, 20).map((e) =>
    `${fmtTs(e["occurrence_at"])}-${fmtTs(e["occurrence_end"] ?? e["end_at"])} ${e["title"] ?? ""}`);
  const taskLines = tasks.slice(0, 100).map((t) => {
    const prog = (t["progress"] as Dict) ?? {};
    return `${t["id"]} | ${String(t["title"] ?? "").slice(0, 60)} | `
      + `${t["status"] ?? "pending"} | P${intOr(t["priority"])} | `
      + `${fmtTs(t["due_at"], true) || "无截止"} | ${intOr(prog["done"])}/${intOr(prog["total"])}`;
  });
  const today = new Date();
  const weekday = "日一二三四五六"[today.getDay()];
  const p = (x: number) => String(x).padStart(2, "0");
  const dateText = `${today.getFullYear()}-${p(today.getMonth() + 1)}-${p(today.getDate())}`;
  const prompt = `今天是 ${dateText}（周${weekday}）。\n\n今天的日程：\n`
    + `${evLines.join("\n") || "（无）"}\n\n`
    + "未完成任务（id | 标题 | 状态 | 优先级 | 截止 | 步骤进度）：\n"
    + `${taskLines.join("\n") || "（无）"}\n\n`
    + "请给出今日计划，只输出这个 JSON：\n"
    + '{"focus":[{"id":"任务id","why":"一句话理由"}],'
    + '"blocks":[{"start":"09:30","end":"10:30","title":"做什么","task_id":"任务id或空"}],'
    + '"note":"一句提醒"}\n'
    + "要求：focus 1-3 个，只能从上面的任务 id 里选；blocks 0-4 个，时间在 08:00-22:00 之间、"
    + "start < end、避开已有日程；没有合适内容时用空数组，不要编造任务 id。";

  const [data, err] = await assistJson(prompt, 900);
  const fallback = planFallback(tasks);
  if (!data) {
    fallback["note"] = err ? `${err}；${fallback["note"]}` : fallback["note"];
    return { ok: true, ai: false, plan: fallback, message: err };
  }
  const byId = new Map<string, Dict>(tasks.map((t) => [String(t["id"]), t]));
  const focus: Dict[] = [];
  const rawFocus = Array.isArray(data["focus"]) ? (data["focus"] as unknown[]).slice(0, 3) : [];
  for (const item of rawFocus) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const tid = String((item as Dict)["id"] ?? "").trim();
    if (!byId.has(tid)) continue;
    focus.push({ id: tid, why: String((item as Dict)["why"] ?? "").trim().slice(0, 80) });
  }
  const blocks: Dict[] = [];
  const rawBlocks = Array.isArray(data["blocks"]) ? (data["blocks"] as unknown[]).slice(0, 4) : [];
  for (const item of rawBlocks) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Dict;
    const m0 = /^(\d{1,2}):(\d{2})$/.exec(String(row["start"] ?? "").trim());
    const m1 = /^(\d{1,2}):(\d{2})$/.exec(String(row["end"] ?? "").trim());
    if (!m0 || !m1) continue;
    const a = Number(m0[1]) * 60 + Number(m0[2]);
    const b = Number(m1[1]) * 60 + Number(m1[2]);
    if (!(8 * 60 <= a && a < b && b <= 22 * 60)) continue;
    const tid = String(row["task_id"] ?? "").trim();
    blocks.push({
      start: m0[0].padStart(5, "0"),
      end: m1[0].padStart(5, "0"),
      title: String(row["title"] ?? "专注工作").trim().slice(0, 60),
      task_id: byId.has(tid) ? tid : "",
    });
  }
  let plan: Dict = {
    focus, blocks, note: String(data["note"] ?? "").trim().slice(0, 120),
  };
  if (!focus.length && !blocks.length) {
    plan = fallback;
    return { ok: true, ai: true, plan, message: "模型没有给出可用计划" };
  }
  return { ok: true, ai: true, plan };
}

async function assistBreakdown(body: Dict): Promise<Dict> {
  const title = String(body["title"] ?? "").trim();
  if (!title) return { ok: false, error: "缺少任务标题" };
  const intent = String(body["intent"] ?? "").trim().slice(0, 800);
  const existing: string[] = [];
  const tid = String(body["task_id"] ?? "").trim();
  if (tid) {
    const task = getTask(tid);
    if (task) {
      for (const s of (task["steps"] as Dict[]) ?? []) {
        const t = String(s["title"] ?? "");
        if (t) existing.push(t);
      }
    }
  }
  const prompt = `任务：${title}\n补充说明：${intent || "（无）"}\n`
    + `已有步骤：${existing.join("、") || "（无）"}\n\n`
    + "请把它拆成 2-6 个可执行步骤，只输出 JSON：\n"
    + '{"steps":["步骤1","步骤2"],"note":"一句提醒"}\n'
    + "要求：每个步骤不超过 40 字、动词开头、能在一轮内完成；不要重复已有步骤。";
  const [data, err] = await assistJson(prompt, 600);
  const steps: string[] = [];
  if (data) {
    const raw = data["steps"];
    if (Array.isArray(raw)) {
      for (const s of raw.slice(0, 8)) {
        const text = String(s ?? "").trim();
        if (text) steps.push(text.slice(0, 60));
      }
    }
  }
  if (!steps.length) {
    // 本地兜底：按行拆分补充说明，再不行给一个通用三段式
    for (const x of intent.split(/[\n；;]/).map((s) => s.trim()).filter(Boolean).slice(0, 6)) {
      steps.push(x.slice(0, 60));
    }
    if (!steps.length) steps.push("梳理目标与所需材料", "完成主要工作", "检查结果并交付");
    return {
      ok: true, ai: false, steps,
      note: (err ? err + "；" : "") + "这是本地兜底步骤，可继续编辑。",
    };
  }
  return { ok: true, ai: true, steps, note: String(data?.["note"] ?? "").trim().slice(0, 120) };
}

async function assistReview(body: Dict): Promise<Dict> {
  const days = Math.max(1, Math.min(30, intOr(body["days"], 7)));
  const stats = workSummary(days);
  const doneTasks = listTasks({ status: "done", limit: 200 })
    .filter((t) => num(t["finished_at"]) >= num(stats["start_at"]));
  const doneTitles = doneTasks.slice(0, 12)
    .map((t) => String(t["title"] ?? "")).filter(Boolean);
  const statusCount = (stats["status_count"] as Dict) ?? {};
  const createdTotal = Array.isArray(stats["created_by_day"])
    ? (stats["created_by_day"] as number[]).reduce((a, b) => a + b, 0) : 0;
  const prompt = `近 ${days} 天工作数据：\n`
    + `- 新建任务 ${createdTotal} 个，完成 ${doneTasks.length} 个，逾期 ${num(stats["overdue"])} 个\n`
    + `- 专注 ${num(stats["focus_minutes"])} 分钟 / ${num(stats["focus_sessions"])} 段\n`
    + `- 状态分布：${Object.entries(statusCount).map(([k, v]) => `${k} ${v}`).join("、") || "无"}\n`
    + `- 高频标签：${((stats["tag_count"] as unknown[]) ?? [])
      .map((row) => (row as unknown[]).join("×")).join("、") || "无"}\n`
    + `- 最近完成：${doneTitles.join("、") || "无"}\n\n`
    + "请写一份简洁的工作复盘，Markdown，300-450 字，分「进展 / 卡点 / 下一步」三节；"
    + "只依据上面的数据，不要编造。";
  const [data, err1] = await assistJson(prompt, 900);
  let text = data ? String(data["markdown"] ?? "").trim() : "";
  let err = err1;
  if (!text) {
    const [plain, err2] = await assistText(prompt, 900);
    text = plain;
    if (text) return { ok: true, ai: true, markdown: text };
    err = err2 || err;
  }
  if (!text) {
    text = `## 近 ${days} 天复盘\n\n### 进展\n- 新建任务 ${createdTotal} 个，`
      + `完成 ${doneTasks.length} 个。\n- 专注 ${num(stats["focus_minutes"])} 分钟 / `
      + `${num(stats["focus_sessions"])} 段。\n\n### 卡点\n- 当前逾期 ${num(stats["overdue"])} 个任务。`
      + "\n\n### 下一步\n- 先处理逾期任务，再按优先级推进进行中的工作。\n";
    return {
      ok: true, ai: false, markdown: text,
      message: err || "模型不可用，已生成本地摘要",
    };
  }
  return { ok: true, ai: true, markdown: text };
}

route("/api/work/assist")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "plan_today").trim();
  if (op === "plan_today") return jsonResponse(await assistPlan(), 200, h.req);
  if (op === "breakdown") return jsonResponse(await assistBreakdown(body), 200, h.req);
  if (op === "review") return jsonResponse(await assistReview(body), 200, h.req);
  return bad(h, `未知操作：${op}`);
});

// ---------------------------------------------------------------- 能力清单

route("/api/work/caps")(async (h) => {
  const items: Dict[] = [];
  for (const cid of capIds()) {
    const cap = getCapability(cid);
    if (!cap) continue;
    items.push({ id: cap.id, desc: cap.description, perm: cap.permission });
  }
  return jsonResponse({ ok: true, items }, 200, h.req);
});

// ---------------------------------------------------------------- 任务

function blockedBy(tid: string): string[] {
  const task = getTask(tid);
  if (!task) return [];
  const out: string[] = [];
  for (const dep of String(task["depends_on"] ?? "").split(",")) {
    const d = dep.trim();
    if (!d) continue;
    const other = getTask(d);
    if (other && other["status"] !== "done") out.push(String(other["title"] ?? d));
    if (out.length >= 3) break;
  }
  return out;
}

route("/api/work/tasks")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "list").trim();

  if (op === "list") {
    const filter = {
      status: body["status"] ?? "",
      tag: body["tag"] ?? "",
      priority: body["priority"],
      parent_id: body["parent_id"],
      query: body["query"] ?? "",
    };
    const items = listTasks({
      ...filter,
      limit: body["limit"] ?? 200,
      offset: body["offset"] ?? 0,
    });
    return jsonResponse({ ok: true, tasks: items, total: countTasks(filter) }, 200, h.req);
  }

  if (op === "get") {
    const task = getTask(body["id"]);
    if (!task) return jsonResponse({ ok: false, error: "找不到任务" }, 200, h.req);
    return jsonResponse({ ok: true, task }, 200, h.req);
  }

  if (op === "create") {
    const payload: Dict = { ...body };
    const tplId = String(body["template_id"] ?? "").trim();
    if (tplId) {
      const tpl = getTemplate(tplId);
      if (!tpl) return bad(h, "模板不存在");
      if (payload["title"] === undefined) payload["title"] = tpl["title"];
      if (payload["steps"] === undefined) payload["steps"] = tpl["steps"];
      if (payload["tags"] === undefined) payload["tags"] = tpl["tags"];
      if (payload["priority"] === undefined) payload["priority"] = tpl["priority"];
      if (payload["estimate_min"] === undefined) payload["estimate_min"] = tpl["estimate_min"];
    }
    let task: Dict;
    try {
      task = createTask(payload["title"], payload["steps"] ?? [], {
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
    } catch (e) {
      return bad(h, (e as Error).message);
    }
    if (body["auto_start"]) task = startTask(task["id"]) as Dict;
    return jsonResponse({ ok: true, task }, 200, h.req);
  }

  if (op === "update") {
    const tid = String(body["id"] ?? "").trim();
    if (!tid) return bad(h, "缺少 id");
    const fields: Dict = {};
    for (const k of ["title", "priority", "tags", "due_at", "remind_before",
      "parent_id", "depends_on", "repeat_rule", "estimate_min", "sort_order"]) {
      if (k in body) fields[k] = body[k];
    }
    try {
      const task = updateTask(tid, fields);
      return jsonResponse({ ok: Boolean(task), task }, 200, h.req);
    } catch (e) {
      return bad(h, (e as Error).message);
    }
  }

  if (op === "complete") {
    const tid = String(body["id"] ?? "").trim();
    if (!tid) return bad(h, "缺少 id");
    const res = completeTask(tid);
    if (!res) return bad(h, "找不到任务");
    return jsonResponse({ ok: true, task: res.task, next: res.next }, 200, h.req);
  }

  if (op === "batch") {
    const ids = (Array.isArray(body["ids"]) ? (body["ids"] as unknown[]) : [])
      .map((x) => String(x)).filter((x) => x.trim());
    const action = String(body["action"] ?? "").trim();
    if (!ids.length || !action) return bad(h, "缺少 ids 或 action");
    const done: string[] = [];
    const failed: string[] = [];
    for (const tid of ids.slice(0, 200)) {
      try {
        let ok = false;
        if (action === "delete") {
          ok = deleteTask(tid);
        } else if (action === "complete") {
          ok = Boolean(completeTask(tid));
        } else if (["start", "pause", "resume", "cancel"].includes(action)) {
          if ((action === "start" || action === "resume") && blockedBy(tid).length) {
            failed.push(tid);
            continue;
          }
          const fn: Record<string, (x: unknown) => Dict | null> = {
            start: startTask, pause: pauseTask, resume: resumeTask, cancel: cancelTask,
          };
          ok = Boolean(fn[action](tid));
        } else if (action === "priority" || action === "tags") {
          ok = Boolean(updateTask(tid, { [action]: body["value"] }));
        } else {
          return bad(h, `未知批量操作：${action}`);
        }
        (ok ? done : failed).push(tid);
      } catch (e) {
        failed.push(tid);
        console.log(`[工作台] 批量操作失败 ${tid}：${(e as Error).message}`);
      }
    }
    return jsonResponse({ ok: true, done, failed }, 200, h.req);
  }

  if (op === "reorder") {
    const ids = (Array.isArray(body["ids"]) ? (body["ids"] as unknown[]) : [])
      .map((x) => String(x)).filter((x) => x.trim());
    if (!ids.length) return bad(h, "缺少 ids");
    reorderTasks(ids);
    return jsonResponse({ ok: true }, 200, h.req);
  }

  if (op === "retry") {
    const tid = String(body["id"] ?? "").trim();
    if (!tid) return bad(h, "缺少 id");
    return jsonResponse({ ok: true, task: retryTask(tid) }, 200, h.req);
  }

  if (op === "add_step") {
    const tid = String(body["id"] ?? "").trim();
    if (!tid) return bad(h, "缺少 id");
    let args = body["args"];
    if (typeof args === "string") {
      try {
        args = args.trim() ? JSON.parse(args) as unknown : {};
      } catch {
        return bad(h, "步骤参数不是合法 JSON");
      }
    }
    try {
      const task = addStep(tid, body["title"], body["tool"] ?? "", args ?? {},
        body["position"]);
      return jsonResponse({ ok: true, task }, 200, h.req);
    } catch (e) {
      return bad(h, (e as Error).message);
    }
  }

  if (op === "update_step" || op === "delete_step" || op === "move_step") {
    const tid = String(body["id"] ?? "").trim();
    const sid = String(body["step_id"] ?? "").trim();
    if (!tid || !sid) return bad(h, "缺少 id 或 step_id");
    try {
      let task: Dict | null;
      if (op === "delete_step") {
        task = deleteStep(tid, sid);
      } else if (op === "move_step") {
        task = moveStep(tid, sid, body["delta"] ?? 0);
      } else {
        let args = body["args"];
        if (typeof args === "string") {
          try {
            args = args.trim() ? JSON.parse(args) as unknown : {};
          } catch {
            return bad(h, "步骤参数不是合法 JSON");
          }
        }
        task = updateStep(tid, sid, body["title"], body["tool"], args);
      }
      return jsonResponse({ ok: true, task }, 200, h.req);
    } catch (e) {
      return bad(h, (e as Error).message);
    }
  }

  if (["start", "pause", "resume", "cancel", "reopen", "delete"].includes(op)) {
    const tid = String(body["id"] ?? "").trim();
    if (!tid) return bad(h, "缺少 id");
    if (op === "delete") return jsonResponse({ ok: deleteTask(tid) }, 200, h.req);
    if (op === "start" || op === "resume") {
      const blocked = blockedBy(tid);
      if (blocked.length) return bad(h, `前置任务未完成：${blocked[0]}`);
    }
    const fn: Record<string, (x: unknown) => Dict | null> = {
      start: startTask, pause: pauseTask, resume: resumeTask,
      cancel: cancelTask, reopen: reopenTask,
    };
    const task = fn[op](tid);
    return jsonResponse({ ok: Boolean(task), task }, 200, h.req);
  }

  if (op === "confirm_step" || op === "complete_step") {
    const tid = String(body["id"] ?? "").trim();
    const sid = String(body["step_id"] ?? "").trim();
    if (!tid || !sid) return bad(h, "缺少 id 或 step_id");
    const task = op === "confirm_step" ? confirmStep(tid, sid) : completeStep(tid, sid);
    return jsonResponse({ ok: Boolean(task), task }, 200, h.req);
  }

  return bad(h, `未知操作：${op}`);
});

// ---------------------------------------------------------------- 产物

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolvePath(p);
  }
}

/** 把产物解析成绝对路径并校验范围。返回 [real, err, code]。 */
function resolveArtifact(art: Dict): [string, string, number] {
  const task = art["task_id"] ? getTask(art["task_id"]) : null;
  const sid = String((task ?? {})["session_id"] ?? "");
  const s = sid ? findSession(loadSessions(false), sid) as Dict | null : null;
  const sandbox = s ? cleanSandbox(s["sandbox"]) : "";

  let path = String(art["path"] ?? "");
  if (!isAbsolute(path)) {
    if (!sandbox) return ["", "该产物没有可用的工作区，无法预览", 400];
    path = join(sandbox, path);
  }

  const real = realpathSafe(path);
  const roots = [realpathSafe(DATA_DIR)];
  if (sandbox) roots.push(realpathSafe(sandbox));
  const ok = roots.some((r) => real === r || real.startsWith(r + sep));
  if (!ok) return ["", "路径不在允许范围内", 403];
  let isFile = false;
  try {
    isFile = statSync(real).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) return ["", "文件不存在", 404];
  return [real, "", 200];
}

function revealArtifact(h: { req: Request }, aid: unknown) {
  const art = getArtifact(String(aid ?? ""));
  if (!art) return bad(h, "找不到产物", 404);
  const [real, err, code] = resolveArtifact(art);
  if (err) return bad(h, err, code);
  const folder = dirname(real);
  try {
    const cmd = process.platform === "win32"
      ? ["explorer.exe", folder]
      : process.platform === "darwin" ? ["open", folder] : ["xdg-open", folder];
    const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
    proc.unref();
  } catch (e) {
    return bad(h, `打开文件夹失败：${(e as Error).message}`, 500);
  }
  return jsonResponse({ ok: true }, 200, h.req);
}

function previewArtifact(h: { req: Request }, aid: unknown) {
  const art = getArtifact(String(aid ?? ""));
  if (!art) return bad(h, "找不到产物", 404);
  const [real, err, code] = resolveArtifact(art);
  if (err) return bad(h, err, code);

  const ext = extname(real).toLowerCase();
  const size = statSync(real).size;
  if (IMG_EXT.has(ext)) {
    if (size > IMAGE_MAX) return bad(h, "图片超过 5MB，暂不预览");
    const data = readFileSync(real).toString("base64");
    const mime = IMG_MIME[ext] ?? "image/png";
    return jsonResponse({
      ok: true, artifact: art,
      preview: { kind: "image", data_url: `data:${mime};base64,${data}` },
    }, 200, h.req);
  }

  if (TEXT_EXT.has(ext) || size <= PREVIEW_MAX) {
    const raw = readFileSync(real).subarray(0, PREVIEW_MAX);
    return jsonResponse({
      ok: true, artifact: art,
      preview: {
        kind: "text",
        text: raw.toString("utf8"),
        truncated: size > PREVIEW_MAX,
        size,
      },
    }, 200, h.req);
  }
  return jsonResponse({
    ok: true, artifact: art, preview: { kind: "unsupported", size },
  }, 200, h.req);
}

route("/api/work/artifacts")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "list").trim();
  if (op === "list") {
    return jsonResponse({
      ok: true,
      artifacts: listArtifacts(
        String(body["task_id"] ?? ""),
        intOr(body["limit"], 50),
        Boolean(body["include_working"]),
      ),
    }, 200, h.req);
  }
  if (op === "preview") return previewArtifact(h, body["id"]);
  if (op === "delete") {
    const aid = String(body["id"] ?? "").trim();
    if (!aid) return bad(h, "缺少 id");
    return jsonResponse({ ok: deleteArtifact(aid) }, 200, h.req);
  }
  if (op === "reveal") return revealArtifact(h, body["id"]);
  return bad(h, `未知操作：${op}`);
});

