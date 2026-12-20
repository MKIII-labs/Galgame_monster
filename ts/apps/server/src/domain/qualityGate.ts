/**
 * 验收子代理（可信保真闸门）：对齐 app/quality_gate.py。
 *
 * 主模型说「做完了」不等于真的做完了。这里另起一个**独立上下文的 AI**：
 * - 与主模型拥有相同的工具权限（读 / 写 / 跑命令，写与命令仍走主循环审批）；
 * - 它自己去看产物、读文件、跑命令，不看主模型的自评分；
 * - 按可核验的标准逐条判定，输出结构化 JSON；
 * - 客观硬伤（工具失败未修复 / 文件消失 / 计划未完成 / 验收项未通过 / 漏核对计划条件）
 *   直接判不通过 —— 模型再怎么说好也过不去；
 * - 不打分：判定只看验收项是否通过且带证据。
 *
 * 只做「判定」：工具执行复用 runReadTool / writeTools / exec + approvals，
 * 模型调用走 llm/stream.ts 的 streamChat。
 */
import { loadConfig, effectiveThinkMode, providerChain, thinkingPayload } from "./config.ts";
import { TOOL_MSG_PREFIX } from "./context.ts";
import { streamChat } from "./llm/stream.ts";
import {
  approvalRemember, judgeCommand, judgeToolRule, judgeWrite, newApproval,
  normalizeApproval, waitApproval, WRITE_TOOLS,
} from "./agent/approvals.ts";
import { normalizeShellMode, runCommand } from "./agent/exec.ts";
import { finalizeToolText, runReadTool, toolResultOk } from "./agent/runTool.ts";
import { runWriteTool } from "./agent/writeTools.ts";
import { renderResidualIssues } from "./agent/acceptance.ts";
import * as media from "./agent/toolsMedia.ts";
import { isDict } from "@gm/shared/util";

type Dict = Record<string, unknown>;

export const MAX_ROUNDS = 12;              // 验收代理自己的工具轮次上限（0 = 不限）
const RUN_TIMEOUT = 180;            // 单次验收最长多久（秒）
const MAX_BRIEF_TOOLS = 40;         // 工具流水最多列多少条
const MAX_CRITERIA = 12;            // 验收项最多几条
const MAX_CHECKS = 8;               // 计划里自带的验收条件最多核对几条
const MAX_CHALLENGES = 2;           // 每回合最多申诉几条

// 验收项来源 / 强度：
//   user     = 用户任务里明确要求的结果（锁定：不可删、不可降级、不可申诉）
//   plan     = 计划里写明的验收条件（blocking，但主模型可以申诉）
//   reviewer = 验收代理自行补充的检查（默认 advisory，只进建议，不否决交付）
export const SOURCES = ["user", "plan", "reviewer"] as const;
const SEVERITIES = ["blocking", "advisory"] as const;

// 申诉类型：主模型必须说明「为什么这一项在实际环境下不该判不通过」。
export const CHALLENGE_KINDS = [
  "env_impossible", "not_in_user_scope", "plan_drift", "already_covered",
] as const;

