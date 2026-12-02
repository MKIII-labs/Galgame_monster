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
