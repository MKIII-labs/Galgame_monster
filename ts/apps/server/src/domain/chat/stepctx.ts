/** 步骤上下文里的「等用户拍板」判定：对齐 app/stepctx.py 的 _pending_decision。 */

const DECISION_ASK_RE =
  /要不要|是否需要|是否|需要我|要我|你想|你希望|你倾向|选哪|哪个|哪种|哪一套|可以吗|行吗|确认一下/;
const DECISION_CONTINUE_HINT = ["继续", "下一步", "接着"];
const DECISION_SECTION_RE =
  /需要你(?:决定|确认|拍板|选择)|等你(?:确认|决定|拍板|选择)|请你(?:决定|确认|拍板|选择)|你来(?:决定|定|选|拍板)|由你(?:决定|定|选)|按你的来|选一个|三选一|二选一/;
const HANDOFF_RE = /你直接说|按你的来|你来定|你拍板|等你(?:确认|决定|拍板)/;
const DECISION_CHOICE_RE = /(?:^|\n)\s*\d+[.、]\s|备选|选项|方案\s*[A-Za-z1-9]/m;

/** 结尾是否是「等你拍板」的决策问句。 */
export function pendingDecision(text: unknown, width = 160): boolean {
  const lines = String(text ?? "")
    .split(/\r\n|\r|\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!lines.length) return false;
  const tail = lines[lines.length - 1];
  if (tail.length <= width && /[?？]\s*$/.test(tail)) {
    if (DECISION_CONTINUE_HINT.some((k) => tail.includes(k))) return false;
    if (DECISION_ASK_RE.test(tail)) return true;
    if (tail.includes("还是") && /选|哪个|用|方案|版本/.test(tail)) return true;
  }
  let block = lines.slice(-10).join("\n");
  if (block.length > 1000) block = block.slice(-1000);
  if (!(DECISION_SECTION_RE.test(block) || HANDOFF_RE.test(block))) return false;
  const hasQuestion = /[?？]/.test(block);
  const hasChoices = DECISION_CHOICE_RE.test(block);
  return hasQuestion || hasChoices;
}

const CONTINUE_ASK = [
  "要不要我继续", "要不要继续", "需要我继续", "是否要我继续", "我可以继续",
  "要继续", "是否继续", "需要继续", "要我继续", "继续吗", "接着做吗",
];
const COMPLETE_WORDS = [
  "已完成", "全部完成", "任务完成", "已经完成", "改完了", "都改好了",
  "全部改好", "已经改好", "搞定", "完成了",
];
const DEV_GOAL = [
  "实现", "开发", "重构", "迁移", "改造", "新增", "修复", "做一个",
  "搞一个", "写一个", "完成整个", "补齐", "加上", "接入",
];
const PROMISE_WORK = [
  "先读", "先看", "先改", "先查", "先确认", "先补", "先加", "先跑",
  "现在去", "现在把", "现在开始", "现在改", "现在加", "现在读", "现在补",
  "下一步", "这一批", "同时确认", "同时改", "再读", "再改", "再补",
  "读清", "读一下", "接上", "再接",
];
const ACTION_RE = /(?:现在|接下来|下一步|然后|接着|下面|随后).{0,30}(?:重写|重做|重测|重建|重新|再试|再跑|再测|再算|改成|换成|换掉|跑一遍|测一遍|处理|修改|改掉|读取|写入|补|加上|删掉|执行|动手|验证|看一下|看看)/;
const FUTURE_ACTION_RE = /(?:我会|我将|我这就|马上|随后)(?:先|再|把|去|开始)?.{0,12}(?:插入|写入|修改|改掉|加上|加入|补上|补进|删掉|重写|替换|运行|验证|读取|查看)/;
const BLOCKED_RE = /无法(?:继续|完成|写出|进行)|没法(?:继续|完成)|不能继续|做不下去|(?:拿不到|没有拿到|无法获取|获取不到)(?:题面|题干|文件|内容|图片|数据|素材|参数)?|缺少(?:题面|题干|材料|信息|参数|文件|数据|输入)|需要你(?:提供|补充|确认|发|给)|等你(?:提供|补充|发|给|确认)/;
const SELF_CONTINUE = ["我会继续", "我继续", "我先继续", "先继续做", "我自己继续", "我会先", "我先把", "接下来我"];

function tailAsks(text: string, width = 80): boolean {
  const t = text.trim();
  return CONTINUE_ASK.some((k) => t.slice(-width).includes(k));
}