/** 验收文本归一化：只去掉空白与标点，保留中英文与数字。 */
const TEXT_NOISE = /[\s，。；：、,.;:!?！？（）()\[\]【】"'“”‘’/\\|]+/g;

/** 验收代理不拿这些工具：它们会改写任务状态 / 挂起主对话 / 再派子代理。 */
export const DENY_TOOLS = new Set<string>([
  "finish", "ask_user", "update_plan", "plan_patch", "acceptance",
  "explore", "explore_followup", "explore_status", "explore_result",
  "explore_cancel", "delegate", "shell", "sleep", "set_reminder",
  "todo_write", "read_tool_result",
  // 元工具名：status 由子命令决定，整组不给验收代理
  "plan", "agent", "workflow", "utility",
]);

const REVIEW_SYSTEM = [
  "你是独立的验收代理。你不是主代理：不要接着做任务，只负责判定交付是否真的达标。",
  "你有和主代理相同的工具权限（读文件 / 写文件 / 跑命令），但原则上**不要改文件**；"
  + "只有在验证必须时（例如跑测试、生成对比图）才执行命令，每次都会经过用户审批。",
  "",
  "判定要求：",
  "1. 自己核对：把任务要求与磁盘上的真实产物对比。主代理的自述只能当线索，不能当证据。",
  "2. 验收项只来自三处，并给每条标 source / severity：",
  "   - source=user：用户任务里明确要求的结果。severity 必须是 blocking；"
  + "用户要求不可删、不可降级、不可申诉。",
  "   - source=plan：任务书「计划里写明的验收条件」，逐字照抄。severity 必须是 blocking，"
  + "但主模型可以申诉。",
  "   - source=reviewer：你自己根据任务书与上文理解，视情况补充的检查（有几条写几条，"
  + "不必凑数；没有补充就不写）。severity 默认 advisory —— "
  + "它只作为改进建议，**不会**否决交付；只有确实属于交付缺陷时才标 blocking。",
  "   计划步骤里的 verify 只是核对方式参考，不要把它逐条变成独立验收项。",
  "3. 逐条判 passed；**每条 passed 必须带证据**"
  + "（文件:行号，或命令 + 关键输出片段），没有证据的一律按不通过计。",
  "4. 不打分：判定只取决于 blocking 项是否全部 passed 且带证据；"
  + "advisory 项未通过只写进 gaps 当建议，不能作为不通过的理由。",
  "5. 环境本身不具备的条件（例如沙箱不是 git 仓库、本地文件不支持 http 打开、"
  + "缺少用户才能提供的参考物）不是交付缺陷：按等价方式核对，或整体判 blocked；"
  + "**不要要求主代理反复重试注定失败的命令**。",
  "6. 判 pass 时 gaps 必须是空数组：通过之后不再给「建议补做」的事项，"
  + "否则主代理会为不存在的差距反复返工。",
  "7. 无法验证时（缺参考物 / 需要人工审美 / 环境不可用）用 verdict=blocked，并写清原因。",
  "8. 只输出一个 JSON 对象，前后不要写任何解释文字：",
  '{"verdict":"pass|fail|blocked",'
  + '"criteria":[{"criterion":"验收项","passed":true,"evidence":"文件:行号 或 命令输出",'
  + '"source":"user|plan|reviewer","severity":"blocking|advisory"}],'
  + '"gaps":["还差什么（可执行的一句话）"],"next_action":"给主代理的一条下一步指令",'
  + '"challenge_results":[{"criterion":"被申诉的验收项","accepted":false,'
  + '"reason":"为什么接受 / 不接受"}]}',
  "",
  "9. HTML / 报告 / 设计稿类交付必须核查真实截图与两个视口（1440×900、390×844）的渲染自检："
  + "未处理的 render_check 警告（字号 <12px、点击区 <24px、对比度不足、遮挡、横向溢出、运行时错误）、"
  + "缺少其中一个视口、screenshot 被关闭或截图失败，都按 blocking 缺陷判不通过；"
  + "来源引用必须真实可核实，编造来源 / 编号 / 链接同样按不通过。",
  "如果任务书给出了「计划里写明的验收条件」，必须为每一条单独列一个 criterion，"
  + "文本逐字照抄，source=plan，并独立核对；漏掉任何一条（已通过申诉降级的除外）"
  + "都会按未通过计。",
  "如果任务书给出了「主模型的申诉」，必须逐条裁决并写进 challenge_results："
  + "接受 → 把对应 criterion 改成 source=reviewer / severity=advisory（或从清单删掉），"
  + "并写清理由；不接受 → 保留 blocking，并写清还缺什么证据。"
  + "source=user 的项一律不接受申诉。",
  "工具名必须和任务书【可用工具】完全一致；不要凭记忆写旧名，"
  + "不确定就先看列表再调用。",
  "禁止：不要说「看起来 / 应该 / 大概」；没查就写「未核实」。"
  + "gaps 最多 5 条，按影响从大到小排。",
].join("\n");

const FACTS_ONLY_NOTE =
  "本轮你没有可用的工具，只能依据下面列出的客观事实判定；"
  + "事实里没有覆盖到的验收项一律写 passed=false（evidence 写「未核实」）。";

/**
 * 元工具名 → 可兼容的旧工具名（对齐 app/tool_meta.py 的 legacy_map）。
 *
 * 未迁移：TS 侧还没有 tool_meta 元层。这里只内置静态映射，供「名字白名单」
 * 兼容判断使用；不参与执行（执行端仍只认实际下发的工具名）。
 */
const LEGACY_TOOL_ALIASES: Record<string, string[]> = {
  read: [
    "list_dir", "read_file", "read_files", "search_files", "search_code",
    "repo_map", "mcp_list_resources", "mcp_read_resource", "open_preview",
  ],
  edit: [
    "write_file", "edit_file", "multi_edit", "apply_patch", "notebook_edit",
    "make_dir", "move_file", "copy_file", "delete_file", "doc_create", "download_file",
  ],
  run: ["run_command", "shell", "run_script"],
  code: [
    "lsp_diagnostics", "lsp_definition", "lsp_references", "lsp_hover", "lsp_symbols",
    "lsp_implementation", "lsp_calls", "lsp_rename", "check_code", "find_symbol",
    "impact", "code_context",
  ],
  git: ["git_status", "git_diff", "git_log", "git_commit", "split_commit"],
  plan: ["update_plan", "plan_patch"],
  agent: [
    "delegate", "explore", "explore_followup", "explore_status",
    "explore_result", "explore_cancel",
  ],
  web: ["web_search", "fetch_url", "research_note", "deploy_site"],
  history: ["list_steps", "undo_step", "redo_step", "recover_file"],
  visual: ["render_check", "visual_check", "render_views", "geometry_compare", "scene_assert"],
  image: ["see_image", "image_compare", "image_analyze"],
  asset: ["asset_scan", "asset_convert", "asset_atlas", "asset_inline", "asset_validate", "mesh_inspect"],
  audio: ["audio_probe", "audio_compare"],
  workflow: ["run_workflow", "run_workflow_script", "workflow_status", "workflow_resume", "workflow_cancel"],
  utility: ["sleep", "set_reminder"],
};

const PASS_CLAIM = /验收通过|无需返工|已通过|全部通过|\bpass\b/i;

// 环境 / 前提不成立导致的失败：原样重试也不会成功，不能算「未修复的失败」。
const NON_RETRYABLE = new RegExp(
  "not a git repository|只支持 http|url 只接受 http|路径越出沙箱|"
  + "不存在|not found|no such file|command not found|不是可预览|"
  + "禁止访问|密钥 / 凭据|需要管理员|没有权限|拒绝 1024",
  "i",
);

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

function clip(text: unknown, n: number): string {
  const t = str(text).trim();
  if (t.length <= n) return t;
  return t.slice(0, Math.max(0, n - 1)).trimEnd() + "…";
}

function claimsPass(text: unknown): boolean {
  const t = str(text).replace(/未通过/g, "").replace(/不通过/g, "");
  return PASS_CLAIM.test(t);
}

function sourceOf(value: unknown, fallback = "plan"): string {
  const s = str(value).trim().toLowerCase();
  return (SOURCES as readonly string[]).includes(s) ? s : fallback;
}

/** 用户要求必须是 blocking；其它项按模型给的值，缺省按来源推断。 */
function severityOf(value: unknown, source: string): string {
  if (source === "user") return "blocking";
  const s = str(value).trim().toLowerCase();
  if ((SEVERITIES as readonly string[]).includes(s)) return s;
  return source === "plan" ? "blocking" : "advisory";
}

function makeCriterion(
  item: unknown,
  passed: boolean,
  evidence: unknown = "",
  source: unknown = "plan",
  severity: unknown = "",
  note = "",
): Dict {
  const src = sourceOf(source);
  return {
    criterion: clip(item, 160), passed: Boolean(passed),
    evidence: clip(evidence, 300), note,
    source: src, severity: severityOf(severity, src),
    locked: src === "user",
  };
}

function norm(text: unknown): string {
  return str(text).replace(TEXT_NOISE, "").toLowerCase();
}

/** 按归一化文本找验收项（允许轻微改写）；找不到返回 null。 */
function matchCriterion(text: unknown, criteria: unknown): Dict | null {
  const n = norm(text);
  if (!n) return null;
  let loose: Dict | null = null;
  for (const c of Array.isArray(criteria) ? criteria : []) {
    if (!isDict(c)) continue;
    const cn = norm(c["criterion"]);
    if (!cn) continue;
    if (cn === n) return c;
    if (n.includes(cn) || (cn.length >= 4 && cn.includes(n))) loose = loose ?? c;
  }
  return loose;
}

function matchesCheck(text: unknown, checks: unknown): boolean {
  const n = norm(text);
  if (!n) return false;
  for (const chk of Array.isArray(checks) ? checks : []) {
    const raw = isDict(chk) ? chk["criterion"] : chk;
    const cn = norm(raw);
    if (cn && (n === cn || n.includes(cn) || (cn.length >= 4 && cn.includes(n)))) {
      return true;
    }
  }
  return false;
}

/** Python json.dumps(sort_keys=True) 的近似，用于「同名同参」判断。 */
function stable(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NaN";
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stable).join(", ") + "]";
  if (typeof v === "object") {
    const row = v as Dict;
    return "{" + Object.keys(row).sort()
      .map((k) => JSON.stringify(k) + ": " + stable(row[k])).join(", ") + "}";
  }
  return JSON.stringify(String(v));
}

function callSig(entry: Dict): string {
  try {
    return stable(entry["args"] ?? {});
  } catch {
    return str(entry["args"]);
  }
}

function nonRetryable(result: unknown): boolean {
  return NON_RETRYABLE.test(str(result));
}

/** 对齐 Python `entry.get("ok", True)`：缺省为 true，值为 null / false 都算失败。 */
function okOf(entry: Dict): boolean {
  return "ok" in entry ? Boolean(entry["ok"]) : true;
}

/**
 * 失败的调用之后没有「同名同参且成功」的重试 → 视为未解决的失败。
 *
 * 前提不成立的失败（不是 git 仓库 / 本地文件不支持 http 等）直接跳过：
 * 它们的「修复方式」不是重试，而是换一种验证途径。
 */
