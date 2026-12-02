/**
 * 持久化工作流：可执行、可落盘、可恢复的编排层（对齐 app/orchestrator.py）。
 *
 * 和「一次调用内的脚本编排」不同：
 *
 * - 每个节点执行完立刻把状态写盘，进程重启 / 中断后可以 resume；
 * - 节点产物有名字，后续节点用 `{{id.output}}` 引用，父对话只拿最终摘要；
 * - 写文件 / 跑命令仍然走主循环的审批（由调用方注入 execNode），工作流不放权；
 * - 预算（token / 秒）是硬闸，超了就暂停而不是硬杀。
 *
 * 节点类型：tool / command / script / explore / verify / final / loop / map / condition。
 *
 * Python 版的 threading / ThreadPoolExecutor 在这里改成 Promise + 单线程事件循环；
 * 节点执行通过注入的 execNode 完成，本模块不直接持有工具执行能力。
 */
import { randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { DATA_DIR, readJson, writeJson } from "@gm/shared";

type Dict = Record<string, unknown>;

export const MAX_STEPS = 24;
export const MAX_PARALLEL = 8;
export const MAX_TEXT = 200;
/** 单节点落盘 / 回灌上限 */
export const MAX_OUTPUT = 20000;
export const NODE_TYPES = [
  "tool", "command", "script", "explore", "verify", "final",
  "loop", "map", "condition",
];

/** 复合节点里只允许出现的叶子类型，防止无限嵌套。 */
const LEAF_TYPES = new Set(["tool", "command", "script", "explore", "verify", "final"]);

const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const WF_RE = /^wf_[0-9a-f]{8}$/;
const REF_RE = /\{\{\s*([A-Za-z0-9_-]+)\.([A-Za-z0-9_]+)\s*\}\}/g;
const VAR_RE = /\{\{\s*(item|index)\s*\}\}/g;

const MARK: Record<string, string> = {
  done: "✓", failed: "✗", skipped: "⏭", running: "…", pending: "○", blocked: "!",
};

/** 进行中的工作流：wf_id -> 暂停 / 取消标记（只对内存中的运行有效）。 */
const _LIVE = new Map<string, { pause: boolean; cancel: boolean }>();

/** 与 Python agent/groups.py 的工具分组一致：写 / 执行 / shell / Git / Computer 需要串行。 */
const RUN_TOOLS = new Set(["run_command"]);
const SHELL_TOOLS = new Set(["shell"]);
const GIT_WRITE_TOOLS = new Set(["git_commit", "split_commit"]);
const WRITE_TOOLS = new Set([
  "write_file", "download_file", "doc_create", "edit_file", "multi_edit",
  "apply_patch", "notebook_edit", "make_dir", "move_file", "copy_file",
  "delete_file", "lsp_rename", "recover_file", "asset_convert", "asset_atlas",
  "asset_inline",
]);
const COMPUTER_TOOLS = new Set([
  "computer_act", "computer_open", "computer_read", "computer_see",
  "computer_shot", "computer_windows",
]);

/** 注入的节点执行器（写文件 / 跑命令仍由调用方审批）。 */
export type ExecNode = (
  node: Dict,
  wf: Dict,
) => Dict | null | undefined | Promise<Dict | null | undefined>;
export type EmitFn = (ev: Dict) => void;
export type StopEvent = { isSet(): boolean } | null | undefined;

// ---------------------------------------------------------------- 小工具

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function arrOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function stepsOf(wf: Dict | null | undefined): Dict[] {
  return arrOf(wf?.["steps"]).filter(isDict);
}

function nowSec(): number {
  return Date.now() / 1000;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 对齐 Python int()：整数 / 整数字符串才转换，其余回退默认值。 */
function intOr(v: unknown, fallback = 0): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : fallback;
  const s = String(v ?? "").trim();
  if (!/^[+-]?\d+$/.test(s)) return fallback;
  return Number.parseInt(s, 10);
}

function strList(v: unknown, limit = 12, textLimit = MAX_TEXT): string[] {
  const raw = typeof v === "string" ? [v] : arrOf(v);
  const out: string[] = [];
  for (const x of raw.slice(0, limit)) {
    const s = String(x ?? "").trim().slice(0, textLimit);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Python 的 str.split()：按任意空白切分，空串得到空数组。 */
function splitWs(v: unknown): string[] {
  const s = String(v ?? "").trim();
  return s ? s.split(/\s+/) : [];
}

function stripQuotes(s: string): string {
  return s.trim().replace(/^['"]+|['"]+$/g, "");
}

/** 对齐 Python 的 float()：空串 / 非数字返回 null。 */
function toFloat(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isNaN(n) ? null : n;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------- 存储

function dir(): string {
  const d = join(DATA_DIR, "workflows");
  mkdirSync(d, { recursive: true });
  return d;
}

function pathOf(wfId: unknown): string | null {
  const wid = String(wfId ?? "").trim();
  if (!WF_RE.test(wid)) return null;
  return join(dir(), wid + ".json");
}

export function newId(): string {
  return "wf_" + randomBytes(4).toString("hex");
}

export function valid(wfId: unknown): boolean {
  return WF_RE.test(String(wfId ?? "").trim());
}

export function save(wf: Dict | null | undefined): boolean {
  const p = pathOf(wf?.["id"]);
  if (!p || !wf) return false;
  wf["updated_at"] = nowSec();
  // writeJson 内部就是「同目录临时文件 + rename」，与 Python 的原子写一致。
  return writeJson(p, wf);
}

export function load(wfId: unknown): Dict | null {
  const p = pathOf(wfId);
  if (!p || !existsSync(p)) return null;
  const wf = readJson<unknown>(p, null);
  return isDict(wf) ? wf : null;
}

/** 按最旧优先清理历史工作流文件；keep <= 0 不清理。 */
function gc(keep: number): void {
  if (keep <= 0) return;
  const d = dir();
  let names: string[];
  try {
    names = readdirSync(d).filter((n) => n.endsWith(".json"));
  } catch {
    return;
  }
  const entries: Array<[number, string]> = [];
  for (const n of names) {
    const p = join(d, n);
    try {
      entries.push([statSync(p).mtimeMs, p]);
    } catch {
      continue;
    }
  }
  entries.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]));
  while (entries.length > keep) {
    const item = entries.shift();
    if (!item) break;
    try {
      unlinkSync(item[1]);
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- 定义校验

/** 复合节点（loop / map / condition）里的子步骤：只支持叶子节点。 */
function subSteps(rawIn: unknown, prefix: string, maxN = 8): Dict[] {
  const raw = isDict(rawIn) ? [rawIn] : rawIn;
  if (!Array.isArray(raw)) return [];
  const out: Dict[] = [];
  raw.slice(0, maxN).forEach((it, i) => {
    if (!isDict(it)) return;
    const typ = String(it["type"] || "tool").trim().toLowerCase();
    if (!LEAF_TYPES.has(typ)) return;
    let nid = String(it["id"] || `${prefix}${i + 1}`).trim();
    if (!ID_RE.test(nid)) nid = `${prefix}${i + 1}`;
    const node: Dict = {
      id: nid, type: typ, status: "pending", ms: 0, tokens: 0,
      output: "", error: "", exit_code: null, files: [],
      retries_used: 0, attempts: 0,
      retries: Math.max(0, intOr(it["retries"], 0)),
      timeout: Math.max(0, intOr(it["timeout"], 0)),
      always: true, needs: [],
    };
    if (typ === "tool") {
      node["tool"] = String(it["tool"] || "").trim();
      node["args"] = isDict(it["args"]) ? it["args"] : {};
    } else if (typ === "command") {
      const argv = typeof it["argv"] === "string" ? splitWs(it["argv"]) : arrOf(it["argv"]);
      node["argv"] = argv.map((x) => String(x)).slice(0, 60);
      node["cwd"] = String(it["cwd"] || "").trim().slice(0, 300);
    } else if (typ === "script") {
      node["code"] = String(it["code"] || "").slice(0, 20000);
      node["allow_write"] = Boolean(it["allow_write"]);
      node["allow_cmd"] = Boolean(it["allow_cmd"]);
    } else if (typ === "explore") {
      node["goal"] = String(it["goal"] || "").trim().slice(0, MAX_TEXT);
      node["questions"] = strList(it["questions"], 3, 300);
      node["verify"] = Boolean(it["verify"]);
      node["research"] = Boolean(it["research"]);
    } else if (typ === "verify") {
      let checks = it["checks"];
      if (isDict(checks)) checks = [checks];
      node["checks"] = arrOf(checks).slice(0, 12).filter(isDict);
    } else if (typ === "final") {
      node["template"] = String(it["template"] || "").slice(0, 8000);
    }
    out.push(node);
  });
  return out;
}

/** 把模型给的工作流定义收敛成可执行结构；失败返回 [null, 原因]。 */
export function normalize(specIn: unknown, maxSteps: unknown = MAX_STEPS): [Dict | null, string] {
  const spec: Dict = isDict(specIn) ? specIn : {};
  let raw = spec["steps"];
  if (isDict(raw)) raw = [raw];
  const limit = Math.max(1, intOr(maxSteps, MAX_STEPS) || MAX_STEPS);
  if (!Array.isArray(raw) || !raw.length) {
    return [null, `缺少 steps：给 1–${intOr(maxSteps, MAX_STEPS) || MAX_STEPS} 个节点`];
  }
  const steps: Dict[] = [];
  const seen = new Set<string>();
  for (const [i, it] of raw.slice(0, limit).entries()) {
    if (!isDict(it)) return [null, `第 ${i + 1} 个节点不是对象`];
    const nid = String(it["id"] || `s${i + 1}`).trim();
    if (!ID_RE.test(nid)) {
      return [null, `节点 id 不合法：${nid}（字母/数字/_/-，≤32）`];
    }
    if (seen.has(nid)) return [null, `节点 id 重复：${nid}`];
    seen.add(nid);
    const typ = String(it["type"] || "tool").trim().toLowerCase();
    if (!NODE_TYPES.includes(typ)) {
      return [null, `节点 ${nid} 的 type 不支持：${typ}（可选 ${NODE_TYPES.join(" / ")}）`];
    }
    const node: Dict = {
      id: nid, type: typ, status: "pending", ms: 0, tokens: 0,
      output: "", error: "", exit_code: null, files: [],
      retries_used: 0, attempts: 0,
      retries: Math.max(0, intOr(it["retries"], 0)),
      timeout: Math.max(0, intOr(it["timeout"], 0)),
      always: Boolean(it["always"]),
    };
    const needsRaw = it["needs"];
    if (needsRaw === undefined || needsRaw === null) {
      // 没写 needs 默认串到上一个节点；想要并行分支就显式写 needs: []
      node["needs"] = steps.length ? [steps[steps.length - 1]["id"]] : [];
    } else {
      node["needs"] = strList(needsRaw, 12, 32);
    }
    node["when"] = String(it["when"] || "").trim().slice(0, MAX_TEXT);

    if (typ === "tool") {
      const tool = String(it["tool"] || "").trim();
      if (!tool) return [null, `节点 ${nid} 缺少 tool`];
      node["tool"] = tool;
      node["args"] = isDict(it["args"]) ? it["args"] : {};
      node["if_exists"] = String(it["if_exists"] || "").trim().toLowerCase();
    } else if (typ === "command") {
      const argv = typeof it["argv"] === "string" ? splitWs(it["argv"]) : arrOf(it["argv"]);
      if (!argv.length) return [null, `节点 ${nid} 缺少 argv（字符串数组）`];
      node["argv"] = argv.map((x) => String(x)).slice(0, 60);
      node["cwd"] = String(it["cwd"] || "").trim().slice(0, 300);
    } else if (typ === "script") {
      const code = String(it["code"] || "").trim();
      if (!code) return [null, `节点 ${nid} 缺少 code`];
      node["code"] = code.slice(0, 20000);
      node["allow_write"] = Boolean(it["allow_write"]);
      node["allow_cmd"] = Boolean(it["allow_cmd"]);
    } else if (typ === "explore") {
      node["goal"] = String(it["goal"] || "").trim().slice(0, MAX_TEXT);
      node["questions"] = strList(it["questions"], 3, 300);
      if (!(node["questions"] as unknown[]).length) {
        return [null, `节点 ${nid} 缺少 questions`];
      }
      node["verify"] = Boolean(it["verify"]);
      // 资料调研节点：子代理带联网搜索，结论按来源 URL 核验
      node["research"] = Boolean(it["research"]);
    } else if (typ === "verify") {
      let checks = it["checks"];
      if (isDict(checks)) checks = [checks];
      if (!Array.isArray(checks) || !checks.length) {
        return [null, `节点 ${nid} 缺少 checks`];
      }
      node["checks"] = checks.slice(0, 12).filter(isDict);
      if (!(node["checks"] as unknown[]).length) {
        return [null, `节点 ${nid} 的 checks 里没有可用项`];
      }
    } else if (typ === "final") {
      node["template"] = String(it["template"] || "").slice(0, 8000);
    } else if (typ === "condition") {
      node["cond"] = String(it["cond"] || it["if"] || "true").slice(0, MAX_TEXT);
      node["then"] = subSteps(it["then"] || [], nid + "_t");
      node["else"] = subSteps(it["else"] || [], nid + "_e");
      if (!(node["then"] as unknown[]).length && !(node["else"] as unknown[]).length) {
        return [null, `节点 ${nid} 的 condition 需要 then 或 else`];
      }
    } else if (typ === "loop") {
      node["items"] = it["items"];
      node["steps"] = subSteps(it["steps"] || [], nid + "_l");
      node["max_iterations"] = Math.max(1, Math.min(
        intOr(it["max_iterations"], 20) || 20, 100,
      ));
      node["until"] = String(it["until"] || "").slice(0, MAX_TEXT);
      node["on_error"] = String(it["on_error"] || "stop").toLowerCase();
      if (!(node["steps"] as unknown[]).length) {
        return [null, `节点 ${nid} 的 loop 缺少 steps`];
      }
    } else if (typ === "map") {
      node["items"] = it["items"];
      node["node"] = isDict(it["node"]) ? it["node"] : {};
      node["parallel"] = Math.max(1, Math.min(intOr(it["parallel"], 4) || 4, 16));
      node["collect"] = String(it["collect"] || "list").toLowerCase();
      if (!Object.keys(node["node"] as Dict).length) {
        return [null, `节点 ${nid} 的 map 缺少 node`];
      }
    }
    steps.push(node);
  }

  const err = checkGraph(steps);
  if (err) return [null, err];
  const budget = isDict(spec["budget"]) ? spec["budget"] : {};
  return [{
    name: String(spec["name"] || "").trim().slice(0, 80) || "工作流",
    steps,
    budget: {
      tokens: Math.max(0, intOr(budget["tokens"], 0)),
      seconds: Math.max(0, intOr(budget["seconds"], 0)),
    },
    fail_fast: spec["fail_fast"] !== false,
  }, ""];
}

/** 依赖图校验：缺依赖 / 自依赖 / 成环。返回空串表示通过。 */
export function checkGraph(steps: Dict[]): string {
  const ids = new Set<string>();
  for (const s of steps) ids.add(String(s["id"]));
  for (const s of steps) {
    for (const nRaw of arrOf(s["needs"])) {
      const n = String(nRaw);
      if (!ids.has(n)) return `节点 ${s["id"]} 依赖不存在的 ${n}`;
      if (n === String(s["id"])) return `节点 ${s["id"]} 不能依赖自己`;
    }
  }
  // Kahn 拓扑排序：排不完说明有环
  const indeg: Record<string, number> = {};
  const kids: Record<string, string[]> = {};
  for (const s of steps) {
    const id = String(s["id"]);
    indeg[id] = arrOf(s["needs"]).length;
    kids[id] = [];
  }
  for (const s of steps) {
    const id = String(s["id"]);
    for (const nRaw of arrOf(s["needs"])) {
      const n = String(nRaw);
      (kids[n] ??= []).push(id);
    }
  }
  const q = Object.keys(indeg).filter((k) => indeg[k] === 0);
  let seen = 0;
  while (q.length) {
    const k = q.pop() as string;
    seen += 1;
    for (const c of kids[k] ?? []) {
      indeg[c] -= 1;
      if (indeg[c] === 0) q.push(c);
    }
  }
  if (seen !== steps.length) return "节点依赖成环，无法确定执行顺序";
  return "";
}

// ---------------------------------------------------------------- 模板与条件

export function render(text: unknown, wf: Dict | null | undefined): unknown {
  if (typeof text !== "string" || !text.includes("{{")) return text;
  const vars = wf?.["__vars"];
  const src = isDict(vars) && Object.keys(vars).length
    ? text.replace(VAR_RE, (m: string, key: string) => {
      const v = vars[key];
      return v === undefined ? m : String(v);
    })
    : text;
  const byId: Record<string, Dict> = {};
  for (const x of stepsOf(wf)) {
    const id = x["id"];
    if (typeof id === "string") byId[id] = x;
  }
  if (isDict(wf?.["__sub"])) Object.assign(byId, wf?.["__sub"]);

  return src.replace(REF_RE, (m: string, id: string, key: string) => {
    const node = byId[id];
    if (!node) return m;
    if (key === "output") return String(node["output"] || "").slice(0, 8000);
    if (key === "status" || key === "error" || key === "exit_code"
      || key === "ms" || key === "tokens") {
      const v = node[key];
      return v === null || v === undefined ? "" : String(v);
    }
    return m;
  });
}

function renderValue(v: unknown, wf: Dict, depth = 0): unknown {
  if (depth > 4) return v;
  if (typeof v === "string") return render(v, wf);
  if (Array.isArray(v)) return v.map((x) => renderValue(x, wf, depth + 1));
  if (isDict(v)) {
    const out: Dict = {};
    for (const [k, x] of Object.entries(v)) out[k] = renderValue(x, wf, depth + 1);
    return out;
  }
  return v;
}

function renderNode(node: Dict, wf: Dict): Dict {
  const out: Dict = { ...node };
  for (const k of ["args", "argv", "cwd", "goal", "questions", "code", "checks", "template"]) {
    if (k in out) out[k] = renderValue(out[k], wf);
  }
  return out;
}

export function whenOk(exprIn: unknown, wf: Dict): boolean {
  const expr = String(exprIn ?? "").trim();
  if (!expr) return true;
  const e = String(render(expr, wf)).trim();
  if (e.includes("{{")) return false; // 引用了还没跑的节点：不满足
  if (e.includes("||")) return e.split("||").some((x) => whenOk(x, wf));
  if (e.includes("&&")) return e.split("&&").every((x) => whenOk(x, wf));
  if (e.startsWith("!")) return !whenOk(e.slice(1), wf);

  for (const op of [">=", "<=", "==", "!=", ">", "<"]) {
    if (!e.includes(op)) continue;
    const idx = e.indexOf(op);
    const a = stripQuotes(e.slice(0, idx));
    const b = stripQuotes(e.slice(idx + op.length));
    const fa = toFloat(a);
    const fb = toFloat(b);
    if (fa === null || fb === null) {
      if (op === "==") return a === b;
      if (op === "!=") return a !== b;
      return false;
    }
    if (op === ">=") return fa >= fb;
    if (op === "<=") return fa <= fb;
    if (op === "==") return fa === fb;
    if (op === "!=") return fa !== fb;
    if (op === ">") return fa > fb;
    return fa < fb;
  }

  if (e.includes(" contains ")) {
    const idx = e.indexOf(" contains ");
    const a = stripQuotes(e.slice(0, idx));
    const b = stripQuotes(e.slice(idx + " contains ".length));
    return a.includes(b);
  }

  return !["false", "0", "no", "off", ""].includes(e.toLowerCase());
}

// ---------------------------------------------------------------- 执行

export async function start(
  sessionId: unknown,
  spec: unknown,
  execNode: ExecNode,
  emit?: EmitFn | null,
  stopEvent?: StopEvent,
  cfg?: Dict | null,
): Promise<Dict> {
  const conf: Dict = cfg || {};
  const [wf, err] = normalize(spec, intOr(conf["max_steps"], MAX_STEPS) || MAX_STEPS);
  if (err || !wf) {
    return { ok: false, status: "failed", error: err, steps: [] };
  }
  wf["id"] = newId();
  wf["session"] = String(sessionId ?? "");
  wf["status"] = "running";
  wf["error"] = "";
  wf["created_at"] = nowSec();
  wf["used"] = { tokens: 0 };
  wf["_sandbox"] = String(conf["sandbox"] || "");
  save(wf);
  gc(intOr(conf["keep"], 200));
  emitWf(wf, emit);
  return drive(wf, execNode, emit, stopEvent, conf);
}

export async function resume(
  sessionId: unknown,
  wfId: unknown,
  execNode: ExecNode,
  emit?: EmitFn | null,
  stopEvent?: StopEvent,
  cfg?: Dict | null,
): Promise<Dict> {
  const wf = load(wfId);
  if (!wf) {
    return {
      ok: false, status: "failed", id: wfId,
      error: `工作流 ${String(wfId ?? "")} 不存在（可能已被清理）`, steps: [],
    };
  }
  if (wf["status"] === "completed") return wf;
  if (wf["status"] === "cancelled") return wf;
  wf["session"] = String(sessionId || wf["session"] || "");
  wf["status"] = "running";
  wf["error"] = "";
  wf["_sandbox"] = String(cfg?.["sandbox"] || wf["_sandbox"] || "");
  for (const s of stepsOf(wf)) {
    if (s["status"] === "running") s["status"] = "pending"; // 上次中断时正在跑的节点：重跑
  }
  save(wf);
  emitWf(wf, emit);
  return drive(wf, execNode, emit, stopEvent, cfg || {});
}

export function pause(wfId: unknown): boolean {
  return setFlag(wfId, "pause");
}

export function cancel(wfId: unknown): boolean {
  return setFlag(wfId, "cancel");
}

export function setFlag(wfId: unknown, name: string): boolean {
  const wid = String(wfId ?? "").trim();
  if (!valid(wid) || (name !== "pause" && name !== "cancel")) return false;
  const live = _LIVE.get(wid);
  if (live) {
    live[name] = true;
    return true;
  }
  const wf = load(wid);
  if (!wf) return false;
  wf["status"] = name === "cancel" ? "cancelled" : "paused";
  wf["error"] = name === "cancel" ? "已取消" : "已暂停";
  save(wf);
  return true;
}

function emitWf(wf: Dict, emit?: EmitFn | null): void {
  if (!emit) return;
  try {
    emit({
      type: "workflow",
      id: wf["id"],
      name: wf["name"],
      status: wf["status"],
      used: { ...(isDict(wf["used"]) ? wf["used"] : {}) },
      steps: stepsOf(wf).map((s) => ({
        id: s["id"],
        type: s["type"],
        status: s["status"],
        ms: s["ms"] || 0,
        tokens: s["tokens"] || 0,
        error: String(s["error"] || "").slice(0, 120),
      })),
    });
  } catch {
    /* 事件回调失败不影响编排 */
  }
}

function overBudget(wf: Dict, t0: number): boolean {
  const b = isDict(wf["budget"]) ? wf["budget"] : {};
  const used = isDict(wf["used"]) ? wf["used"] : {};
  if (b["tokens"] && intOr(used["tokens"]) >= intOr(b["tokens"])) return true;
  if (b["seconds"] && (nowSec() - t0) >= intOr(b["seconds"])) return true;
  return false;
}

/** 写 / 命令 / 脚本 / 子代理：串行，避免并发改树或抢审批。 */
function needsSerial(node: Dict): boolean {
  const typ = node["type"];
  if (typ === "command" || typ === "script" || typ === "explore"
    || typ === "loop" || typ === "map" || typ === "condition") {
    return true;
  }
  if (typ === "tool") {
    const name = String(node["tool"] ?? "");
    return WRITE_TOOLS.has(name) || RUN_TOOLS.has(name) || SHELL_TOOLS.has(name)
      || GIT_WRITE_TOOLS.has(name) || COMPUTER_TOOLS.has(name);
  }
  return false;
}

/** 返回下一批可执行节点；顺带把依赖失败 / 条件不满足的节点标成 skipped。 */
export function ready(wf: Dict): Dict[] {
  const byId: Record<string, Dict> = {};
  for (const s of stepsOf(wf)) {
    const id = s["id"];
    if (typeof id === "string") byId[id] = s;
  }
  const out: Dict[] = [];
  for (const s of stepsOf(wf)) {
    if (s["status"] !== "pending") continue;
    const deps: Dict[] = [];
    for (const nRaw of arrOf(s["needs"])) {
      const dep = byId[String(nRaw)];
      if (dep) deps.push(dep);
    }
    if (deps.some((d) => d["status"] === "failed") && !s["always"]) {
      s["status"] = "skipped";
      s["output"] = "（依赖失败，已跳过）";
      continue;
    }
    if (deps.some((d) => d["status"] !== "done" && d["status"] !== "skipped"
      && d["status"] !== "failed")) {
      continue;
    }
    if (!whenOk(s["when"], wf)) {
      s["status"] = "skipped";
      s["output"] = "（条件不满足，已跳过）";
      continue;
    }
    out.push(s);
  }
  return out;
}

/** 全部跑完后收敛整体状态：completed / failed / blocked。 */
export function settle(wf: Dict): string {
  const sts = stepsOf(wf).map((s) => s["status"]);
  if (sts.every((x) => x === "done" || x === "skipped")) return "completed";
  if (sts.some((x) => x === "failed")) return "failed";
  return "blocked";
}

async function drive(
  wf: Dict,
  execNode: ExecNode,
  emit: EmitFn | null | undefined,
  stopEvent: StopEvent,
  cfg: Dict | null | undefined,
): Promise<Dict> {
  const conf: Dict = cfg || {};
  const wid = String(wf["id"]);
  _LIVE.set(wid, { pause: false, cancel: false });
  const t0 = nowSec();
  const maxPar = Math.max(1, intOr(conf["max_parallel"], MAX_PARALLEL) || MAX_PARALLEL);
  try {
    for (;;) {
      const live = _LIVE.get(wid) || { pause: false, cancel: false };
      if (live.cancel) {
        wf["status"] = "cancelled";
        wf["error"] = "已取消";
        break;
      }
      if (stopEvent?.isSet()) {
        // 用户点了停止 ≠ 取消：保留断点，之后可以 resume
        wf["status"] = "interrupted";
        wf["error"] = "用户已停止";
        break;
      }
      if (live.pause) {
        wf["status"] = "paused";
        wf["error"] = "已暂停";
        break;
      }
      if (overBudget(wf, t0)) {
        wf["status"] = "paused";
        wf["error"] = "超出预算，已暂停";
        break;
      }
      let batch = ready(wf);
      if (!batch.length) {
        wf["status"] = settle(wf);
        break;
      }
      batch = batch.slice(0, maxPar);
      if (batch.some(needsSerial)) batch = batch.slice(0, 1);
      for (const s of batch) {
        s["status"] = "running";
        s["attempts"] = intOr(s["attempts"]) + 1;
        s["started_at"] = nowSec();
      }
      save(wf);
      emitWf(wf, emit);
      let outs: Dict[];
      if (batch.length === 1) {
        outs = [await execOne(batch[0], wf, execNode)];
      } else {
        outs = await Promise.all(batch.map((n) => execOne(n, wf, execNode)));
      }
      for (let i = 0; i < batch.length; i++) applyTokens(batch[i], outs[i], wf);
      save(wf);
      emitWf(wf, emit);
    }
  } catch (e) {
    wf["status"] = "failed";
    wf["error"] = `引擎异常：${errMsg(e)}`;
  } finally {
    _LIVE.delete(wid);
    save(wf);
    emitWf(wf, emit);
  }
  wf["ok"] = wf["status"] === "completed";
  return wf;
}

/** 把 items 解析成数组：支持 JSON 字符串、模板引用、行文本。 */
function resolveItems(v: unknown, wf: Dict): unknown[] {
  if (typeof v === "string") {
    const s = String(render(v, wf)).trim();
    try {
      const data: unknown = JSON.parse(s);
      return Array.isArray(data) ? data : [];
    } catch {
      return s.split(/\r\n|\r|\n/).map((x) => x.trim()).filter((x) => !!x);
    }
  }
  if (Array.isArray(v)) return renderValue(v, wf) as unknown[];
  return [];
}

function loopOutput(children: Dict[]): string {
  try {
    return JSON.stringify(children).slice(0, MAX_OUTPUT);
  } catch {
    return children.map((c) => String(c["output"] || "")).join("\n").slice(0, MAX_OUTPUT);
  }
}

/** 按顺序执行一组子步骤；子步骤之间可用 {{id.output}} 互相引用。 */
async function execSubSteps(steps: Dict[], wf: Dict, execNode: ExecNode): Promise<Dict[]> {
  if (!steps.length) return [];
  const old = wf["__sub"];
  wf["__sub"] = Object.fromEntries(steps.map((s) => [String(s["id"]), s]));
  try {
    for (const s of steps) {
      await execOne(s, wf, execNode);
      if (s["status"] === "failed") break;
    }
    return steps;
  } finally {
    if (old === undefined || old === null) delete wf["__sub"];
    else wf["__sub"] = old;
  }
}

async function execCondition(node: Dict, wf: Dict, execNode: ExecNode): Promise<Dict> {
  const branch = whenOk(node["cond"] || "true", wf)
    ? arrOf(node["then"]).filter(isDict)
    : arrOf(node["else"]).filter(isDict);
  const steps = await execSubSteps(branch, wf, execNode);
  const ok = steps.every((s) => s["status"] === "done");
  return {
    ok,
    output: steps.length ? (steps[steps.length - 1]["output"] ?? "") : "",
    error: ok ? "" : "分支执行失败",
  };
}

/** 对 items 逐项执行 steps；max_iterations 上限，until 提前结束，children 支持 resume。 */
async function execLoop(node: Dict, wf: Dict, execNode: ExecNode): Promise<Dict> {
  const items = resolveItems(node["items"], wf);
  const maxIt = Math.max(1, Math.min(intOr(node["max_iterations"], 20) || 20, 100));
  const until = node["until"] || "";
  let children = node["children"];
  if (!Array.isArray(children)) {
    children = [];
    node["children"] = children;
  }
  const kids = children as Dict[];
  const startI = kids.length;
  for (let i = startI; i < Math.min(items.length, maxIt); i++) {
    wf["__vars"] = { item: items[i], index: i };
    const steps = await execSubSteps(arrOf(node["steps"]).filter(isDict), wf, execNode);
    const ok = steps.every((s) => s["status"] === "done");
    kids.push({
      index: i,
      item: items[i],
      ok,
      output: (steps.length ? String(steps[steps.length - 1]["output"] || "") : "").slice(0, 2000),
    });
    if (!ok && node["on_error"] !== "continue") {
      delete wf["__vars"];
      return { ok: false, error: `第 ${i + 1} 次迭代失败`, output: loopOutput(kids) };
    }
    if (until && whenOk(until, wf)) break;
  }
  delete wf["__vars"];
  return { ok: true, output: loopOutput(kids) };
}

/** 对 items 扇出同一个子节点；parallel 控制并发，collect=list/join。 */
async function execMap(node: Dict, wf: Dict, execNode: ExecNode): Promise<Dict> {
  const items = resolveItems(node["items"], wf);
  const tpl = isDict(node["node"]) ? node["node"] : {};
  const par = Math.max(1, Math.min(intOr(node["parallel"], 4) || 4, 16));

  const one = async (i: number): Promise<Dict> => {
    const sub = subSteps([tpl], `m${i}_`, 1);
    if (!sub.length) {
      return {
        index: i, item: items[i], ok: false, output: "",
        error: "map.node 不是可执行节点",
      };
    }
    const wf2: Dict = { ...wf, __vars: { item: items[i], index: i } };
    const s = sub[0];
    await execOne(s, wf2, execNode);
    return {
      index: i,
      item: items[i],
      ok: s["status"] === "done",
      output: s["output"] || "",
      error: s["error"] || "",
    };
  };

  const recs: Dict[] = new Array(items.length);
  if (par <= 1 || items.length <= 1) {
    for (let i = 0; i < items.length; i++) recs[i] = await one(i);
  } else {
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        recs[i] = await one(i);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(par, items.length) }, () => worker()),
    );
  }
  node["children"] = recs;
  const ok = recs.every((r) => r["ok"]);
  const output = node["collect"] === "join"
    ? recs.filter((r) => r["ok"]).map((r) => String(r["output"] || "")).join("\n")
    : JSON.stringify(recs);
  return { ok, output, error: ok ? "" : "部分 map 分支失败" };
}

async function execOne(node: Dict, wf: Dict, execNode: ExecNode): Promise<Dict> {
  const started = nowSec();
  const tries = 1 + Math.max(0, intOr(node["retries"]));
  let out: Dict = {};
  for (let i = 0; i < tries; i++) {
    node["retries_used"] = i;
    try {
      if (node["type"] === "verify") {
        out = verify(node, wf);
      } else if (node["type"] === "final") {
        const tpl = node["template"] || defaultFinal(wf);
        out = { ok: true, output: render(tpl, wf) };
      } else if (node["type"] === "condition") {
        out = await execCondition(node, wf, execNode);
      } else if (node["type"] === "loop") {
        out = await execLoop(node, wf, execNode);
      } else if (node["type"] === "map") {
        out = await execMap(node, wf, execNode);
      } else {
        out = (await execNode(renderNode(node, wf), wf)) || {
          ok: false, error: "节点执行器没有返回结果",
        };
      }
    } catch (e) {
      out = { ok: false, error: `节点异常：${errMsg(e)}` };
    }
    if (out["ok"] || out["no_retry"]) break;
    if (i + 1 < tries) await sleep(Math.min(2000, 400 * (i + 1)));
  }
  node["ms"] = Math.trunc((nowSec() - started) * 1000);
  node["tokens"] = Math.max(0, intOr(out["tokens"]));
  const rawText = out["output"] ? out["output"] : (out["text"] ? out["text"] : "");
  let text = String(rawText ?? "");
  if (text.length > MAX_OUTPUT) {
    text = text.slice(0, MAX_OUTPUT) + `\n…（输出超长已截断，共 ${text.length} 字）`;
  }
  node["output"] = text;
  node["ok"] = Boolean(out["ok"]);
  node["status"] = node["ok"] ? "done" : "failed";
  node["error"] = node["ok"] ? "" : String(out["error"] || "失败").slice(0, 300);
  node["exit_code"] = out["exit_code"] ?? null;
  node["files"] = arrOf(out["files"]).map((x) => String(x)).slice(0, 20);
  return node;
}

/** 节点状态已由 execOne 写回 node；这里只累计整批 token。 */
function applyTokens(_node: Dict, out: Dict | undefined, wf: Dict): void {
  if (!isDict(wf["used"])) wf["used"] = {};
  const used = wf["used"] as Dict;
  used["tokens"] = intOr(used["tokens"]) + intOr(out?.["tokens"]);
}

function defaultFinal(wf: Dict): string {
  const lines: string[] = [];
  for (const s of stepsOf(wf)) {
    if (s["status"] === "done" && s["output"]) {
      lines.push(`[${String(s["id"])}] ${String(s["output"]).slice(0, 1200)}`);
    }
  }
  return lines.join("\n\n") || "（没有产出）";
}

/** 对齐 Python os.path.normcase：Windows 下转小写并统一反斜杠。 */
function normcase(p: string): string {
  return process.platform === "win32" ? p.toLowerCase().replace(/\//g, "\\") : p;
}

function safeJoin(sandbox: unknown, rel: unknown): string | null {
  const root = resolve(String(sandbox || "."));
  const full = resolve(root, String(rel || ""));
  const rootN = normcase(root);
  const fullN = normcase(full);
  if (fullN !== rootN && !fullN.startsWith(rootN + sep)) return null;
  return full;
}

function verify(node: Dict, wf: Dict): Dict {
  const sandbox = wf["_sandbox"] || "";
  const fails: string[] = [];
  const lines: string[] = [];
  for (const c of arrOf(node["checks"]).filter(isDict)) {
    const path = String(render(String(c["path"] || ""), wf));
    const full = safeJoin(sandbox, path);
    if (full === null) {
      fails.push(`${path}：路径越出沙箱`);
      continue;
    }
    const exists = existsSync(full);
    const want = c["exists"];
    if (want === true && !exists) {
      fails.push(`${path}：不存在`);
      continue;
    }
    if (want === false && exists) {
      fails.push(`${path}：不应存在`);
      continue;
    }
    if (!exists) {
      lines.push(`${path}：不存在（符合预期）`);
      continue;
    }
    let text: string;
    try {
      text = readFileSync(full, "utf8").slice(0, 200000);
    } catch (e) {
      fails.push(`${path}：读取失败 ${errMsg(e)}`);
      continue;
    }
    const before = fails.length;
    for (const key of ["contains", "not_contains"]) {
      const pat = String(render(String(c[key] || ""), wf));
      if (!pat) continue;
      const hit = text.includes(pat);
      if (key === "contains" && !hit) {
        fails.push(`${path}：缺少「${pat.slice(0, 40)}」`);
      } else if (key === "not_contains" && hit) {
        fails.push(`${path}：仍含「${pat.slice(0, 40)}」`);
      }
    }
    const rx = c["regex"];
    if (rx) {
      try {
        if (!new RegExp(String(rx)).test(text)) {
          fails.push(`${path}：正则未命中 ${String(rx).slice(0, 40)}`);
        }
      } catch {
        fails.push(`${path}：正则非法 ${String(rx).slice(0, 40)}`);
      }
    }
    if (fails.length === before) lines.push(`${path}：通过`);
  }
  const ok = fails.length === 0;
  const body = [...lines, ...fails.map((x) => "✗ " + x)];
  return { ok, output: body.join("\n"), error: ok ? "" : fails.slice(0, 5).join("；") };
}

// ---------------------------------------------------------------- 给模型看

function clip(text: unknown, n: number): string {
  const t = String(text ?? "");
  return t.length <= n ? t : t.slice(0, Math.max(0, n - 1)) + "…";
}

/** 压成给主模型的一小段：状态 + 每节点一行 + 最终产出。 */
export function summaryText(wfIn: Dict | null | undefined): string {
  const wf: Dict = wfIn || {};
  if (wf["error"] && !stepsOf(wf).length) return `【工作流】${String(wf["error"])}`;
  const used = isDict(wf["used"]) ? wf["used"] : {};
  const lines = [
    `【工作流】${String(wf["id"] || "")} ${String(wf["name"] || "")} · `
    + `${String(wf["status"] || "?")}（${intOr(used["tokens"])} token）`,
  ];
  for (const s of stepsOf(wf)) {
    const extra: string[] = [];
    if (s["ms"]) extra.push(`${(Number(s["ms"]) / 1000).toFixed(1)}s`);
    if (s["tokens"]) extra.push(`${intOr(s["tokens"])}tok`);
    if (s["status"] === "failed" && s["error"]) extra.push(String(s["error"]).slice(0, 80));
    lines.push(`[${String(s["id"])}/${String(s["type"])}]`
      + `${MARK[String(s["status"])] ?? "?"} ${extra.join(" ")}`);
  }
  let final = "";
  for (const s of stepsOf(wf)) {
    if (s["type"] === "final" && s["output"]) {
      final = String(s["output"]);
      break;
    }
  }
  if (final) lines.push("最终：\n" + clip(final, 1500));
  if (wf["error"]) lines.push(`原因：${String(wf["error"])}`);
  if (["paused", "interrupted", "blocked", "failed"].includes(String(wf["status"]))) {
    lines.push(`提示：workflow_status("${String(wf["id"])}") 看节点输出；`
      + `workflow_resume("${String(wf["id"])}") 从断点继续；workflow_cancel 放弃。`);
  }
  return clip(lines.join("\n"), 4000);
}

/** 带节点输出的详细视图（每个节点最多 800 字）。 */
export function statusText(wfIn: Dict | null | undefined): string {
  const wf: Dict = wfIn || {};
  if (!wf || !Object.keys(wf).length) return "【工作流】没有找到这个工作流。";
  const lines = summaryText(wf).split("\n");
  const body = [`【工作流详情】${String(wf["id"] || "")}`];
  for (const s of stepsOf(wf)) {
    body.push(`[${String(s["id"])}/${String(s["type"])}]${MARK[String(s["status"])] ?? "?"}`);
    if (s["output"]) {
      body.push("  " + clip(s["output"], 800).replace(/\n/g, "\n  "));
    }
    if (s["error"]) body.push("  错误：" + String(s["error"]).slice(0, 300));
  }
  return clip([lines[0], ...body].join("\n"), 8000);
}