function claimsComplete(text: string): boolean {
  const t = text.trim();
  return COMPLETE_WORDS.some((k) => t.slice(-160).includes(k));
}

function tailPromisesWork(text: string, width = 120): boolean {
  const t = text.trim();
  if (t.endsWith("：") || t.endsWith(":")) return true;
  const tail = t.slice(-width);
  if (PROMISE_WORK.some((k) => tail.includes(k))) return true;
  return ACTION_RE.test(tail) || FUTURE_ACTION_RE.test(tail);
}

function claimsBlocked(text: string): boolean {
  const t = text.trim();
  if (!t || !BLOCKED_RE.test(t.slice(-200))) return false;
  return !SELF_CONTINUE.some((k) => t.slice(-80).includes(k));
}

function pendingSteps(plan: unknown): string[] {
  const p = plan && typeof plan === "object" ? plan as Record<string, unknown> : {};
  const steps = Array.isArray(p["steps"]) ? p["steps"] as unknown[] : [];
  const out: string[] = [];
  for (const raw of steps) {
    if (!raw || typeof raw !== "object") continue;
    const s = raw as Record<string, unknown>;
    const status = String(s["status"] ?? "pending");
    if (status === "done" || status === "blocked") continue;
    const text = String(s["text"] ?? "").trim();
    if (text) out.push(text);
  }
  return out;
}

export interface AutoContinueReason {
  why: string;
  msg: string;
}

/** 每 N 个工具轮提醒一次整理本会话记忆。 */
export function memoryOrganizeHint(
  rounds: number,
  nodes: number,
  edges: number,
  softLimit = 60,
  every = 20,
): string {
  if (every <= 0 || rounds <= 0 || rounds % every !== 0) return "";
  const over = softLimit > 0 && nodes >= softLimit;
  const bootstrap = edges === 0 && nodes > 20;
  if (!over && !bootstrap) return "";
  return `【记忆整理】本会话记忆已有 ${nodes} 条、${edges} 条关系。`
    + "若本轮新增了事件 / 进展，先合并同主题重复（保留信息最全的一条，"
    + "update 合并正文与别名、其余 delete），删除过时条目，"
    + "并给关键事件补一条 purpose / cause / condition / means 关系，"
    + "每条连线都要写清 fact（一句话说明依据）；旧结论被推翻时用 link 写新陈述即可自动替代旧边。"
    + "整理完再继续当前任务。";
}

/**
 * 判断「模型想收尾，但任务其实没做完」。对齐 app/stepctx.py 的 auto_continue_reason：
 * 结尾征询继续、计划还有未完成步骤、说而不做、多步任务还没计划。
 */
export function autoContinueReason(
  plan: unknown,
  visible: unknown,
  toolCount: number,
  wrote: boolean,
  goal: unknown,
  first = false,
  agentMode = false,
): AutoContinueReason | null {
  const text = String(visible ?? "");
  const todo = pendingSteps(plan);
  if (claimsBlocked(text)) return null;
  if (pendingDecision(text)) return null;
  if (tailAsks(text)) {
    return {
      why: "结尾在征询用户",
      msg: "上一轮的结尾在征询用户，但任务还没结束。能自己判断的直接做，不要问「要不要」；"
        + "只有确实需要用户拍板（不可逆操作、涉及偏好）时才用 ask_user。"
        + "如果已经完成，明确说「已完成」并给出结论。",
    };
  }
  if (claimsComplete(text) && text.length >= 300 && !tailPromisesWork(text)) return null;
  if (text.length >= 300 && !tailPromisesWork(text) && !todo.length) return null;
  if (agentMode && todo.length) {
    const lines = todo.slice(0, 8).map((x) => "- " + x).join("\n");
    return {
      why: `计划还有 ${todo.length} 步未完成`,
      msg: `上一轮没有调用工具就结束了，但计划里还有 ${todo.length} 步没完成：\n${lines}\n\n`
        + "直接继续做下一步，不要问「要不要」。某一步确实做不了就把该步标成 blocked 并说明原因；"
        + "如果已经全部做完，把计划全部标成 done 再给最终结论。",
    };
  }
  if (claimsComplete(text)) return null;
  if (agentMode && toolCount >= 1 && tailPromisesWork(text)) {
    return {
      why: "结尾说了要做但没调用工具",
      msg: "你上一轮动过手，但结尾既没有宣布完成，也没有再调用工具，任务就停在那里了。"
        + "现在直接做：读完就改、改完就验证，不要在正文里描述下一步却不执行。"
        + "确实做不了（缺参数、需要用户决定）就明确说卡在哪里，或用 ask_user 问清。",
    };
  }
  const g = String(goal ?? "");
  if (agentMode && first && toolCount === 0 && !wrote && DEV_GOAL.some((k) => g.includes(k))) {
    return {
      why: "多步任务还没有执行计划",
      msg: "这次是多步任务，但还没有执行计划。先用 update_plan 列出 3–8 步"
        + "（每步写清改哪个文件 / 验证什么），再按计划执行；"
        + "如果确实只需要一步，就直接做完并说明，不要停在询问上。",
    };
  }
  return null;
}