export function unresolvedFailures(toolLog: unknown): Dict[] {
  const entries = (Array.isArray(toolLog) ? toolLog : []).filter(isDict);
  const out: Dict[] = [];
  entries.forEach((e, i) => {
    if (okOf(e) || nonRetryable(e["result"])) return;
    const name = str(e["tool"]);
    const sig = callSig(e);
    const fixed = entries.slice(i + 1).some((x) => okOf(x)
      && str(x["tool"]) === name && callSig(x) === sig);
    if (!fixed) out.push({ tool: name, result: clip(e["result"] ?? "", 200) });
  });
  return out;
}

/**
 * 计划里写明的验收条件：整体 done_when + 里程碑 done_when。
 *
 * 只收「目标级」条件。步骤里的 verify 是核对方式，不是验收项。
 * 每条都标 source=plan / severity=blocking：必须核对，但主模型可以申诉。
 */
export function planChecks(plan: unknown): Dict[] {
  const out: Dict[] = [];
  const seen = new Set<string>();
  const add = (text: unknown): void => {
    const t = clip(text, 160);
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push({ criterion: t, source: "plan", severity: "blocking" });
  };
  const p = isDict(plan) ? plan : {};
  for (const t of (Array.isArray(p["done_when"]) ? p["done_when"] : [])) add(t);
  for (const m of (Array.isArray(p["milestones"]) ? p["milestones"] : [])) {
    if (isDict(m)) add(m["done_when"]);
  }
  return out.slice(0, MAX_CHECKS);
}

/** 步骤里的 verify：给验收代理参考「怎么查」，不作为独立验收项。 */
export function planHints(plan: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const p = isDict(plan) ? plan : {};
  for (const s of (Array.isArray(p["steps"]) ? p["steps"] : [])) {
    if (!isDict(s)) continue;
    const t = clip(s["verify"], 120);
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out.slice(0, MAX_CHECKS);
}

/**
 * 计划条件里没有被报告「逐条提到」的项（报告需照抄文本，允许轻微改写）。
 *
 * 返回计划条件原样的 dict 列表（含 source / severity），由调用方区分
 * blocking 与 advisory：blocking 漏核对才算硬伤，advisory 漏核对只是建议。
 */
export function uncoveredChecks(checks: unknown, criteria: unknown): Dict[] {
  const got = (Array.isArray(criteria) ? criteria : [])
    .filter(isDict).map((c) => norm(c["criterion"] ?? ""));
  const out: Dict[] = [];
  for (const chk of (Array.isArray(checks) ? checks : [])) {
    const item: Dict = isDict(chk)
      ? { ...chk }
      : { criterion: str(chk), source: "plan", severity: "blocking" };
    const n = norm(item["criterion"]);
    if (!n) continue;
    if (!got.some((g) => n.includes(g) || (g.length >= 4 && g.includes(n)))) {
      out.push(item);
    }
  }
  return out;
}

interface FactsOpts {
  toolLog?: unknown;
  plan?: unknown;
  criteria?: unknown;
  pendingAccept?: unknown;
  missingFiles?: unknown;
  written?: unknown;
  changedFiles?: unknown;
}

function normRel(p: unknown): string {
  return str(p).trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function viewportWidthsIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/视口\s*(\d{2,5})\s*[x×]\s*(\d{2,5})/gi)) {
    const w = Number(m[1]);
    if (Number.isFinite(w) && !out.includes(w)) out.push(w);
  }
  return out;
}

/**
 * HTML 交付物的视觉验收审计：只看磁盘动作留下的客观证据。
 *
 * 要求每个本轮写入的 HTML 在最后一次写入之后：
 * - 有桌面（≥1200 宽）与手机（320–480 宽）视口的 render_check / visual_check；
 * - 每个视口的最新一次自检没有未处理警告（横向溢出 / 字号 / 点击区 / 对比度 / 遮挡 / 运行时错误）；
 * - 每个视口都真的截过图（screenshot 未被关闭）。
 */
export function designAudit(toolLog: unknown, changedFiles: unknown): string[] {
  const entries = (Array.isArray(toolLog) ? toolLog : []).filter(isDict);
  const htmlFiles = new Set<string>();
  for (const e of entries) {
    if (!WRITE_TOOLS.has(str(e["tool"])) || !okOf(e)) continue;
    const a = isDict(e["args"]) ? e["args"] : {};
    const p = str(a["path"] ?? a["to"]);
    if (/\.html?$/i.test(p)) htmlFiles.add(normRel(p));
  }
  for (const f of (Array.isArray(changedFiles) ? changedFiles : [])) {
    if (/\.html?$/i.test(str(f))) htmlFiles.add(normRel(f));
  }
  if (!htmlFiles.size) return [];
  const out: string[] = [];
  for (const file of [...htmlFiles].slice(0, 6)) {
    let lastWrite = -1;
    entries.forEach((e, i) => {
      if (!WRITE_TOOLS.has(str(e["tool"]))) return;
      const a = isDict(e["args"]) ? e["args"] : {};
      if (normRel(a["path"] ?? a["to"]) === file) lastWrite = i;
    });
    interface VisualCheckEntry {
      widths: number[];
      shot: boolean;
      issues: string[];
    }
    const checks: VisualCheckEntry[] = [];
    entries.forEach((e, i) => {
      if (i <= lastWrite) return;
      const name = str(e["tool"]);
      if (!["render_check", "visual_check", "render_views"].includes(name)) return;
      if (!okOf(e)) return;
      const a = isDict(e["args"]) ? e["args"] : {};
      if (normRel(a["path"]) !== file) return;
      const result = str(e["result"]);
      const widths = viewportWidthsIn(result);
      const vpArg = /(\d{2,5})\s*[xX×]\s*(\d{2,5})/.exec(str(a["viewport"]));
      if (vpArg && !widths.includes(Number(vpArg[1]))) widths.push(Number(vpArg[1]));
      for (const v of (Array.isArray(a["viewports"]) ? a["viewports"] : [])) {
        const mm = /(\d{2,5})\s*[xX×]\s*(\d{2,5})/.exec(str(v));
        if (mm && !widths.includes(Number(mm[1]))) widths.push(Number(mm[1]));
      }
      if (!widths.length) widths.push(1280);
      const shotArg = a["screenshot"];
      const shotOn = !(shotArg === false || str(shotArg).trim().toLowerCase() === "false");
      const shotEvidence = /截图：|【视觉模型看到的画面】|【视觉模型描述】|截图附到本轮上下文/
        .test(result);
      checks.push({
        widths,
        shot: shotOn && shotEvidence,
        issues: renderResidualIssues(result),
      });
    });
    if (!checks.length) {
      out.push(`${file} 写入后没有做浏览器渲染自检（需 render_check 1440x900 与 390x844）`);
      continue;
    }
    const desktop = checks.filter((c) => c.widths.some((w) => w >= 1200));
    const mobile = checks.filter((c) => c.widths.some((w) => w >= 320 && w <= 480));
    if (!desktop.length) out.push(`${file} 缺少桌面视口（1440x900）渲染自检`);
    if (!mobile.length) out.push(`${file} 缺少手机视口（390x844）渲染自检`);
    for (const [label, list] of [["桌面", desktop], ["手机", mobile]] as const) {
      if (!list.length) continue;
      const last = list[list.length - 1]!;
      if (last.issues.length) {
        out.push(`${file} ${label}视口仍有渲染自检问题：${last.issues.slice(0, 4).join("；")}`);
      }
      if (!list.some((c) => c.shot)) {
        out.push(`${file} ${label}视口没有真实截图核查（screenshot 被关闭或截图失败）`);
      }
    }
  }
  return out;
}

