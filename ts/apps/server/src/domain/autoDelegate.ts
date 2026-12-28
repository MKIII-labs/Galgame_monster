/**
 * 自动派发：suggest / auto-plan / auto-review 三档。。
 *
 * 三档共用「只读子代理」边界：写入仍只能由主代理显式 delegate 并走审批。
 */
import { listAgents } from "./agentDefs.ts";
import * as delegate from "./delegate.ts";
import type { ExploreCtx } from "./explore.ts";
import { planBrief } from "./agent/plan.ts";
import { asStr as str, isDict } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const READ_TOOLS = new Set(["read_file", "read_files", "list_dir", "search_files", "search_code",
  "repo_map", "code_context", "impact", "find_symbol", "lsp_diagnostics", "lsp_definition", "lsp_references", "lsp_hover",
  "lsp_symbols", "lsp_implementation", "lsp_calls", "check_code",
  "git_status", "git_diff", "git_log", "web_search", "fetch_url", "read_tool_result", ]);
const DELEGATE_TOOLS = new Set(["delegate", "explore", "explore_followup", "workflow_run", ]);
const READ_NUDGE_AT = 4;
const TASK_RE = new RegExp("实现|重构|重写|修复|排查|优化|改造|升级|接入|迁移|新增|添加|删除|拆分|合并"
  + "|整理|清理|设计|编写|写一个|写个|做个|做一个|搭建|部署|跑测试|测试|评审|审查"
  + "|检查|分析|还原|复刻|复现|调研|研究|规划|计划|方案|补上|补全|替换|支持",);
