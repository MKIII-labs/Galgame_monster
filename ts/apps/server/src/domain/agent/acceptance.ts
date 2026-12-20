/**
 * 验收契约与计划投影：对齐 app/api/chat_accept.py 与 chat.py 的 _acceptance_handle。
 *
 * 只做结构校验 / 文本投影 / 断言计算；工具执行由调用方注入 runner。
 */
import { pyDumps } from "../llm/providers.ts";
import * as taskState from "../taskState.ts";
import { arrOf, isDict } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const ACCEPT_SAFE = new Set(["check_code", "read_file", "search_files", "search_code", "git_diff",
  "render_check", "visual_check", "see_image", "image_compare",
  "image_analyze", "asset_scan", "asset_validate", "mesh_inspect", "render_views", "geometry_compare", "scene_assert", ]);
const ACCEPT_TOOLS = new Set([...ACCEPT_SAFE, "run_command"]);
const TOOL_ALIASES: Record<string, string> = {
  read: "read_file", readfile: "read_file", cat: "read_file", grep: "search_code", rg: "search_code",
  glob: "search_files", find: "search_files", ls: "search_files", search: "search_files",
  bash: "run_command", shell: "run_command", exec: "run_command", run: "run_command",
};
function normTool(tool: unknown): string {
  const t = String(tool ?? "").trim();
  if (!t) return "";
  return TOOL_ALIASES[t.toLowerCase()] ?? t;
}
const METRIC_MARKERS = ["__VISUAL_METRICS__", "__ASSET_METRICS__", "__IMAGE_METRICS__", "__MESH_METRICS__",
  "__GEOMETRY_METRICS__", "__SCENE_METRICS__", ];
function acceptanceMetrics(text: unknown): Dict {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    for (const marker of METRIC_MARKERS) {
      if (!line.startsWith(marker)) continue;
      try {
        const obj = JSON.parse(line.slice(marker.length).trim());
        if (isDict(obj)) return obj;
      } catch {
        continue;
      }
    }
  }
  return {};
}
/**
 * 从 render_check / visual_check 的报告里抽出仍未处理的真实问题。
 *
 * 只算会直接影响交付的：运行时 / 控制台错误、资源失败、字号过小、点击区过小、
 * 对比度不足、遮挡、零尺寸容器、横向溢出。长页面的纵向「溢出首屏」不算缺陷。
 */