/** 把客观事实收敛成一份 dict（只陈述事实，不做评价）。 */
export function buildFacts(opts: FactsOpts = {}): Dict {
  const plan = isDict(opts.plan) ? opts.plan : {};
  const steps = Array.isArray(plan["steps"]) ? plan["steps"] : [];
  const planPending = steps.filter((s) => isDict(s) && str(s["status"]) !== "done")
    .map((s) => str(s["id"]));
  const missingFiles = (Array.isArray(opts.missingFiles) ? opts.missingFiles : [])
    .map((x) => str(x)).filter((x) => x.trim()).slice(0, 20);
  const changedFiles = (Array.isArray(opts.changedFiles) ? opts.changedFiles : [])
    .map((x) => str(x)).filter((x) => x.trim()).slice(0, 20);
  const acceptPending = (Array.isArray(opts.pendingAccept) ? opts.pendingAccept : [])
    .map((c) => str(isDict(c) ? (c["id"] ?? "") : ""))
    .filter(Boolean).slice(0, 12);
  const criteria = (Array.isArray(opts.criteria) ? opts.criteria : [])
    .filter(isDict).slice(0, MAX_CRITERIA);
  const written = Math.trunc(Number(opts.written ?? 0)) || 0;
  const revs = Array.isArray(plan["done_when_rev"]) ? plan["done_when_rev"] : [];
  return {
    unresolved: unresolvedFailures(opts.toolLog),
    missing_files: missingFiles,
    plan_pending: planPending.slice(0, 12),
    accept_pending: acceptPending,
    written,
    changed_files: changedFiles,
    criteria,
    plan_checks: planChecks(plan),
    plan_hints: planHints(plan),
    design_issues: designAudit(opts.toolLog, opts.changedFiles),
    // 完成判据的修订记录：验收代理据此知道「标准中途变过」，不用旧标准卡人
    done_when_rev: revs.filter(isDict).slice(-5).map((x) => ({ ...(x as Dict) })),
  };
}

/** 从模型输出里取结构化报告；格式不合法返回 null。 */
export function parseReport(text: unknown): Dict | null {
  const raw = str(text).trim();
  if (!raw) return null;
  const m = /```(?:json)?\s*(\{[\s\S]*\})\s*```/.exec(raw);
  let blob: string | null = m ? m[1] : null;
  if (blob === null) {
    const i = raw.indexOf("{");
    const j = raw.lastIndexOf("}");
    blob = 0 <= i && i < j ? raw.slice(i, j + 1) : null;
  }
  if (!blob) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(blob);
  } catch {
    return null;
  }
  if (!isDict(obj)) return null;
  let verdict = str(obj["verdict"]).trim().toLowerCase();
  if (!["pass", "fail", "blocked"].includes(verdict)) verdict = "fail";
  const criteria: Dict[] = [];
  const rawCriteria = Array.isArray(obj["criteria"]) ? obj["criteria"] : [];
  for (let c of rawCriteria.slice(0, MAX_CRITERIA)) {
    if (typeof c === "string") c = { criterion: c };
    if (!isDict(c)) continue;
    const name = str(c["criterion"] ?? c["item"] ?? c["text"]).trim();
    if (!name) continue;
    let passed = Boolean(c["passed"]);
    const evidence = str(c["evidence"]).trim();
    let note = "";
    if (passed && !evidence) {
      // 证据强制：没有证据的「通过」不算通过
      passed = false;
      note = "通过但未提供证据";
    }
    criteria.push(makeCriterion(
      name, passed, evidence,
      c["source"] ?? "plan",      // 漏标按 plan：仍会卡，但可以申诉
      c["severity"], note,
    ));
  }
  const gaps = (Array.isArray(obj["gaps"]) ? obj["gaps"] : [])
    .filter((g) => str(g).trim()).map((g) => clip(g, 200)).slice(0, 5);
  const challenges: Dict[] = [];
  const rawCh = Array.isArray(obj["challenge_results"]) ? obj["challenge_results"] : [];
  for (const r of rawCh.slice(0, MAX_CHALLENGES)) {
    if (!isDict(r)) continue;
    const name = str(r["criterion"]).trim();
    if (!name) continue;
    challenges.push({
      criterion: clip(name, 160),
      accepted: Boolean(r["accepted"]),
      reason: clip(r["reason"], 200),
    });
  }
  return {
    verdict,
    criteria,
    gaps,
    challenge_results: challenges,
    next_action: clip(obj["next_action"] ?? "", 300),
    valid: criteria.length > 0 || verdict === "blocked",
  };
}

/**
 * 校验主模型提交的申诉；返回 [可受理的申诉, 拒绝原因列表]。
 *
 * `used` 是「本回合每条验收项已申诉次数」：同一项每回合只允许一次。
 * 用户明确要求的项（source=user）不允许申诉；只能对准最近一次未通过的项。
 */
export function normalizeChallenges(
  raw: unknown,
  criteria: unknown,
  used?: unknown,
): [Dict[], string[]] {
  const usedMap: Dict = isDict(used) ? used : {};
  const crits = (Array.isArray(criteria) ? criteria : []).filter(isDict);
  const out: Dict[] = [];
  const errs: string[] = [];
  let total = 0;
  for (const v of Object.values(usedMap)) total += Math.trunc(Number(v ?? 0)) || 0;
  const seen = new Set<string>();
  const items = Array.isArray(raw) ? raw : [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const i = idx + 1;
    const c = items[idx];
    if (!isDict(c)) {
      errs.push(`第 ${i} 条申诉不是对象。`);
      continue;
    }
    const text = str(c["criterion"] ?? c["item"]).trim();
    const kind = str(c["type"] ?? c["kind"]).trim().toLowerCase();
    const ev = str(c["evidence"]).trim();
    if (!text) {
      errs.push(`第 ${i} 条申诉缺少 criterion。`);
      continue;
    }
    if (!(CHALLENGE_KINDS as readonly string[]).includes(kind)) {
      errs.push(`第 ${i} 条申诉的 type 不支持：${kind || "（空）"}（可用：${CHALLENGE_KINDS.join("、")}）`);
      continue;
    }
    if (ev.length < 4) {
      errs.push(`第 ${i} 条申诉需要 evidence：写清为什么这条验收项在实际环境下不该判不通过。`);
      continue;
    }
    const target = matchCriterion(text, crits);
    if (!target) {
      errs.push(`第 ${i} 条申诉对应的验收项不在最近一次未通过清单里：${clip(text, 60)}`);
      continue;
    }
    if (target["source"] === "user" || target["locked"]) {
      errs.push(`第 ${i} 条是用户明确要求的验收项，不能申诉或降级：${clip(target["criterion"], 60)}`);
      continue;
    }
    const key = norm(target["criterion"]);
    if (usedMap[key] || seen.has(key)) {
      errs.push(`第 ${i} 条本回合已经申诉过，不能重复：${clip(target["criterion"], 60)}`);
      continue;
    }
    if (total + out.length >= MAX_CHALLENGES) {
      errs.push(`本回合最多申诉 ${MAX_CHALLENGES} 条，已到上限。`);
      break;
    }
    seen.add(key);
    out.push({
      criterion: str(target["criterion"]) || text,
      type: kind, evidence: clip(ev, 300), key,
    });
  }
  return [out, errs];
}