const CONT_RE = /^(继续|接着|然后|往下|下一步|刚才|刚说)|继续做|接着做/;
/** 当前启用且定义没坏的子代理。 */
function enabledAgents(sandbox = ""): Dict[] {
  return listAgents(sandbox).filter((a) => a.enabled && !a.error)
    .map((a) => a as unknown as Dict);
}
/** 系统提示里的「什么时候该派活」块；没有可用代理就返回空串。 */
export function routingBlock(sandbox = ""): string {
  const rows = enabledAgents(sandbox);
  if (!rows.length) return "";
  const lines = ["【自动派发（suggest）】可用子代理（delegate 的 agent 参数）："];
  for (const a of rows) {
    const perm = str(a["permission"]) === "write" ? "可写" : "只读";
    const desc = str(a["description"]).trim();
    lines.push(`- ${str(a["id"])}（${perm}）${desc ? "：" + desc : ""}`);
  }
  lines.push("派活时机：需要同时查 3 个以上互不相关的问题 / 模块（并行派多个 agents）；"
    + "需要独立复核已完成的改动（reviewer）或挑刺（critic）；"
    + "任务明显多阶段、适合串行交接（pipeline）。",);
  lines.push("不该派活：单文件小改、纯问答、已有结论只差一句话。"
    + "派活只是把「读」并行出去——写操作仍由你自己执行；"
    + "implementer 必须显式派发，且每次写入都会走审批。",);
  return lines.join("\n");
}
/** 这条用户消息值不值得先跑一次 planner。 */
export function planWorthy(text: unknown): boolean {
  const t = str(text).trim();
  if (t.length < 8) return false;
  if (CONT_RE.test(t)) return false;
  if (t.startsWith("?")) return false;
  return TASK_RE.test(t);
}
/** 最近一次写入之后连续读了几次；中途派过活就返回 0。 */
export function readStreak(toolLog: unknown): number {
  let n = 0;
  const list = Array.isArray(toolLog) ? toolLog : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const e = list[i];
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const row = e as Dict;
    const name = str(row["tool"]);
    if (DELEGATE_TOOLS.has(name)) return 0;
    if (row["write"]) return n;
    if (READ_TOOLS.has(name)) n += 1;
  }
  return n;
}
/** 连续只读太多次 → 给主代理一段一次性提醒；否则空串。 */
export function routeHint(toolLog: unknown): string {
  if (readStreak(toolLog) < READ_NUDGE_AT) return "";
  return "【自动派发建议】这一轮已经连续做了多次只读调用，还没有派活。"
    + "如果这些调查彼此独立，改用 delegate 并行派给 researcher / planner，"
    + "一次拿回几份结论；已经接近收尾就忽略这条。";
}
/** planner 的任务描述：只要计划草案，不要动手。 */
export function planPrompt(goal: unknown): string {
  return "为用户请求做执行前规划。只读，不要改文件、不要执行命令。\n"
    + `用户请求：\n${str(goal).slice(0, 2000)}\n\n`
    + "先读必要文件确认现状（只做最小必要探索），再输出**严格 JSON**（不要代码围栏、不要额外解释）：\n"
    + '{"goal":"一句话结果目标（交付什么 / 改变什么）","done_when":["3–5 条可判定的完成判据，每条含可观察证据（测试 / 指标 / 产物）"],'
    + '"steps":[{"text":"动词+对象+产出（具体到文件 / 接口）","verify":"可执行的验证方式（命令 / 测试 / 行号 / 指标 / 评审）","files":["主要文件"],"risk":"失败路径或空"}],'
    + '"milestones":[{"title":"用户可见、可独立验收的交付物","done_when":"该里程碑的验收判据（含证据）","steps":[{"text":"...","verify":"...","files":["..."],"risk":"..."}]}],'
    + '"risks":["事前验尸：前 1–3 个最可能失败路径及 if-then 预案"],"decisions":["需要用户拍板的点"]}\n'
    + "结构二选一（至少填一个，不能都空）：只有 1–8 步能完成的中小任务用 steps（milestones 留空）；"
    + "涉及多文件 / 多模块 / 多阶段（如调研→实现→测试→文档）的复杂任务用 milestones（2–6 个，每个 2–6 步，不要只有 1 步的里程碑；steps 留空）。"
    + "不要为凑结构造步骤，也不复述用户请求；没有的字段给空数组。";
}
/** 把 planner 的 JSON 草案解析成 update_plan 的参数；解析失败返回 null。 */
export function plannerPlanArgs(text: unknown): Dict | null {
  let raw = str(text).trim();
  if (!raw) return null;
  raw = raw.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const data = JSON.parse(raw.slice(start, end + 1)) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Dict) : null;
  } catch {
    return null;
  }
}
/** planner 草案 → 注入主上下文的摘要：计划一行 + 风险与待拍板项（不丢原草案里的 risks/decisions）。 */
export function plannerBrief(args: unknown, plan: unknown): string {
  const lines: string[] = [];
  const brief = planBrief(plan);
  if (brief) lines.push(brief);
  const a = isDict(args) ? args : {};
  const list = (v: unknown): string[] => (Array.isArray(v) ? v : [])
    .map((x) => str(x).trim()).filter(Boolean).slice(0, 3);
  const risks = list(a["risks"]);
  const decisions = list(a["decisions"]);
  if (risks.length) lines.push("事前验尸风险：" + risks.join("；"));
  if (decisions.length) lines.push("需要用户拍板：" + decisions.join("；"));
  return lines.join("\n");
}
/** 把 planner 的结论包成注入主上下文的提示（草案，不直接落库）。 */
export function planNote(text: unknown): string {
  const t = str(text).trim();
  if (!t) return "";
  return "【规划者草案（只读子代理，仅供参考）】\n"
    + t.slice(0, 2000)
    + "\n\n这是草案，你可以调整，不要整段照抄。认同的话请调用 update_plan "
    + "落成计划卡（里程碑 / 步骤 / verify 按需精简）；不认同就按自己的判断做。";
}
/** reviewer 的任务描述：复核本轮写入，只读。 */
export function reviewPrompt(goal: unknown, summary: unknown, toolLog: unknown): string {
  const writes: string[] = [];
  const list = Array.isArray(toolLog) ? toolLog : [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const e = raw as Dict;
    if (!e["write"]) continue;
    const name = str(e["tool"]);
    const args = e["args"] && typeof e["args"] === "object" && !Array.isArray(e["args"])
      ? e["args"] as Dict : {};
    const path = str(args["path"] || args["file"]).trim();
    writes.push(`- ${name} ${path}`);
    if (writes.length >= 12) break;
  }
  const parts = [`用户请求：\n${str(goal).slice(0, 1500)}`];
  if (str(summary).trim()) parts.push("主代理声明的交付：\n" + str(summary).slice(0, 600));
  if (writes.length) parts.push("本轮执行的写操作：\n" + writes.join("\n"));
  parts.push("请只读复核这些改动：正确性、遗漏、回归风险与明显缺陷。"
    + "按严重程度列出问题（最多 5 条，带文件:行号），最后一行写结论："
    + "可交付 / 需修复。");
  return parts.join("\n\n");
}
/** 把 reviewer 的结论包成回灌给主代理的提示。 */
export function reviewNote(text: unknown): string {
  const t = str(text).trim();
  if (!t) return "";
  return "【自动复核（reviewer 子代理，只读）】\n" + t.slice(0, 1500)
    + "\n\n如果结论是「需修复」，先修完再收尾；只是建议就说明取舍。";
}
/** 跑单个命名代理，返回 delegate.run 的结果。 */
export async function runAgent(agentId: string, task: string, ctx: ExploreCtx = {},): Promise<Dict> {
  const c: ExploreCtx = { ...ctx };
  if (!c.group) {
    c.group = ["reviewer", "critic", "fidelity-reviewer"].includes(agentId)
      ? "自动复核" : "自动规划";
  }
  return delegate.run({ agents: [{ agent: agentId, task }] }, c);
}
/** 取单个代理的结论正文；失败返回空串。 */
export function firstText(res: unknown): string {
  if (!res || typeof res !== "object" || Array.isArray(res)) return "";
  const row = res as Dict;
  const inner = row["result"] && typeof row["result"] === "object"
    ? row["result"] as Dict : row;
  const rows = Array.isArray(inner["results"]) ? inner["results"] as Dict[] : [];
  if (rows.length) return str(rows[0]["text"]).trim();
  return "";
}