export function renderResidualIssues(text: unknown): string[] {
  const raw = String(text ?? "");
  const out: string[] = [];
  const vp = /视口\s*(\d{2,5})\s*[x×]\s*(\d{2,5})/i.exec(raw);
  const vw = vp ? Number(vp[1]) : 0;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const rt = /^运行时\s*\/\s*控制台（(\d+)\s*条/.exec(line);
    if (rt) {
      let hasErr = false;
      for (let j = i + 1; j < lines.length && lines[j].startsWith("  - "); j += 1) {
        const item = lines[j].trim();
        if (/^-\s*(error|promise):/i.test(item)) {
          hasErr = true;
          out.push("运行时错误 " + item.replace(/^-\s*/, "").slice(0, 100));
        }
      }
      if (Number(rt[1]) > 0 && !hasErr) out.push(`运行时 / 控制台有 ${rt[1]} 条日志`);
      continue;
    }
    const vq = /控制台错误\s*(\d+)\s*·.*?资源失败\s*(\d+)/.exec(line);
    if (vq) {
      if (Number(vq[1]) > 0) out.push(`控制台错误 ${vq[1]}`);
      if (Number(vq[2]) > 0) out.push(`资源失败 ${vq[2]}`);
      continue;
    }
    const sec = /^(溢出首屏|被遮挡|字号过小|对比度不足|点击区过小|零尺寸容器)（(\d+)）[：:]?$/.exec(line);
    if (!sec) continue;
    const kind = sec[1];
    const count = Number(sec[2]);
    if (kind === "溢出首屏") {
      let horiz = 0;
      for (let j = i + 1; j < lines.length && lines[j].startsWith("  - "); j += 1) {
        const m = /右\/下\s*(\d+)\/(\d+)/.exec(lines[j]);
        if (m && vw > 0 && Number(m[1]) > vw + 2) horiz += 1;
      }
      if (horiz > 0) out.push(`横向溢出 ${horiz} 处`);
    } else if (count > 0) {
      out.push(`${kind} ${count} 处`);
    }
  }
  return [...new Set(out)];
}
const METRIC_CHECKS: Record<string, [string, ">=" | "<="]> = {
  fps_min: ["fps", ">="], fps_max: ["fps", "<="],
  console_errors_max: ["console_errors", "<="], resource_errors_max: ["resource_errors", "<="],
  draw_calls_max: ["draw_calls", "<="], sharpness_min: ["sharpness", ">="],
  contrast_min: ["contrast", ">="], blank_score_max: ["blank_score", "<="],
  ssim_min: ["ssim", ">="], missing_max: ["missing", "<="],
  unreadable_max: ["unreadable", "<="], duplicates_max: ["duplicates", "<="],
  score_min: ["score", ">="], iou_min: ["iou", ">="],
  aspect_delta_max: ["aspect_delta", "<="], palette_delta_max: ["palette_delta", "<="],
  edge_delta_max: ["edge_delta", "<="], fill_delta_max: ["fill_delta", "<="],
  grid_max: ["grid_max", "<="], triangles_min: ["triangles", ">="],
  triangles_max: ["triangles", "<="], vertices_max: ["vertices", "<="],
  materials_max: ["materials", "<="], textures_max: ["textures", "<="],
  degenerate_max: ["degenerate", "<="], missing_textures_max: ["missing_textures", "<="],
  missing_files_max: ["missing_files", "<="], normals_missing_max: ["normals_missing", "<="],
  uv_missing_max: ["uv_missing", "<="], bbox_x_max: ["bbox_x", "<="],
  bbox_y_max: ["bbox_y", "<="], bbox_z_max: ["bbox_z", "<="],
  view_score_min: ["view_score_min", ">="], view_iou_min: ["view_iou", ">="],
  view_ssim_min: ["view_ssim", ">="], views_failed_max: ["views_failed", "<="],
  scene_failed_max: ["failed", "<="], scene_passed_min: ["passed", ">="],
  scene_objects_min: ["objects", ">="], scene_lights_min: ["lights", ">="], scene_triangles_max: ["triangles", "<="],
};
/** Python str() 的数值写法（整数原样，小数保留）。 */
function pyNumStr(v: unknown): string {
  return String(v);
}
/** 执行 expect 断言，返回 [ok, 说明]。 */
function acceptanceExpect(expIn: unknown, text: unknown): [boolean, string] {
  const exp = isDict(expIn) ? expIn : {};
  let ok = true;
  const notes: string[] = [];
  if ("contains" in exp && !String(text ?? "").includes(String(exp["contains"]))) {
    ok = false;
    notes.push(`缺少 '${String(exp["contains"])}'`);
  }
  if ("not_contains" in exp && String(text ?? "").includes(String(exp["not_contains"]))) {
    ok = false;
    notes.push(`出现了 '${String(exp["not_contains"])}'`);
  }
  if ("regex" in exp) {
    try {
      if (!new RegExp(String(exp["regex"])).test(String(text ?? ""))) {
        ok = false;
        notes.push("正则未命中");
      }
    } catch {
      ok = false;
      notes.push("正则非法");
    }
  }
  if ("no_render_issues" in exp && Boolean(exp["no_render_issues"])) {
    const issues = renderResidualIssues(text);
    if (issues.length) {
      ok = false;
      notes.push("渲染自检仍有问题：" + issues.slice(0, 6).join("；"));
    }
  }
  const metrics = acceptanceMetrics(text);
  for (const [key, [name, op]] of Object.entries(METRIC_CHECKS)) {
    if (!(key in exp)) continue;
    const gotRaw = metrics[name];
    if (!(name in metrics) || gotRaw === null || gotRaw === undefined) {
      ok = false;
      notes.push(`没有指标 ${name}`);
      continue;
    }
    const want = Number(exp[key]);
    const got = Number(gotRaw);
    if (!Number.isFinite(want) || !Number.isFinite(got)) {
      ok = false;
      notes.push(`${key} 不是数字`);
      continue;
    }
    if ((op === ">=" && got < want) || (op === "<=" && got > want)) {
      ok = false;
      notes.push(`${name}=${pyNumStr(gotRaw)} 未达 ${op} ${pyNumStr(exp[key])}`);
    }
  }
  return [ok, notes.join("；")];
}
/** 会话里的验收项；给了 scope 就只返回当前任务作用域内的。 */
export function acceptanceCriteria(s: Dict, scope: string | null = null): Dict[] {
  const contract = isDict(s["acceptance"]) ? s["acceptance"] : null;
  if (!contract) return [];
  if (scope !== null) {
    if (!("scope" in contract)) return [];
    if (String(contract["scope"] ?? "") !== String(scope ?? "")) return [];
  }
  return arrOf(contract["criteria"]).filter(isDict);
}
/** 当前任务作用域：有计划的用计划目标，没有计划用空串（同会话内共享）。 */
export function acceptanceScope(plan: unknown): string {
  const p = isDict(plan) ? plan : {};
  return String(p["goal"] ?? "").trim().slice(0, 400);
}
/** 计划目标变更后把已有验收契约绑定到新目标：保留已登记的验收项，避免按 scope 静默失效。 */
export function syncAcceptanceScope(s: Dict, newScope: string): boolean {
  const contract = isDict(s["acceptance"]) ? s["acceptance"] : null;
  if (!contract) return false;
  const criteria = arrOf(contract["criteria"]).filter(isDict);
  if (!criteria.length) return false;
  const scope = String(newScope ?? "").trim().slice(0, 400);
  if (String(contract["scope"] ?? "") === scope) return false;
  s["acceptance"] = { ...contract, scope, updated_at: Date.now() / 1000 };
  return true;
}
function acceptanceStatusText(s: Dict): string {
  const criteria = acceptanceCriteria(s);
  if (!criteria.length) return "当前没有验收项。";
  const passed = criteria.filter((c) => c["status"] === "passed").length;
  const marks: Record<string, string> = {
    passed: "✓", failed: "✗", manual: "…", pending: "·",
  };
  const lines = [
    `验收项：${criteria.length} 条（通过 ${passed}，未完成 ${criteria.length - passed}）`,
  ];
  for (const c of criteria) {
    const st = String(c["status"] || "pending");
    const chk = isDict(c["check"]) ? c["check"] : {};
    const ev = String(c["evidence"] ?? "");
    lines.push(`  ${marks[st] ?? "·"} ${String(c["id"] ?? "")} [${st}] ${String(c["text"] ?? "")}`
      + ` — ${String(chk["tool"] ?? "")}(${pyDumps(chk["args"] ?? {}).slice(0, 120)})`
      + (ev ? "；证据：" + ev.slice(0, 120) : ""));
  }
  lines.push("run 跑安全只读项；run_command 类在主循环执行后 record。");
  return lines.join("\n");
}
/** 把一条验收项收敛成内部结构；失败返回 [null, 原因]。 */
function acceptanceNormCriterion(c: unknown, i = 1,): [Dict | null, string] {
  if (!isDict(c)) return [null, `第 ${i} 条不是对象。`];
  const text = String(c["text"] ?? "").trim();
  const check = isDict(c["check"]) ? c["check"] : {};
  const tool = normTool(check["tool"]);
  const cargs = isDict(check["args"]) ? check["args"] : {};
  if (!text || !tool) return [null, `第 ${i} 条缺少 text 或 check.tool。`];
  if (!ACCEPT_TOOLS.has(tool)) {
    return [null, `第 ${i} 条的 check.tool 不支持：${tool}（可用：${[...ACCEPT_TOOLS].sort().join("、")}）`];
  }
  const exp = isDict(c["expect"]) ? c["expect"] : {};
  if (["read_file", "search_files", "search_code", "git_diff"].includes(tool)
    && !["contains", "not_contains", "regex"].some((k) => k in exp)) {
    return [null, `第 ${i} 条是读取类检查，expect 至少要给 contains / not_contains / regex，`
      + "否则「能读到」不算验收。"];
  }
  if (tool === "render_check" || tool === "visual_check") {
    if (cargs["screenshot"] === false || String(cargs["screenshot"]).toLowerCase() === "false") {
      return [null, `第 ${i} 条是视觉自检，args 不能传 screenshot:false（没有截图无法验收）。`];
    }
  }
  const cid = String(c["id"] ?? `a${i}`).trim();
  if (!cid) return [null, `第 ${i} 条的 id 为空。`];
  return [{
    id: cid, text: text.slice(0, 400), check: { tool, args: cargs }, expect: exp, status: "pending", evidence: "",
  }, ""];
}
export function acceptanceSuggestMsg(): string {
  return "（系统·验收提醒）这是多步交付任务，但还没有机检验收项。"
    + "可以先用 acceptance(action=\"set\") 补 1–5 条：写清「验证什么」"
    + "「用哪个工具/命令检查」「期望结果」；"
    + "也可以直接继续 —— 收尾时会有独立的验收子代理按实际产物核对。"
    + "如果中途发现验收标准已经过时，用 acceptance(action=\"revise\") 改，"
    + "不要硬凑一个没意义的通过。";
}
export function acceptanceNudgeMsg(pending: Dict[]): string {
  const names = pending.slice(0, 5).map((c) => String(c["id"] ?? "?")).join("、");
  return `（系统·验收未完成）还有 ${pending.length} 条未通过/未记录：${names}。`
    + "先 acceptance(action=\"status\") 查看；安全只读项用 acceptance(action=\"run\")，"
    + "run_command 类在主循环跑完后用 acceptance(action=\"record\", id=..., passed=..., "
    + "evidence=...)。确实无法机检的项，请在最终回答里说明原因。";
}
interface AcceptanceCtx {
  sandbox: string;
  agentOn: boolean;
  scope: string;
  /** 执行一个只读 / 检查工具；未实现返回 null。允许异步（扩展工具是 Promise）。 */
  runTool?: (tool: string, args: Dict) => string | null | Promise<string | null>;
  resultOk?: (tool: string, text: string) => boolean;
}
/** acceptance 工具：定义 / 修订 / 执行 / 记录 / 查看 / 清空验收项。 */
export async function acceptanceHandle(s: Dict, argsIn: unknown, ctx: AcceptanceCtx,): Promise<[string, boolean]> {
  const args = isDict(argsIn) ? argsIn : {};
  const act = String(args["action"] ?? "status").trim().toLowerCase();
  let contract = isDict(s["acceptance"]) ? (s["acceptance"] as Dict) : {};
  let criteria = arrOf(contract["criteria"]).filter(isDict);
  if (act === "clear") {
    delete s["acceptance"];
    taskState.setAcceptance(s, []);
    return ["已清空验收项。", true];
  }
  if (act === "set") {
    const raw = args["criteria"];
    if (!Array.isArray(raw) || !raw.length) return ["❌ acceptance(set) 需要 criteria 数组（1–12 条）。", false];
    if (raw.length > 12) return ["❌ 验收项最多 12 条，请合并。", false];
    const out: Dict[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < raw.length; i += 1) {
      const [item, err] = acceptanceNormCriterion(raw[i], i + 1);
      if (err || !item) return ["❌ " + err, false];
      const id = String(item["id"]);
      if (seen.has(id)) return [`❌ 第 ${i + 1} 条的 id 重复：${id}`, false];
      seen.add(id);
      out.push(item);
    }
    contract = { ...contract, criteria: out, scope: ctx.scope ?? "", updated_at: Date.now() / 1000 };
    s["acceptance"] = contract;
    taskState.setAcceptance(s, out);
    return [`已登记 ${out.length} 条验收项。\n${acceptanceStatusText(s)}`, true];
  }
  if (act === "record") {
    const cid = String(args["id"] ?? "").trim();
    if (!cid) return ["❌ acceptance(record) 需要 id。", false];
    const passed = args["passed"];
    if (typeof passed !== "boolean") return ["❌ passed 必须是 true / false。", false];
    const ev = String(args["evidence"] ?? "").trim();
    if (!ev) return ["❌ record 需要 evidence（命令输出 / 检查结果摘要）。", false];
    for (const c of criteria) {
      if (String(c["id"] ?? "") !== cid) continue;
      c["status"] = passed ? "passed" : "failed";
      c["evidence"] = ev.slice(0, 500);
      contract = { ...contract, criteria, updated_at: Date.now() / 1000 };
      s["acceptance"] = contract;
      return [`已记录 ${cid}：${passed ? "通过" : "失败"}。\n${acceptanceStatusText(s)}`, true];
    }
    return [`❌ 没有这个验收项：${cid}`, false];
  }
  if (act === "revise") {
    const cid = String(args["id"] ?? "").trim();
    if (!cid) return ["❌ acceptance(revise) 需要 id。", false];
    const reason = String(args["reason"] ?? "").trim();
    if (!reason) return ["❌ revise 需要 reason：说明为什么原验收标准不再适用。", false];
    const idx = criteria.findIndex((c) => String(c["id"] ?? "") === cid);
    if (idx < 0) return [`❌ 没有这个验收项：${cid}`, false];
    const old = criteria[idx];
    let actionTxt: string;
    if (args["drop"]) {
      criteria.splice(idx, 1);
      actionTxt = "已移除";
    } else {
      const patch: Dict = { ...old };
      for (const k of ["text", "check", "expect"]) {
        if (args[k] !== null && args[k] !== undefined) patch[k] = args[k];
      }
      const [item, err] = acceptanceNormCriterion(patch, idx + 1);
      if (err || !item) return ["❌ " + err, false];
      item["id"] = cid;
      criteria[idx] = item;
      actionTxt = "已更新";
    }
    const history = arrOf(contract["history"]).filter(isDict).slice(-19);
    history.push({
      id: cid, action: actionTxt, reason: reason.slice(0, 200), at: Date.now() / 1000,
    });
    contract = {...contract, criteria, history, updated_at: Date.now() / 1000,
    };
    s["acceptance"] = contract;
    taskState.setAcceptance(s, criteria);
    return [`${actionTxt}验收项 ${cid}：${reason.slice(0, 120)}。\n${acceptanceStatusText(s)}`, true];
  }
  if (act === "run") {
    if (!criteria.length) return ["还没有验收项。先用 acceptance(action=\"set\") 定义。", false];
    if (!ctx.agentOn || !ctx.sandbox) return ["❌ 自动验收需要先开启 Agent 并设置沙箱。", false];
    let changed = false;
    for (const c of criteria) {
      if (c["status"] === "passed") continue;
      const check = isDict(c["check"]) ? c["check"] : {};
      const tool = normTool(check["tool"]);
      const cargs = isDict(check["args"]) ? check["args"] : {};
      if (tool === "run_command") {
        c["status"] = "manual";
        c["evidence"] = "命令类检查需要在主循环执行，再用 "
          + "acceptance(action=\"record\") 记录结果。";
        changed = true;
        continue;
      }
      if (!ACCEPT_SAFE.has(tool)) {
        c["status"] = "failed";
        c["evidence"] = `不支持自动执行：${tool}`;
        changed = true;
        continue;
      }
      let text = "";
      try {
        text = (ctx.runTool ? await ctx.runTool(tool, cargs) : null)
          ?? `❌ 工具不可用：${tool}`;
      } catch (e) {
        text = `❌ 验收检查执行失败：${(e as Error).message}`;
      }
      const okTool = ctx.resultOk ? ctx.resultOk(tool, text) : !text.trimStart().startsWith("❌");
      const exp = isDict(c["expect"]) ? c["expect"] : {};
      const [expOk, why] = acceptanceExpect(exp, text);
      const ok = okTool && expOk;
      c["status"] = ok ? "passed" : "failed";
      let ev = text.replace(/\n/g, " ").slice(0, 400);
      if (why) ev += "｜" + why;
      c["evidence"] = ev.slice(0, 500);
      changed = true;
    }
    contract = { ...contract, criteria, updated_at: Date.now() / 1000 };
    s["acceptance"] = contract;
    return [acceptanceStatusText(s), changed];
  }
  return [acceptanceStatusText(s), false];
}
// ---------------- 计划投影 ----------------
export function planFingerprint(plan: unknown): unknown[] {
  const p = isDict(plan) ? plan : {};
  const mss = arrOf(p["milestones"]).filter(isDict).map((m) => [String(m["id"] ?? ""), String(m["title"] ?? "")]);
  const steps = arrOf(p["steps"]).filter(isDict)
    .map((s) => [String(s["status"] ?? ""), String(s["text"] ?? ""), String(s["verify"] ?? "")]);
  const rev = Math.trunc(Number(p["revision"] ?? 0) || 0);
  return [rev, mss, steps];
}
/** 最后一条 assistant 消息里的计划（跨轮继承用）。 */
export function latestPlan(s: Dict): Dict | null {
  for (let i = arrOf(s["messages"]).length - 1; i >= 0; i -= 1) {
    const m = arrOf(s["messages"])[i];
    if (!isDict(m) || m["role"] !== "assistant") continue;
    const p = m["plan"];
    return isDict(p) && arrOf(p["steps"]).length ? p : null;
  }
  return null;
}
export function planDoneMilestones(plan: unknown): Record<string, string> {
  const p = isDict(plan) ? plan : {};
  const steps = arrOf(p["steps"]).filter(isDict);
  const out: Record<string, string> = {};
  for (const m of arrOf(p["milestones"]).filter(isDict)) {
    const mid = String(m["id"] ?? "");
    const ss = steps.filter((s) => String(s["milestone"] ?? "") === mid);
    if (ss.length && ss.every((s) => String(s["status"] ?? "") === "done")) out[mid] = String(m["title"] ?? mid);
  }
  return out;
}
export function planAcceptGaps(plan: unknown, criteria: Dict[]): Array<[string, string, string]> {
  const by = new Map<string, Dict>();
  for (const c of criteria ?? []) by.set(String(c["id"] ?? ""), c);
  const gaps: Array<[string, string, string]> = [];
  const p = isDict(plan) ? plan : {};
  for (const s of arrOf(p["steps"]).filter(isDict)) {
    if (String(s["status"] ?? "") !== "done") continue;
    for (const aid of arrOf(s["accept"])) {
      const key = String(aid ?? "");
      if (!key) continue;
      const st = String((by.get(key) ?? {})["status"] ?? "missing");
      if (st !== "passed") gaps.push([String(s["id"] ?? ""), key, st]);
    }
  }
  return gaps;
}
export function planAcceptHint(gaps: Array<[string, string, string]>): string {
  if (!gaps.length) return "";
  const mark: Record<string, string> = {
    pending: "未跑", failed: "未通过", manual: "待记结果", missing: "不存在",
  };
  const bits = gaps.slice(0, 3).map(([sid, aid, st]) =>
    `${sid || "?"} → ${aid}（${mark[st] ?? st}）`);
  const more = gaps.length > 3 ? `；另有 ${gaps.length - 3} 项` : "";
  return `【验收联动】${bits.join("；")}${more}。先 acceptance(action=\"run\") 跑一遍，`
    + "命令类用 record 记录证据；全部通过再推进下一个里程碑。";
}