/**
 * 逐项证据 + 客观硬伤 → 最终判定（不再有分数与及格线）。
 *
 * 通过条件：blocking 验收项全部 passed、无客观硬伤；advisory 未过只进建议。
 */
export function mergeReport(report: unknown, factsIn: unknown): Dict {
  const rep: Dict = { ...(isDict(report) ? report : {}) };
  const facts: Dict = isDict(factsIn) ? factsIn : {};
  // 归一化来源 / 强度：计划条件对应的项强制回 blocking —— 验收代理不能靠改
  // source 把计划要求降级；用户明确要求的项（source=user）一律锁定。
  const criteria: Dict[] = [];
  for (const c of (Array.isArray(rep["criteria"]) ? rep["criteria"] : [])) {
    if (!isDict(c)) continue;
    const src = sourceOf(c["source"]);
    const item: Dict = { ...c };
    item["source"] = src;
    item["severity"] = severityOf(c["severity"], src);
    item["locked"] = src === "user";
    criteria.push(item);
  }
  const planChecksList = Array.isArray(facts["plan_checks"]) ? facts["plan_checks"] : [];
  for (const c of criteria) {
    if (matchesCheck(c["criterion"], planChecksList)) {
      c["source"] = "plan";
      c["severity"] = "blocking";
      c["locked"] = false;
    }
  }
  rep["criteria"] = criteria;

  // 申诉裁决：接受 → 降级为 advisory（不再否决）；拒绝 → 记录「不许再返工」。
  const chRes = (Array.isArray(rep["challenge_results"]) ? rep["challenge_results"] : [])
    .filter(isDict);
  for (const r of chRes) {
    const target = matchCriterion(r["criterion"], criteria);
    if (!target) continue;
    if (target["locked"]) {
      r["accepted"] = false;
      r["reason"] = str(r["reason"]) || "用户明确要求的验收项不能通过申诉降级。";
      continue;
    }
    if (r["accepted"]) {
      target["severity"] = "advisory";
      target["note"] = "申诉通过：" + str(r["reason"]);
    } else {
      target["appeal_rejected"] = true;
    }
  }
  // 主模型提了申诉、验收代理却没写 challenge_results：按「未接受」处理。
  const submitted = (Array.isArray(facts["challenges"]) ? facts["challenges"] : [])
    .map((x) => str(x)).filter((x) => x.trim());
  const answered = new Set(chRes.map((r) => norm(r["criterion"])));
  const unanswered = submitted.filter((x) => !answered.has(norm(x)));
  if (unanswered.length) {
    for (const c of criteria) {
      const cn = norm(c["criterion"]);
      if (unanswered.some((x) => cn && (cn === norm(x) || norm(x).includes(cn) || cn.includes(norm(x))))) {
        c["appeal_rejected"] = true;
      }
    }
  }

  const hard: string[] = [];
  const missingFiles = Array.isArray(facts["missing_files"]) ? facts["missing_files"] : [];
  const unresolved = Array.isArray(facts["unresolved"]) ? facts["unresolved"] : [];
  const planPending = Array.isArray(facts["plan_pending"]) ? facts["plan_pending"] : [];
  const acceptPending = Array.isArray(facts["accept_pending"]) ? facts["accept_pending"] : [];
  if (missingFiles.length) {
    hard.push("写过的文件在磁盘上找不到：" + missingFiles.slice(0, 4).map(str).join("、"));
  }
  if (unresolved.length) hard.push(`${unresolved.length} 个工具调用失败后没有修复`);
  if (planPending.length) hard.push(`计划还有 ${planPending.length} 步没完成`);
  if (acceptPending.length) {
    hard.push("验收项未通过：" + acceptPending.slice(0, 4).map(str).join("、"));
  }
  const designIssues = (Array.isArray(facts["design_issues"]) ? facts["design_issues"] : [])
    .map(str).filter(Boolean);
  for (const d of designIssues) if (!hard.includes(d)) hard.push(d);
  // 计划里写明的 blocking 条件必须逐条被核对；漏项等于没验。
  // 已通过申诉的项不算漏核对（验收代理可能直接把它从清单里删掉了）。
  const missing = uncoveredChecks(planChecksList, criteria);
  const accepted = chRes.filter((r) => r["accepted"]);
  const missingBlock = missing.filter((x) => x["severity"] === "blocking"
    && !matchesCheck(x["criterion"], accepted));
  const missingAdv = missing.filter((x) => x["severity"] !== "blocking"
    && !matchesCheck(x["criterion"], accepted));
  if (missingBlock.length) {
    hard.push("没有核对计划里的验收条件："
      + missingBlock.slice(0, 3).map((x) => str(x["criterion"])).join("、"));
  }

  let verdict = str(rep["verdict"] || "fail");
  const blockingFailed = criteria.filter((c) => !c["passed"] && c["severity"] === "blocking");
  const advisoryFailed = criteria.filter((c) => !c["passed"] && c["severity"] !== "blocking");
  // 空报告（没有 criteria）不能因为「没有 blocking 失败项」反而判过
  const valid = Boolean(rep["valid"] ?? true) && (criteria.length > 0 || verdict === "blocked");
  const passed = valid && (verdict === "pass" || verdict === "fail")
    && !blockingFailed.length && !hard.length;
  if (passed) verdict = "pass";
  else if (verdict === "pass") verdict = "fail";
  // 申诉被驳回后不再对同一项返工：剩下的失败项全是「申诉未采纳」→ 交用户裁决
  const arbitrate = blockingFailed.length > 0
    && blockingFailed.every((c) => c["appeal_rejected"]);
  let gaps: unknown[] = [];
  if (!passed) {
    gaps = Array.isArray(rep["gaps"]) ? [...rep["gaps"]] : [];
    for (const h of hard) if (!gaps.includes(h)) gaps.push(h);
    for (const c of blockingFailed) {
      const t = "未通过：" + str(c["criterion"]);
      if (!gaps.includes(t)) gaps.push(t);
    }
  }
  let suggestions: string[] = [];
  for (const c of advisoryFailed) {
    let t = str(c["criterion"]);
    if (c["note"]) t += "（" + str(c["note"]) + "）";
    suggestions.push(t);
  }
  for (const x of missingAdv) suggestions.push(str(x["criterion"]));
  // 通过之后不再输出「建议补做」：模型会把它当成未完成的差距反复返工
  if (passed) suggestions = [...(Array.isArray(rep["gaps"]) ? rep["gaps"] : []) as unknown[]]
    .map(str).concat(suggestions);
  let nextAction = passed ? "" : str(rep["next_action"]).trim();
  if (!passed && claimsPass(nextAction)) {
    // 系统硬伤与模型自述冲突时统一采用系统判定。
    nextAction = gaps.length
      ? "先修复：" + gaps.slice(0, 3).map(str).join("；") + "（修完后重新验收）"
      : "按差距清单修复后重新验收。";
  }
  rep["verdict"] = verdict;
  rep["gaps"] = gaps.slice(0, 6);
  rep["suggestions"] = suggestions.slice(0, 5);
  // blocked = 环境无法验证；arbitrate = 申诉僵持，重试都不会变好
  rep["terminal"] = verdict === "blocked" || arbitrate;
  rep["arbitrate"] = arbitrate;
  rep["next_action"] = nextAction;
  rep["facts"] = facts;
  rep["passed"] = passed;
  return rep;
}

