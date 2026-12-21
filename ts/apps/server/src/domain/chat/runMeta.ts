/**
 * Run Meta（P3 数据契约）：一轮 Agent 执行的稳定摘要。
 *
 * 落库到 assistant.run_meta，供历史回显 / 轨迹 / 分享复用：
 * - goal / title：优先计划目标，其次结束原因标题 / 回答摘要；
 * - tldr：答案开头的结论摘要（保留原始 Markdown，优先取结束原因摘要，其次回答前几个块）；
 * - phases：计划步骤 / 里程碑优先，没有计划时按工具语义分组；
 * - summary：最终回答前几个 Markdown 块原文；
 * - artifacts：本轮写入 / 修改 / 删除的文件引用；
 * - reviews：验收复核次数与最终是否通过。
 *
 * 旧消息没有 run_meta 时前端按原有 plan / blocks / tools 兜底（推导不出阶段时退化为单阶段）。
 */
type Dict = Record<string, unknown>;
export interface RunMetaPhase {
  id: string;
  title: string;
  status: "done" | "doing" | "blocked" | "pending" | "warn";
  steps: number;
}
export interface RunMetaArtifact {
  path: string;
  action: "write" | "edit" | "delete";
}
export interface RunMeta {
  version: 1;
  goal: string;
  title: string;
  summary: string;
  /** 答案开头的 TL;DR 条目（原始 Markdown）；显式摘要来自 finish.summary，否则由后台 AI 摘要补齐。 */
  tldr: string[];
  /** TL;DR 来源：summary = 显式结束原因摘要；ai = 后台摘要；空 = 尚未生成。 */
  tldr_source?: "summary" | "ai" | "";
  status: string;
  phases: RunMetaPhase[];
  steps: number;
  duration_ms: number;
  artifacts: RunMetaArtifact[];
  reviews: { count: number; passed: boolean | null };
}
export interface RunMetaInput {
  plan?: unknown;
  tools?: unknown;
  blocks?: unknown;
  reviews?: unknown;
  endReason?: unknown;
  timing?: unknown;
  finalText?: unknown;
  task?: unknown;
  stopped?: boolean;
}
const FINISH_RE = /^(finish|done|complete|finished|task_done|task_complete|finish_task|agent_finish)$/i;
function isObj(v: unknown): v is Dict {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown): string {
  return v == null ? "" : String(v).trim();
}
function clip(s: string, n: number): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}
function planPhaseStatus(s: string): RunMetaPhase["status"] {
  if (s === "done" || s === "doing" || s === "blocked" || s === "pending") return s;
  return "pending";
}
function shortPhaseTitle(text: string, fallback: string): string {
  const t = text.trim();
  if (!t) return clip(fallback, 80);
  if (/记忆|memory/i.test(t)) return "记忆";
  if (/复现|定位|排查|诊断|规划|拆解|分析/.test(t)) return "定位";
  if (/修复|修改|实现|编写|写入|重构|调整|替换|补全|更新/.test(t)) return "修改";
  if (/交付|总结|汇报|报告|整理/.test(t)) return "交付";
  if (/运行|测试|验证|回归|pytest|单测|验收/.test(t)) return "验证";
  if (/读取|搜索|查找|浏览|扫描|收集|检索/.test(t)) return "读取";
  return clip(t, 8);
}
function phasesFromPlan(plan: Dict | null): RunMetaPhase[] {
  if (!plan) return [];
  const steps = arr(plan["steps"]).filter(isObj);
  const milestones = arr(plan["milestones"]).filter(isObj);
  if (milestones.length) {
    return milestones.slice(0, 12).map((m, i) => {
      const id = str(m["id"]) || ("M" + (i + 1));
      const ss = steps.filter((s) => str(s["milestone"]) === id);
      const done = ss.length > 0 && ss.every((s) => str(s["status"]) === "done");
      const doing = ss.some((s) => str(s["status"]) === "doing");
      const blocked = ss.some((s) => str(s["status"]) === "blocked");
      const status: RunMetaPhase["status"] = done ? "done"
        : (blocked ? "blocked" : (doing ? "doing" : "pending"));
      return {
        id, title: clip(str(m["title"]) || id, 80), status, steps: ss.length,
      };
    }).filter((p) => p.title);
  }
  const groups: Array<{ id: string; text: string; statuses: string[] }> = [];
  steps.forEach((s, i) => {
    const id = str(s["id"]) || ("S" + (i + 1));
    const full = str(s["text"]);
    const title = shortPhaseTitle(full, id);
    const st = str(s["status"]) || "pending";
    const last = groups[groups.length - 1];
    if (last && shortPhaseTitle(last.text, last.id) === title) {
      last.statuses.push(st);
      last.text = last.text || full;
    } else {
      groups.push({ id, text: full, statuses: [st] });
    }
  });
  return groups.slice(0, 12).map((g) => {
    let status: RunMetaPhase["status"] = "pending";
    if (g.statuses.some((x) => x === "blocked")) status = "blocked";
    else if (g.statuses.some((x) => x === "doing")) status = "doing";
    else if (g.statuses.length > 0 && g.statuses.every((x) => x === "done")) status = "done";
    else status = planPhaseStatus(g.statuses[g.statuses.length - 1] || "pending");
    return {
      id: g.id, title: shortPhaseTitle(g.text, g.id), status, steps: g.statuses.length,
    };
  });
}
function toolCategory(name: string): string {
  const n = String(name || "").toLowerCase();
  if (!n) return "执行";
  if (/skill|skill_read/.test(n)) return "Skill";
  if (/^memory/.test(n)) return "记忆";
  if (/^(read|read_file|read_files|list|list_dir|glob|grep|search|find|fetch|web|explore|codeindex|repomap|lsp|note\.|doc\.)/.test(n)) {
    return "读取";
  }
  if (/^(edit|write|write_file|multi_edit|make_dir|create|delete|move|rename|copy|patch|apply|note\.)/.test(n)) return "修改";
  if (/^(run|run_command|terminal|exec|bash|code|test|check|check_code|acceptance|verify|render|preview)/.test(n)) {
    return "验证";
  }
  return "执行";
}
function phasesFromTools(tools: Dict[], finalStatus: string): RunMetaPhase[] {
  const out: Array<{ title: string; count: number; failed: boolean }> = [];
  for (const t of tools) {
    const label = toolCategory(str(t["tool"]));
    let p = out.find((x) => x.title === label);
    if (!p) {
      p = { title: label, count: 0, failed: false };
      out.push(p);
    }
    p.count += 1;
    if (t["ok"] === false) p.failed = true;
  }
  return out.slice(0, 8).map((p, i) => {
    let status: RunMetaPhase["status"] = "done";
    if (p.failed) status = finalStatus === "done" || finalStatus === "" ? "warn" : "blocked";
    return {
      id: "P" + (i + 1), title: p.title, status, steps: p.count,
    };
  });
}
function actionOfTool(name: string): RunMetaArtifact["action"] | null {
  const n = String(name || "").toLowerCase();
  if (/^(delete_file|delete|remove_file)/.test(n)) return "delete";
  if (/^(write_file|create_file|make_dir|write$|create$)/.test(n)) return "write";
  if (/^(edit_file|multi_edit|apply_patch|patch|edit|move|rename|copy)/.test(n)) return "edit";
  if (/write/.test(n)) return "write";
  if (/edit|patch/.test(n)) return "edit";
  return null;
}
function artifactPaths(args: Dict): string[] {
  const out: string[] = [];
  const add = (v: unknown): void => {
    if (typeof v === "string" && v.trim()) out.push(v.trim());
  };
  add(args["path"]);
  add(args["file"]);
  add(args["target"]);
  for (const k of ["paths", "files"]) {
    for (const x of arr(args[k])) add(x);
  }
  for (const k of ["edits", "changes", "files"]) {
    for (const x of arr(args[k])) {
      if (isObj(x)) {
        add(x["path"]);
        add(x["file"]);
      }
    }
  }
  return out;
}
function artifactsFromTools(tools: Dict[]): RunMetaArtifact[] {
  const seen = new Set<string>();
  const out: RunMetaArtifact[] = [];
  for (const t of tools) {
    const action = actionOfTool(str(t["tool"]));
    if (!action) continue;
    const args = isObj(t["args"]) ? t["args"] : {};
    for (const path of artifactPaths(args)) {
      const key = action + "|" + path;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path: clip(path, 240), action });
      if (out.length >= 20) return out;
    }
  }
  return out;
}
function shortPath(path: string): string {
  const s = String(path || "").replace(/\\/g, "/");
  const base = s.split("/").pop() || s;
  return clip(base, 20);
}
function readToolPaths(args: Dict): string[] {
  const out: string[] = [];
  const add = (v: unknown): void => {
    if (typeof v === "string" && v.trim()) out.push(v.trim());
  };
  add(args["path"]);
  add(args["file"]);
  add(args["target"]);
  for (const k of ["paths", "files"]) {
    for (const x of arr(args[k])) add(x);
  }
  return out;
}
/** 命令短名：取可执行文件名；`python -m pytest -q` → `pytest`。 */
function commandLabel(args: Dict): string {
  let parts: string[] = [];
  if (Array.isArray(args["argv"])) {
    parts = args["argv"].map((x) => str(x)).filter(Boolean);
  } else {
    const raw = str(args["command"]) || str(args["cmd"]) || str(args["script"]);
    if (raw) parts = raw.trim().split(/\s+/).filter(Boolean);
  }
  if (!parts.length) return "命令";
  let i = 0;
  while (i < parts.length) {
    const base = (parts[i].split(/[\\/]/).pop() || "").toLowerCase().replace(/\.exe$/, "");
    if (/^python(\d+(\.\d+)?)?$/.test(base) || base === "py" || base === "node") {
      i += 1;
      if (parts[i] === "-m" || parts[i] === "-c" || parts[i] === "-e") {
        i += 1;
        break;
      }
      if (parts[i] && !parts[i].startsWith("-")) break;
      continue;
    }
    break;
  }
  const token = parts[i] || parts[0] || "";
  const base = token.split(/[\\/]/).pop() || token;
  return clip(base.replace(/\.(exe|cmd|bat|ps1|sh)$/i, ""), 18) || "命令";
}
function commandOutcome(result: string, ok: boolean): string {
  const r = String(result || "");
  const passed = r.match(/(\d+)\s+passed\b/i);
  if (passed) return passed[1] + " passed";
  const failed = r.match(/(\d+)\s+failed\b/i);
  if (failed) return failed[1] + " failed";
  if (/结论[:：]\s*成功/.test(r)) return "成功";
  if (/结论[:：]\s*失败/.test(r)) return "失败";
  return ok ? "完成" : "失败";
}
/** 动作链摘要：读取 N 个文件 → 修改 xxx → pytest 3 passed（最多 3 段）。 */
function actionChainFromTools(tools: Dict[]): string {
  const readPaths = new Set<string>();
  const editPaths: string[] = [];
  let readCount = 0;
  let editCount = 0;
  let verifyText = "";
  let memCount = 0;
  let otherCount = 0;
  for (const t of tools) {
    const name = str(t["tool"]);
    const low = name.toLowerCase();
    const args = isObj(t["args"]) ? t["args"] : {};
    if (!low) continue;
    if (/^memory/.test(low)) {
      memCount += 1;
      continue;
    }
    if (/^(read|read_file|read_files|list|list_dir|glob|grep|search|find|fetch|web|explore|codeindex|repomap|lsp|note\.|doc\.|attachment)/.test(low)) {
      readCount += 1;
      readToolPaths(args).forEach((p) => readPaths.add(p));
      continue;
    }
    if (/^(edit_file|write_file|multi_edit|apply_patch|patch|edit|move|rename|copy|delete|make_dir|create|apply_worktree)/.test(low)) {
      editCount += 1;
      readToolPaths(args).forEach((p) => {
        if (!editPaths.includes(p)) editPaths.push(p);
      });
      continue;
    }
    if (/^(run|run_command|terminal|exec|bash|test|check|check_code|acceptance|verify|render|preview)/.test(low)) {
      if (/^(run|run_command|terminal|exec|bash|test|check|check_code|verify)$/.test(low)) {
        verifyText = commandLabel(args) + " " + commandOutcome(str(t["result"]), t["ok"] !== false);
      } else if (!verifyText) {
        verifyText = t["ok"] === false ? "验证失败" : "验证通过";
      }
      continue;
    }
    otherCount += 1;
  }
  const segs: string[] = [];
  if (readCount) {
    segs.push(readPaths.size ? `读取 ${readPaths.size} 个文件` : `读取 ${readCount} 次`);
  }
  if (editCount) {
    if (editPaths.length === 1) segs.push("修改 " + shortPath(editPaths[0]));
    else if (editPaths.length > 1) segs.push("修改 " + editPaths.length + " 个文件");
    else segs.push("修改 1 处");
  }
  if (verifyText) segs.push(verifyText.trim());
  if (memCount) segs.push("写入记忆");
  if (!segs.length && otherCount) segs.push("执行 " + otherCount + " 步");
  return segs.slice(0, 3).join(" → ");
}
/** 只去掉模型生成的固定声明前缀；保留正文原始 Markdown（公式 / 代码块 / 列表等）。 */
function stripSummaryPrefix(raw: string): string {
  return String(raw || "").replace(/^本轮由模型声明完成[:：]\s*/, "").trim();
}
/** 取 Markdown 文档的前几个顶层块（空行分块；围栏代码块整块保留），不切块内字符。 */
function firstMarkdownBlocks(raw: string, maxBlocks = 3): string {
  const text = String(raw || "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length && blocks.length < maxBlocks) {
    while (i < lines.length && lines[i].trim() === "") i += 1;
    if (i >= lines.length) break;
    const start = i;
    const fence = /^\s*(```+|~~~+)/.exec(lines[i]);
    if (fence) {
      const marker = fence[1] || "```";
      i += 1;
      while (i < lines.length) {
        const close = /^\s*(```+|~~~+)\s*$/.exec(lines[i]);
        if (close && (close[1] || "").startsWith(marker[0] || "`")
          && (close[1] || "").length >= marker.length) {
          i += 1;
          break;
        }
        i += 1;
      }
    } else {
      i += 1;
      while (i < lines.length && lines[i].trim() !== "") i += 1;
    }
    blocks.push(lines.slice(start, i).join("\n"));
  }
  return blocks.join("\n\n").trim();
}
function answerRawText(input: RunMetaInput): string {
  const blocks = arr(input.blocks).filter(isObj);
  const answerTexts = blocks.filter((b) => str(b["kind"]) === "text" && str(b["role"]) === "answer" && str(b["text"]))
    .map((b) => str(b["text"]));
  return answerTexts.length ? answerTexts[answerTexts.length - 1] : str(input.finalText);
}
/** 生成 TL;DR 条目：保留原始 Markdown，不再做字符删除、分句或固定字数截断。 */
function tldrFromText(raw: string): string[] {
  const text = stripSummaryPrefix(raw);
  return text ? [text] : [];
}
function summaryFromInput(input: RunMetaInput): string {
  return firstMarkdownBlocks(stripSummaryPrefix(answerRawText(input)), 3);
}
export function buildRunMeta(input: RunMetaInput = {}): RunMeta {
  const plan = isObj(input.plan) ? input.plan : null;
  const er = isObj(input.endReason) ? input.endReason : {};
  const tools = arr(input.tools).filter(isObj);
  const workTools = tools.filter((t) => !FINISH_RE.test(str(t["tool"])));
  const status = str(er["kind"]) || (input.stopped ? "stopped" : "done");
  const goal = clip(str(plan?.["goal"]), 200);
  let phases = phasesFromPlan(plan);
  if (!phases.length) phases = phasesFromTools(workTools, status);
  if (!phases.length) {
    phases = [{
      id: "run", title: "执行过程", status: status === "done" || status === "" ? "done" : "blocked", steps: 0,
    }];
  }
  const summary = summaryFromInput(input);
  const erSummary = str(er["summary"]);
  const tldr = tldrFromText(erSummary);
  const erTitle = str(er["title"]);
  const genericTitle = !erTitle || /^(任务完成|本轮完成|完成)$/.test(erTitle);
  const task = clip(str(input.task), 80);
  const actionChain = actionChainFromTools(workTools);
  const title = goal || (!genericTitle ? clip(erTitle, 80) : "")
    || task || clip(actionChain, 80)
    || clip(erSummary, 80) || clip(summary, 80)
    || "任务执行";
  const reviewList = arr(input.reviews).filter(isObj);
  let passed: boolean | null = null;
  if (reviewList.length) {
    const flags = reviewList.map((r) => r["passed"] === false ? false : (r["passed"] === true ? true : null));
    passed = flags.includes(false) ? false : (flags.includes(true) ? true : null);
  }
  const timing = isObj(input.timing) ? input.timing : {};
  const totalMs = Number(timing["total_ms"]);
  const durationMs = Number.isFinite(totalMs) && totalMs > 0 ? Math.trunc(totalMs) : 0;
  return {
    version: 1, goal, title, summary, tldr, tldr_source: tldr.length ? "summary" : "",
    status, phases, steps: workTools.length, duration_ms: durationMs,
    artifacts: artifactsFromTools(workTools), reviews: { count: reviewList.length, passed },
  };
}