// ---------------------------------------------------------------- 过程纠偏软提示
//
// 以下函数对齐 app/stepctx.py 的其余部分：只生成给模型看的短提示，不改变能力。

type Dict = Record<string, unknown>;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function strOf(v: unknown): string {
  return v == null ? "" : String(v);
}

function arrOf(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function planSteps(plan: unknown): Dict[] {
  return arrOf((isDict(plan) ? plan : {})["steps"]).filter(isDict);
}

const REASONING_KEYWORDS = ["下一步", "接下来", "所以", "因为", "需要先", "应该", "决定", "结论"];

/** 按中英文句末标点与换行切句；不切英文句点（小数点和文件名会误伤）。 */
export function sentences(text: unknown): string[] {
  const t = strOf(text).replace(/\r\n/g, "\n").trim();
  if (!t) return [];
  const out: string[] = [];
  let buf = "";
  for (const ch of t) {
    buf += ch;
    if ("。！？!?\n".includes(ch)) {
      const s = buf.trim();
      if (s) out.push(s);
      buf = "";
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/**
 * 推理摘要：取「最后两句 + 含结论词的句子」，超长保尾部。
 * reasoning 不能原样回灌（部分接口会拒），但完全丢掉会让模型忘了判断依据。
 */
export function summarizeReasoning(text: unknown, limit = 240): string {
  const ss = sentences(text);
  if (!ss.length) return "";
  const keep = new Set<number>();
  for (let i = Math.max(0, ss.length - 2); i < ss.length; i += 1) keep.add(i);
  for (let i = Math.max(0, ss.length - 6); i < ss.length; i += 1) {
    if (REASONING_KEYWORDS.some((k) => ss[i].includes(k))) keep.add(i);
  }
  let picked = [...keep].sort((a, b) => a - b).map((i) => ss[i]).join("").trim();
  if (limit > 0 && picked.length > limit) {
    picked = "…" + picked.slice(-limit).replace(/^[，。；\s]+/, "");
  }
  return picked;
}

/**
 * 失败尝试的半成品备忘录：推理结论 + 已写出的正文尾部。
 *
 * 正文已经被前端 rewind 回滚，不能当 assistant 消息回灌（会和重试后的新正文拼接）；
 * 但整段丢掉会让模型从头重写，所以压成一条 note 交给下一次 attempt。
 */
export function attemptMemoText(
  reasoning: unknown,
  visible: unknown,
  limit = 1400,
): string {
  const v = String(visible ?? "").trim();
  const body = v
    ? "上次已写出的正文（未完成，已被回滚）：\n" + (v.length > 800 ? "…" + v.slice(-800) : v)
    : "";
  // 正文优先保留：它决定「接着写」能省多少；推理只吃剩余预算
  const reserve = Math.max(80, Math.min(600, limit - (body ? body.length + 2 : 0)));
  const r = summarizeReasoning(reasoning, reserve).trim();
  const parts: string[] = [];
  if (r) parts.push("推理要点：" + r);
  if (body) parts.push(body);
  return parts.join("\n\n").slice(0, limit);
}

const FAIL_HINTS: Array<[string, string[], string]> = [
  ["edit_file", ["未找到", "找不到", "不是唯一", "不唯一", "必须唯一"],
    "old 片段与文件当前内容对不上：先 read_file 看清原文（缩进、空行也要一致），"
    + "或改用 write_file 整篇写入。"],
  ["read_file", ["不存在", "找不到", "No such file"],
    "路径不存在：先 list_dir 确认目录结构与文件名大小写。"],
  ["list_dir", ["不存在", "找不到", "No such file"],
    "目录不存在：先确认沙箱根目录，再逐层往下看。"],
  ["run_command", ["超时", "timeout", "拒绝", "不允许", "白名单"],
    "命令没有正常结束：拆成更小的命令、只跑单个测试；"
    + "被白名单拒绝时如实说明，不要换写法绕过。"],
  ["write_file", ["语法", "SyntaxError", "自检"],
    "写入后自检失败：按报错里的第一处行号修正，不要整篇重写。"],
];
const FAIL_GENERIC =
  "先判断是哪一类问题：参数写错 / 前提假设不成立（文件已变、目录不存在）/ 方法选错。";

/** 工具失败时追加的一段诊断；匹配不到就给通用分类法。 */
export function failDiagnose(name: string, errText: unknown): string {
  const err = strOf(errText);
  for (const [tool, keys, hint] of FAIL_HINTS) {
    if (tool !== name) continue;
    if (keys.some((k) => err.includes(k))) {
      return "【失败诊断】" + hint + "\n不要用完全相同的参数重试。";
    }
  }
  return "【失败诊断】" + FAIL_GENERIC + "\n不要用完全相同的参数重试。";
}

/** 只在「还剩 3 轮」时提醒一次收尾；其它轮次返回空串。 */
export function budgetHint(rounds: number, maxRounds: number): string {
  const r = Math.trunc(Number(rounds));
  const m = Math.trunc(Number(maxRounds));
  if (!Number.isFinite(r) || !Number.isFinite(m)) return "";
  if (m <= 3 || r <= 0) return "";
  if (m - r !== 3) return "";
  return "【预算】还剩 3 轮工具调用。优先把当前这一步收尾；"
    + "没做完的部分明确告诉用户还剩什么，不要硬凑。";
}

export const PROGRESS_EVERY = 20;

/** 每 20 轮注入一次「先自查、再决定要不要继续」的软提示。 */
export function progressHint(rounds: number): string {
  const r = Math.trunc(Number(rounds));
  if (!Number.isFinite(r) || r <= 0 || r % PROGRESS_EVERY !== 0) return "";
  return `【进度检查】这已经是第 ${r} 轮工具循环。先用一两句话说明：`
    + "已经完成了什么、还剩什么；如果已经满足用户要求，就直接收尾并给结论，"
    + "不要为了「更完整」继续扩大范围。";
}

function milestoneTitle(plan: unknown, mid: string): string {
  for (const m of arrOf((isDict(plan) ? plan : {})["milestones"]).filter(isDict)) {
    if (strOf(m["id"]) === mid) return strOf(m["title"]) || mid;
  }
  return mid;
}

/**
 * 计划体检：发现/失败/里程碑完成/长期没更新时，要求用 plan_patch 改计划。
 * 只给具体动作，不说「请更新计划」这种泛化提醒。
 */
export function planHealthHint(
  plan: unknown,
  roundsSinceUpdate = 0,
  recentFailures = 0,
  milestoneDone = "",
  planStale = 0,
): string {
  const steps = planSteps(plan);
  if (!steps.length) return "";
  const since = Math.trunc(Number(roundsSinceUpdate)) || 0;
  const fails = Math.trunc(Number(recentFailures)) || 0;
  const stale = Math.trunc(Number(planStale)) || 0;
  if (milestoneDone) {
    return `【计划体检】里程碑「${milestoneDone}」已经完成。用 plan_patch 把下一个里程碑`
      + "展开成 2–6 个可执行步骤（每步带 verify），并把刚完成这一步的经验"
      + "记进 log（kind=decision）；不要重写整份计划。";
  }
  if (fails >= 2) {
    return `【计划体检】最近 ${fails} 个工具失败。先用 plan_patch 处理：`
      + "把失败那步拆小、换验证方式，或标 blocked 并写清缺什么；"
      + "不要用同样的参数再试一次。";
  }
  if (stale >= 1) {
    return `【计划体检】计划已经连续 ${stale} 轮没有变化。如果这轮拿到了新事实`
      + "（报错、约束、接口不符），用 plan_patch 记录 discovery 并改受影响步骤；"
      + `如果计划仍然成立，就在正文里明确说「计划不变，因为…」，不要默默略过。`;
  }
  if (since >= 6) {
    return `【计划体检】已经 ${since} 轮没有更新计划。检查一下：里程碑是否该推进 / `
      + "步骤是否还准确；有新结论就 plan_patch，没有就继续。";
  }
  return "";
}

/** 计划连续多轮没推进：按活文档要求强制重写，而不是只提醒。 */
export function planReplanHint(planStale: number): string {
  const stale = Math.trunc(Number(planStale)) || 0;
  if (stale < 2) return "";
  return `【计划体检】计划已经连续 ${stale} 轮没有推进。本轮**先调用 update_plan 提交修订版**`
    + "（保留已完成步骤，重写剩余步骤 / 里程碑 / deps），再继续执行；"
    + "只补 log、或只在正文里说「计划不变」，都不算推进。";
}

/** 按 deps 计算「现在就能做」的步骤：doing 优先，其次依赖已完成的 pending。 */
export function readySteps(plan: unknown, limit = 3): Dict[] {
  const steps = planSteps(plan);
  const byId = new Map<string, Dict>();
  for (const s of steps) byId.set(strOf(s["id"]), s);
  const done = new Set<string>();
  for (const [sid, s] of byId) {
    if (strOf(s["status"]) === "done") done.add(sid);
  }
  const depsOk = (s: Dict): boolean => {
    for (const d of arrOf(s["deps"])) {
      const key = strOf(d);
      if (!key || !byId.has(key)) continue;
      if (!done.has(key)) return false;
    }
    return true;
  };
  const out: Dict[] = [];
  const seen = new Set<string>();
  for (const s of steps) {
    if (strOf(s["status"]) !== "doing") continue;
    const sid = strOf(s["id"]);
    if (seen.has(sid)) continue;
    seen.add(sid);
    out.push(s);
  }
  const pending: Dict[] = [];
  for (const s of steps) {
    if (strOf(s["status"]) !== "pending" || !depsOk(s)) continue;
    const sid = strOf(s["id"]);
    if (seen.has(sid)) continue;
    seen.add(sid);
    pending.push(s);
  }
  const anchor = out.length
    ? strOf(out[0]["milestone"])
    : (pending.length ? strOf(pending[0]["milestone"]) : "");
  if (anchor) {
    pending.sort((a, b) => (strOf(a["milestone"]) === anchor ? 0 : 1)
      - (strOf(b["milestone"]) === anchor ? 0 : 1));
  }
  const cap = Math.max(1, Math.trunc(Number(limit)) || 3);
  for (const s of pending) {
    out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}

/** 给模型看的「本轮可执行」清单：具体到 milestone / step / verify / 可并行。 */
export function planReadyHint(plan: unknown, limit = 3): string {
  const ready = readySteps(plan, limit);
  if (!ready.length) return "";
  const lines = ["【本轮可执行】"];
  ready.forEach((s, i) => {
    const sid = strOf(s["id"]);
    const mid = strOf(s["milestone"]);
    const title = mid ? milestoneTitle(plan, mid) : "";
    const head = `${mid} ${sid}`.trim();
    const text = strOf(s["text"]).trim();
    let line = "- " + `${head} ${text}`.trim();
    if (s["verify"]) line += `（验证：${strOf(s["verify"])}）`;
    if (strOf(s["status"]) === "doing") {
      line = "- 继续：" + line.slice(2);
    } else if (i > 0) {
      line += "  ← 与上一步互不依赖，可同一轮并行";
    }
    if (title) line += `  [${title}]`;
    lines.push(line);
  });
  if (ready.length > 1) {
    const mids = new Set(ready.map((s) => strOf(s["milestone"])));
    if (mids.size === 1 && !mids.has("")) {
      lines.push(`→ 建议本轮把 ${[...mids][0]} 这 ${ready.length} 步当一个切片一起做完，`
        + "完成后用 plan_patch 一次标状态，再进入下一个里程碑。");
    } else {
      lines.push("→ 建议本轮把这些步骤一起推进，做完用 plan_patch 一次标状态，"
        + "不要一步一轮。");
    }
  }
  return lines.join("\n");
}

/** 整份计划做完、但还没写复盘时，催一次 Outcomes & Retrospective。 */
export function planRetroHint(plan: unknown): string {
  const steps = planSteps(plan);
  if (!steps.length) return "";
  if (steps.some((s) => strOf(s["status"]) !== "done")) return "";
  if (strOf((isDict(plan) ? plan : {})["retro"]).trim()) return "";
  return "【收尾复盘】计划已全部完成，但还没有复盘。用 plan_patch 写 retro，3–6 行说清："
    + "①实际交付了什么；②与计划的偏差 / 没做的部分；③可复用的经验。"
    + "写完再给用户收尾结论，不要开新范围。";
}

// 正文里「宣称已经完成」的说法：用来发现「说了完成、计划却没回标」。
const SYNC_DONE_RE = /完成|已通过|已跑|跑通|全绿|已改|已补|已实现|已同步|通过|PASS|done/i;
const SYNC_NEG_RE =
  /未完成|没完成|没做完|未做|没做|未跑|没跑|还没|尚未|未通过|待做|待办|待定|待补|待跑|待改|待验证|失败|FAIL/i;
// 「0 FAIL / 零失败」是成功口径，不能当否定词。
const SYNC_OK_RE = /0\s*FAIL|FAIL\s*0|FAIL\s*数?\s*(?:为)?\s*0|零失败|0\s*(?:个)?失败/gi;
// 步骤 id（S1 / M1S2 / S10）：前后不能再接字母数字，避免命中变量名。
const STEP_ID_RE = /(?<![A-Za-z0-9])M?\d*S\d+(?![0-9A-Za-z])/g;

/** 正文说某步已完成 / 已通过，但计划里还没标 done → 返回这些步骤 id。 */
export function planSyncGaps(plan: unknown, text: unknown, limit = 3): string[] {
  const steps = planSteps(plan);
  const by = new Map<string, Dict>();
  for (const s of steps) {
    const sid = strOf(s["id"]).toUpperCase();
    if (sid) by.set(sid, s);
  }
  if (!by.size || !strOf(text)) return [];
  const gaps: string[] = [];
  for (let sent of strOf(text).split(/[。；;！!？?\n，,]/)) {
    sent = sent.replace(SYNC_OK_RE, "");
    if (SYNC_NEG_RE.test(sent) || !SYNC_DONE_RE.test(sent)) continue;
    for (const m of sent.matchAll(STEP_ID_RE)) {
      const sid = m[0].toUpperCase();
      const st = by.get(sid);
      if (!st || strOf(st["status"]) === "done") continue;
      if (!gaps.includes(sid)) {
        gaps.push(sid);
        if (gaps.length >= limit) return gaps;
      }
    }
  }
  return gaps;
}

/** 计划回标：正文宣称完成、计划里没标 done 时，先把状态补上再往下做。 */
export function planSyncHint(plan: unknown, text: unknown): string {
  const gaps = planSyncGaps(plan, text);
  if (!gaps.length) return "";
  return `【计划回标】正文里已经说到 ${gaps.join("、")} 完成 / 通过，但计划里还没标 done。`
    + "本轮先用 plan_patch 的 update_steps 把这些步骤标 done（挂了验收项的顺便记证据），"
    + "再继续后面的步骤；否则计划卡会一直显示它们没做完。";
}

/** 收尾时用一行点名没做完的步骤：「未完成：xxx；yyy；另有 N 步。」 */
export function planPendingLine(plan: unknown, limit = 2, width = 30): string {
  const left = stepsPending(plan);
  if (!left.length) return "";
  let txt = "未完成：" + left.slice(0, limit)
    .map((t) => (t.length <= width ? t : t.slice(0, width) + "…")).join("；");
  if (left.length > limit) txt += `；另有 ${left.length - limit} 步`;
  return txt + "。";
}

function stepsPending(plan: unknown): string[] {
  const out: string[] = [];
  for (const s of planSteps(plan)) {
    const status = strOf(s["status"]);
    if (status === "done" || status === "blocked") continue;
    const text = strOf(s["text"]).trim();
    if (text) out.push(text);
  }
  return out;
}

// 「跨轮继续同一个计划」：只有明确的继续 / 进度提问才继承上一版计划；
// 用户开了新任务（再做一个 / 换个需求）就重新规划，避免被旧计划带跑。
const NEW_TASK_RE = /再做一个|另做一个|重新做|换个(?:需求|任务|项目)|新任务|从头(?:做|开始)|另一个任务/;
const CONT_PREFIX_RE =
  /^\s*(?:继续|接着|下一步|然后|还有|开始吧|做吧|继续吧|go\b|ok\b|好的?[，,。!！\s]*$|可以[，,。!！\s]*$|行[，,。!！\s]*$|开始[，,。!！\s]*$)/i;

/** 这一轮要不要把上一版计划装回 `plan_state`（供 plan_patch 继续改）。 */
export function planCanInherit(text: unknown, cont = false): boolean {
  if (cont) return true;
  const t = strOf(text).trim();
  if (!t || t.length > 240) return false;
  if (NEW_TASK_RE.test(t)) return false;
  return CONT_PREFIX_RE.test(t);
}