function logBrief(toolLog: unknown): string {
  const entries = Array.isArray(toolLog) ? toolLog : [];
  const lines: string[] = [];
  for (const e of entries.slice(-MAX_BRIEF_TOOLS)) {
    if (!isDict(e)) continue;
    const state = okOf(e) ? "ok" : "FAIL";
    lines.push(`- ${str(e["tool"]) || "?"} [${state}] ${clip(e["result"] ?? "", 160)}`);
  }
  return lines.join("\n") || "（本轮没有工具调用）";
}

/** schema → 「名字 + action」清单，写进任务书让验收代理照着调用。 */
export function toolLines(schemas: unknown): string[] {
  const rows: string[] = [];
  for (const sc of (Array.isArray(schemas) ? schemas : [])) {
    const fn = isDict(sc) ? sc["function"] : null;
    const name = str(isDict(fn) ? fn["name"] : "").trim();
    if (!name) continue;
    const params = isDict(fn) && isDict(fn["parameters"]) ? fn["parameters"] : {};
    const props = isDict(params["properties"]) ? params["properties"] : {};
    const action = isDict(props["action"]) ? props["action"] : {};
    const acts = Array.isArray(action["enum"]) ? action["enum"] : [];
    const suffix = acts.length ? "（action: " + acts.map(str).join(" / ") + "）" : "";
    rows.push("- " + name + suffix);
  }
  return rows;
}

/**
 * 可用工具名 + 能映射到它们的旧名。
 *
 * 元工具重构后 schema 是 read / edit / run…，模型常沿用 read_file / run_command。
 * 执行端两种名字都能跑；这里只把白名单放宽，避免把能执行的旧名误判成
 * 「不在可用范围内」。
 */
export function allowedNames(schemas: unknown): Set<string> {
  const names = new Set<string>();
  for (const s of (Array.isArray(schemas) ? schemas : [])) {
    if (!isDict(s) || !isDict(s["function"])) continue;
    const name = str(s["function"]["name"]);
    if (name) names.add(name);
  }
  for (const [meta, legacyNames] of Object.entries(LEGACY_TOOL_ALIASES)) {
    if (!names.has(meta)) continue;
    for (const legacy of legacyNames) names.add(legacy);
  }
  return names;
}

interface BriefOpts {
  task?: unknown;
  planText?: unknown;
  toolLog?: unknown;
  facts?: unknown;
  summary?: unknown;
  answer?: unknown;
  sandbox?: unknown;
  hasTools?: boolean;
  tools?: unknown;
  challenges?: unknown;
}

/** 给验收代理的任务书。**不传主模型的自我评价**，只传事实与待核对的声明。 */
export function buildBrief(opts: BriefOpts = {}): string {
  const facts: Dict = isDict(opts.facts) ? opts.facts : {};
  const parts: string[] = [
    "【用户的任务】\n" + clip(opts.task ?? "", 1200),
    "【沙箱根目录】\n" + (str(opts.sandbox) || "（没有沙箱）"),
    "【主代理的计划】\n" + (clip(opts.planText, 2000) || "（本轮没有计划）"),
    "【本轮工具流水（按时间顺序，FAIL = 调用失败）】\n" + logBrief(opts.toolLog),
  ];
  const rows = toolLines(opts.tools);
  if (rows.length) parts.push("【可用工具（只能调用这些名字）】\n" + rows.join("\n"));
  const planChecksList = Array.isArray(facts["plan_checks"]) ? facts["plan_checks"] : [];
  if (planChecksList.length) {
    parts.push("【计划里写明的验收条件（必须逐条照抄成 criterion，source=plan）】\n"
      + planChecksList.map((x) => "- " + str(isDict(x) ? x["criterion"] : x)).join("\n"));
  }
  const planHintsList = Array.isArray(facts["plan_hints"]) ? facts["plan_hints"] : [];
  if (planHintsList.length) {
    parts.push("【核对方式参考（计划步骤的 verify，不是独立验收项）】\n"
      + planHintsList.map((x) => "- " + str(x)).join("\n"));
  }
  const revs = Array.isArray(facts["done_when_rev"]) ? facts["done_when_rev"] : [];
  if (revs.length) {
    const revRows = revs.map((revIn) => {
      const rev = isDict(revIn) ? revIn : {};
      const oldV = (Array.isArray(rev["old"]) ? rev["old"] : []).map(str).join("；") || "（空）";
      const newV = (Array.isArray(rev["new"]) ? rev["new"] : []).map(str).join("；") || "（空）";
      return `- 原：${oldV} → 新：${newV}（原因：${str(rev["reason"]) || "未说明"}）`;
    });
    parts.push("【完成判据修订记录（以最新值为准，不要用旧标准卡人）】\n" + revRows.join("\n"));
  }
  const changed = Array.isArray(facts["changed_files"]) ? facts["changed_files"] : [];
  if (changed.length) parts.push("【本轮写过的文件】\n" + changed.map(str).join("、"));
  const objective: string[] = [];
  const unresolved = Array.isArray(facts["unresolved"]) ? facts["unresolved"] : [];
  if (unresolved.length) {
    objective.push("未修复的失败：" + unresolved.slice(0, 3)
      .map((x) => `${str(isDict(x) ? x["tool"] : "")}（${str(isDict(x) ? x["result"] : "")}）`)
      .join("；"));
  }
  const missingFiles = Array.isArray(facts["missing_files"]) ? facts["missing_files"] : [];
  if (missingFiles.length) {
    objective.push("写过后在磁盘上找不到：" + missingFiles.slice(0, 6).map(str).join("、"));
  }
  const planPending = Array.isArray(facts["plan_pending"]) ? facts["plan_pending"] : [];
  if (planPending.length) objective.push("计划未完成步骤：" + planPending.map(str).join("、"));
  const acceptPending = Array.isArray(facts["accept_pending"]) ? facts["accept_pending"] : [];
  if (acceptPending.length) objective.push("未通过的验收项：" + acceptPending.map(str).join("、"));
  const designIssues = Array.isArray(facts["design_issues"]) ? facts["design_issues"] : [];
  if (designIssues.length) {
    objective.push("HTML 视觉验收缺口：" + designIssues.slice(0, 5).map(str).join("；"));
  }
  parts.push("【系统核对的客观事实】\n" + (objective.join("\n") || "（没有发现硬伤）"));
  const challenges = Array.isArray(opts.challenges) ? opts.challenges : [];
  if (challenges.length) {
    const chRows = challenges.map((cIn) => {
      const c = isDict(cIn) ? cIn : {};
      return `- 验收项：${str(c["criterion"])}\n  类型：${str(c["type"])}\n  证据：${str(c["evidence"])}`;
    });
    parts.push("【主模型的申诉（必须逐条裁决并写进 challenge_results）】\n" + chRows.join("\n"));
  }
  if (str(opts.summary)) {
    parts.push("【主代理的完成声明（仅供参考，不能当证据）】\n" + clip(opts.summary, 800));
  }
  if (str(opts.answer)) {
    parts.push("【主代理给用户的回答（待核对）】\n" + clip(opts.answer, 2000));
  }
  if (!opts.hasTools) parts.push("【限制】" + FACTS_ONLY_NOTE);
  parts.push("现在开始独立验收。只输出 JSON。");
  return parts.join("\n\n");
}

// ---------------------------------------------------------------- 模型 / 工具

/** 与 Python stop_event 对齐：只需要 is_set()。 */
interface ReviewStopEvent {
  isSet(): boolean;
}

interface ReviewChatResult {
  visible?: string;
  tool_calls?: Array<{ tool?: string; args?: Dict }>;
  usage?: Dict;
}

type ReviewChatFn = (
  ctx: ReviewCtx,
  messages: Dict[],
  schemas: Dict[],
  stop: ReviewStopEvent | null,
) => ReviewChatResult | Promise<ReviewChatResult>;

type ReviewToolFn = (
  name: string,
  args: Dict,
) => [boolean, string] | Promise<[boolean, string]>;

interface ReviewCtx {
  sandbox?: string;
  sessionId?: string;
  apiKey?: string;
  apiUrl?: string;
  model?: string;
  thinkLevel?: string;
  approvalMode?: string;
  shellMode?: string;
  schemas?: Dict[];
  chatFn?: ReviewChatFn;
  toolFn?: ReviewToolFn;
  emit?: (ev: Dict) => void;
  /** 对齐 Python stop_event；stop 是 explore 里的历史命名 */
  stopEvent?: ReviewStopEvent | null;
  stop?: ReviewStopEvent | null;
  maxRounds?: unknown;
  timeout?: unknown;
}

interface ReviewRunResult {
  ok: boolean;
  report: Dict | null;
  raw: string;
  error: string;
  rounds: number;
  tokens: number;
  ms: number;
  tools: string[];
}

/** 默认模型调用：主服务商链依次尝试，thinking 关掉，省钱也更快。 */
async function defaultChat(
  ctx: ReviewCtx,
  messages: Dict[],
  schemas: Dict[],
  stop: ReviewStopEvent | null,
): Promise<ReviewChatResult> {
  const cfg = loadConfig();
  const chain = providerChain(cfg);
  const key = str(ctx.apiKey);
  const url = str(ctx.apiUrl);
  const rows = key && url
    ? [{ name: "main", kind: null as "openai" | "anthropic" | null, key, url, model: str(ctx.model) },
      ...chain.filter((p) => p.key !== key || p.url !== url)]
    : chain;
  let last = "";
  for (const p of rows) {
    if (!p.key || !p.url) continue;
    if (stop?.isSet()) return { visible: "", tool_calls: [], usage: {} };
    const res = await streamChat(p.key, p.url, str(ctx.model) || p.model || "", messages, {
      think: thinkingPayload(effectiveThinkMode(p.url, cfg), false, ctx.thinkLevel || "high"),
      shouldStop: stop ? () => stop.isSet() : undefined,
      emit: ctx.emit,
      allowTool: true,
      tools: schemas,
      // streamChat 只有 idle/stall 看门狗：质量闸显式不限，避免长思考被误杀
      idleTimeout: 0,
      stallTimeout: 0,
      kind: p.kind,
    });
    last = res.stream_state;
    if (res.failed) continue;
    return {
      visible: res.visible,
      tool_calls: res.tool_calls.map((c) => ({ tool: c.tool, args: c.args })),
      usage: res.usage,
    };
  }
  throw new Error(`验收代理模型调用失败：${last || "没有可用的服务商"}`);
}

/**
 * 默认工具执行：与主循环同一套规则 / 审批 / 沙箱。
 *
 * 未迁移：MCP 工具、代码智能（lsp）、Git、联网等还没有统一执行器；
 * 这里明确返回错误，不做静默跳过。
 */
async function defaultTool(ctx: ReviewCtx, name: string, args: Dict): Promise<[boolean, string]> {
  const sandbox = str(ctx.sandbox);
  if (!sandbox) {
    return [false, "验收代理没有工具执行器，只能依据任务书里的事实判定。"];
  }
  if (name.startsWith("computer_")) {
    return [false, `未迁移：Computer Use 工具 ${name} 在验收代理里尚不可用。`];
  }
  const cfg = loadConfig();
  const approvalMode = normalizeApproval(ctx.approvalMode ?? "ai");
  const shellMode = ctx.shellMode
    ? normalizeShellMode(ctx.shellMode)
    : normalizeShellMode(cfg["agent_shell_mode"]);
  const stop = ctx.stopEvent ?? ctx.stop ?? null;
  const isWrite = WRITE_TOOLS.has(name);
  const isRun = name === "run_command";
  let [decision, why] = judgeToolRule(sandbox, name, args);
  if (!decision) {
    if (isWrite) [decision, why] = judgeWrite(sandbox, name, args, approvalMode);
    else if (isRun) {
      [decision, why] = judgeCommand(sandbox, args, approvalMode, shellMode, approvalMode === "full");
    }
  }
  if (decision === "deny") return [false, `【审批】${name} 被规则禁止（${why}）。`];
  if (decision === "ask") {
    const aid = newApproval(str(ctx.sessionId) || "review", name, args, why);
    ctx.emit?.({ type: "approval", aid, name, args, reason: why });
    const allowed = await waitApproval(aid, stop);
    if (allowed !== true) return [false, `【审批】用户未允许 ${name} 的执行。`];
    approvalRemember(aid);
  }
  if (isRun) {
    const text = await runCommand(sandbox, args, { shellMode, stop });
    return [toolResultOk(text, name), text];
  }
  if (isWrite) {
    const res = runWriteTool(sandbox, name, args);
    if (!res) return [false, `未迁移：写工具 ${name} 在 TS 侧还没有执行器。`];
    const text = finalizeToolText(res.text, name, args);
    return [toolResultOk(text, name), text];
  }
  if (["list_dir", "read_file", "read_files", "search_files"].includes(name)) {
    const text = runReadTool(sandbox, name, args);
    return [toolResultOk(text, name), text];
  }
  if (["render_check", "visual_check", "render_views", "see_image",
    "image_compare", "image_analyze"].includes(name)) {
    let text = "";
    try {
      if (name === "render_check") text = (await media.tRenderCheck(sandbox, args, true)).text;
      else if (name === "visual_check") {
        text = (await media.tVisualCheck(sandbox, args, { sid: ctx.sessionId })).text;
      } else if (name === "render_views") {
        text = (await media.tRenderViews(sandbox, args, { sid: ctx.sessionId })).text;
      } else if (name === "see_image") text = (await media.tSeeImage(sandbox, args, true)).text;
      else if (name === "image_compare") {
        text = (await media.tImageCompare(sandbox, args, true)).text;
      } else text = (await media.tImageAnalyze(sandbox, args, true)).text;
    } catch (e) {
      return [false, `工具执行失败：${(e as Error).message}`];
    }
    return [toolResultOk(text, name), text];
  }
  return [false, `未迁移：工具 ${name} 在 TS 侧还没有统一执行器。`];
}

/**
 * 跑一次验收。ctx: chatFn / schemas / toolFn / emit / stopEvent / model。
 *
 * 返回 {ok, report, raw, error, rounds, tokens, ms, tools}。
 */
export async function run(brief: string, ctxIn: ReviewCtx = {}): Promise<ReviewRunResult> {
  const ctx: ReviewCtx = { ...ctxIn };
  const emit = ctx.emit ?? (() => {});
  const stop = ctx.stopEvent ?? ctx.stop ?? null;
  const chatFn: ReviewChatFn = ctx.chatFn ?? defaultChat;
  const schemas = Array.isArray(ctx.schemas) ? [...ctx.schemas] : [];
  const toolFn = ctx.toolFn;
  const names = allowedNames(schemas);
  const messages: Dict[] = [
    { role: "system", content: REVIEW_SYSTEM },
    { role: "user", content: brief },
  ];
  let maxRounds: number;
  const rawMax = ctx.maxRounds;
  if (rawMax === undefined || rawMax === null || rawMax === "") {
    maxRounds = 0;
  } else {
    const n = Math.trunc(Number(rawMax));
    maxRounds = Number.isFinite(n) ? n : MAX_ROUNDS;
  }
  maxRounds = maxRounds > 0 ? maxRounds : 1e9;
  const timeoutNum = ctx.timeout === undefined || ctx.timeout === null || ctx.timeout === ""
    ? RUN_TIMEOUT
    : Number(ctx.timeout);
  const timeout = Number.isFinite(timeoutNum) ? timeoutNum : RUN_TIMEOUT;
  const t0 = performance.now();
  let rounds = 0;
  let tokens = 0;
  const used: string[] = [];
  let text = "";
  let err = "";

  const think = (): string => {
    if (stop?.isSet()) return "用户已停止本轮";
    if ((performance.now() - t0) / 1000 > timeout) return "验收超时";
    return "";
  };
  const addTokens = (usage: unknown): void => {
    if (!isDict(usage)) return;
    const n = Math.trunc(Number(usage["total_tokens"] ?? 0));
    if (Number.isFinite(n)) tokens += n;
  };

  try {
    while (rounds < maxRounds) {
      const why = think();
      if (why) {
        err = why;
        break;
      }
      const rr = await chatFn(ctx, messages, schemas, stop);
      rounds += 1;
      addTokens(rr.usage);
      const calls = Array.isArray(rr.tool_calls) ? rr.tool_calls : [];
      if (calls.length) {
        if (rr.visible) messages.push({ role: "assistant", content: rr.visible });
        for (const c of calls) {
          const name = str(c?.tool).trim();
          const args = isDict(c?.args) ? c.args : {};
          if (!name) continue;
          if (names.size && !names.has(name)) {
            messages.push({
              role: "user",
              content: TOOL_MSG_PREFIX + `\n【${name}】不在你的可用范围内。`,
            });
            continue;
          }
          emit({ type: "review_tool", name });
          let ok: boolean;
          let out: string;
          try {
            if (typeof toolFn === "function") {
              [ok, out] = await toolFn(name, args);
            } else {
              [ok, out] = await defaultTool(ctx, name, args);
            }
          } catch (e) {
            ok = false;
            out = "工具执行失败：" + ((e as Error)?.message ?? String(e));
          }
          used.push(name);
          messages.push({
            role: "user",
            content: TOOL_MSG_PREFIX + `\n【${name}】${ok ? "" : "❌ "}\n${clip(out, 4000)}`,
          });
        }
        continue;
      }
      text = str(rr.visible).trim();
      break;
    }
  } catch (e) {
    err = "验收代理失败：" + ((e as Error)?.message ?? String(e));
  }

  let report = parseReport(text);
  // 格式 / 证据不合格：给它一次改正机会
  if (text && report === null && !err && think() === "" && rounds < maxRounds) {
    messages.push({ role: "assistant", content: text });
    messages.push({
      role: "user",
      content: "上面的输出不是合法 JSON。只重发一个 JSON 对象，不要解释。",
    });
    try {
      const rr = await chatFn(ctx, messages, schemas, stop);
      rounds += 1;
      addTokens(rr.usage);
      text = str(rr.visible).trim();
      report = parseReport(text);
    } catch (e) {
      err = err || ("验收代理失败：" + ((e as Error)?.message ?? String(e)));
    }
  }

  const ms = Math.trunc(performance.now() - t0);
  const ok = Boolean(report && report["valid"]) && !err;
  return { ok, report, raw: text, error: err, rounds, tokens, ms, tools: used };
}

/** 把最终判定压成给主模型 / 用户看的一段话。 */
export function reviewText(report: unknown, maxGaps = 4): string {
  const rep: Dict = isDict(report) ? report : {};
  const crit = (Array.isArray(rep["criteria"]) ? rep["criteria"] : []).filter(isDict);
  const failed = crit.filter((c) => !c["passed"] && c["severity"] === "blocking");
  const adv = crit.filter((c) => !c["passed"] && c["severity"] !== "blocking");
  const passedCount = crit.length - crit.filter((c) => !c["passed"]).length;
  const verdictLabel = ({ pass: "通过", blocked: "无法验证" } as Record<string, string>)[
    str(rep["verdict"])
  ] ?? "未通过";
  const title = `【验收子代理】${verdictLabel} · ${passedCount}/${crit.length} 项通过`;
  // 通过就只报结论：再附「差距 / 下一步」会让主代理为不存在的差距继续返工
  if (rep["passed"]) return title;
  const lines: string[] = [title];
  for (const c of failed.slice(0, 4)) {
    const ev = c["evidence"] ? "  证据：" + str(c["evidence"]) : "";
    lines.push("  ✗ " + str(c["criterion"]) + ev);
  }
  if (adv.length) {
    lines.push("建议（不阻塞）：" + adv.slice(0, 3).map((c) => str(c["criterion"])).join("；"));
  }
  const gaps = Array.isArray(rep["gaps"]) ? rep["gaps"] : [];
  if (gaps.length) lines.push("差距：" + gaps.slice(0, maxGaps).map(str).join("；"));
  if (rep["next_action"]) lines.push("下一步：" + str(rep["next_action"]));
  if (rep["arbitrate"]) {
    lines.push("申诉未被采纳：已停止对同一项返工，请你在验收卡上裁决。");
  }
  return lines.join("\n");
}

