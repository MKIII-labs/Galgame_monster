/**
 * 收尾提醒 / 完成声明核对 / 能力域判定：对齐 app/api/chat_nudge.py 的纯函数。
 * 不碰请求状态、不写会话。
 */
import legacyJson from "../../../../../packages/shared/src/generated/legacy-static.json";
import { parseCalls, type ToolCall } from "../agent/calls.ts";
import { extractBareCalls } from "../llm/text.ts";
import { stripUnknownTags } from "../llm/text.ts";
import { pendingDecision } from "./stepctx.ts";

type Dict = Record<string, unknown>;

const TOOL_GROUP_KEYS = (legacyJson as unknown as {
  agent: { tool_group_keys: Record<string, string[]> };
}).agent.tool_group_keys;

const ASK_INTENT_RE = /(问用户|询问用户|向用户(?:确认|提问|询问)|和用户(?:确认|对齐)|跟用户(?:确认|对齐)|让用户(?:选|确认|决定)|征求用户|ask\s+the\s+user|ask\s+user|check\s+with\s+the\s+user|confirm\s+with\s+the\s+user)/i;
const ASK_NEG_RE = /(不需要|无需|不用|不必|没必要).{0,8}(问|确认|询问|征求)|(no\s+need\s+to\s+ask|without\s+asking)/i;
const ASK_DECISION_RE = /(风格|样式|视觉|配色|设计|方向|方案|偏好|口味|需求|范围|格式|style|design|direction|preference|format)/i;
const PSEUDO_FINAL_WORDS = ["（调用工具）", "(调用工具)", "调用工具"];
const DONE_CLAIM_RE =
  /已(?:经)?(?:创建|添加|加入|登记|写入|保存|更新|删除|设置|安排|记录|存入|落库|记入|入|放入|放到|归档|建好|设好|写好|写完|完成|改短|改好|改成|修改|调整|精简|压缩|合并|补上|补进|记下|删掉|运行|执行|跑完|跑通|定位|找到|查到|搜到)|(?:建好|设好|写好|写完|存好|改短|改好|改完|删掉|记下|补上|跑完|跑通)了|现在(?:运行|执行|开始运行|开始执行)/;
const MEMORY_CLAIM_RE =
  /已(?:经)?(?:改短|改好|改成|修改|更新|调整|精简|压缩|合并|删除|删掉|记下|记录|补上|补进)|(?:改短|改好|改完|删掉|记下|补上|更新)了|现在(?:真的)?改|马上改|这就改|真的改/;
const PENDING_CLAIM_RE =
  /(?:工具|请求|调用|查询).{0,8}(?:已|已经)?(?:发出|发送|提交|执行)|(?:正在|马上|这就|立刻|我).{0,6}(?:查|查询|读取|拉取|搜索|获取|调用)|(?:等|等待).{0,10}(?:结果|返回|工具)|(?:我|先|来|去|马上|这就|立刻).{0,4}(?:看一下|看看|读一下|读读|写一下|查一下|搜一下|建一下|建(?!议)|加一下|加(?!油)|设置一下|设置|安排一下|安排|创建|修改|检查|分析)/;
const PENDING_CLAIM_SEARCH_RE =
  /(?:工具|请求|调用|查询).{0,8}(?:已|已经)?(?:发出|发送|提交|执行)|(?:正在|马上|这就|立刻|我).{0,6}(?:查一下|查查|查询|搜索|搜一下|搜搜|检索|拉取|抓取)|(?:等|等待).{0,10}(?:结果|返回|工具)/;
const QUESTION_RE =
  /(怎么|如何|为什么|为啥|是什么|有什么|什么(?:意思|区别|样|时候)|哪个|哪些|是否|能不能|可不可以|要不要|行不行|好不好|吗[？?]?$|呢[？?]?$)/;

const CAP_DOMAIN_KEYS: Record<string, string[]> = {
  calendar: ["日程", "会议", "安排", "提醒", "闹钟", "每周", "每天", "几点", "预约"],
  stock: ["股市", "股票", "持仓", "k线", "行情", "收益", "模拟盘", "标的", "个股"],
  memory: ["记忆", "记住", "回忆", "忘记", "知识库", "记一下", "帮我记"],
  observe: ["学习", "复盘", "错题", "练习", "刷题"],
};

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 按本轮通道选收尾提醒：原生可用时绝不提 ```tool。 */
export function nudgeMsg(native: boolean, nativeText: string, textMsg: string): string {
  return native ? nativeText : textMsg;
}

/** 思考里是否明确打算「先问用户一个会影响交付的选择」。 */
export function reasoningWantsAsk(reasoning: unknown): boolean {
  const t = String(reasoning ?? "");
  if (!t || t.length > 8000) return false;
  if (ASK_NEG_RE.test(t)) return false;
  return ASK_INTENT_RE.test(t) && ASK_DECISION_RE.test(t);
}

/** 第一轮：思考里说要问用户，却没调 ask_user 就开始执行工具 → 拦一次。 */
export function needsReasoningAskNudge(
  reasoning: unknown,
  toolCalls: ToolCall[] | null | undefined,
  nudged: boolean,
  rounds: number,
): boolean {
  if (nudged || rounds !== 0) return false;
  const calls = toolCalls ?? [];
  if (!calls.length) return false;
  if (calls.some((c) => (c.tool ?? "") === "ask_user")) return false;
  return reasoningWantsAsk(reasoning);
}

/** 正文只有「（调用工具）」这类占位文字 → 不是回答（零产出）。 */
export function isPseudoFinal(text: unknown): boolean {
  const t = String(text ?? "").trim();
  if (!t || t.length > 80) return false;
  if (!PSEUDO_FINAL_WORDS.some((w) => t.includes(w))) return false;
  let rest = t;
  for (const w of PSEUDO_FINAL_WORDS) rest = rest.split(w).join("");
  rest = rest.replace(/^[ \t\r\n。.!！?？…、,，]+|[ \t\r\n。.!！?？…、,，]+$/g, "");
  return !rest;
}

/** 把上一轮的真实结束原因插到最后一条 user 消息之前。 */
export function injectPrevEndNote(messages: Dict[], endReason: unknown): Dict[] {
  const text = String((isDict(endReason) ? endReason["text"] : "") ?? "").trim();
  if (!text || !messages.length) return messages;
  const note = `（系统）上一轮以「${text}」结束，不是正常完成。`
    + "不要猜测中断原因，也不要声称「工具没有返回结果」；先核对当前文件 / 会话状态再继续。";
  let idx = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]["role"] === "user") {
      idx = i;
      break;
    }
  }
  messages.splice(idx, 0, { role: "user", content: note });
  return messages;
}

/** 伪工具调用：模型把调用写成了纯文本（自创 XML / DeepSeek DSML），运行时不会执行。
 *  只做「点明 + 要求改用原生调用」，每回合最多提醒 2 次。 */
export const MSG_PSEUDO_CALL = "（系统）你刚才把**工具调用写成了纯文本**（例如 "
  + "`<run action=\"exec\">…</run>`、`<read action=\"file\">…</read>` 或 DeepSeek 的 DSML 标签）。"
  + "这些内容只是正文，**不会被当作工具执行**，所以你拿不到任何结果。"
  + "请改用原生工具调用（function calling / tools）重新发起；不要在正文里描述调用，"
  + "也不要自创 XML / DSML 写法。如果当前确实没有可用工具，直接说明缺哪个工具，"
  + "不要假装已经执行，也不要把结论写成「需要用户手动执行」。";

/** 去掉伪工具标签与残留控制块，并压缩多余空行。 */
export function cleanAssistantText(text: unknown): string {
  const s = stripUnknownTags(text ?? "");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

export function claimsDone(text: unknown): boolean {
  return DONE_CLAIM_RE.test(String(text ?? ""));
}

function toolFailed(t: Dict): boolean {
  return String(t["result"] ?? "").replace(/^\s+/, "").startsWith("❌");
}

/** 检查「已…」完成声明是否成立，返回警告文案（空串 = 成立）。 */
export function doneClaimVerdict(
  text: unknown,
  toolLog: Dict[],
  memWrote: boolean,
  agentMode = true,
): string {
  if (!String(text ?? "").trim() || !claimsDone(text)) return "";
  if (!agentMode) {
    if (memWrote || !claimsMemory(text)) return "";
    return "⚠ 系统核对：本轮没有写入知识库，以上「已改」的声明不成立。";
  }
  const okTools = toolLog.filter((t) => !toolFailed(t));
  if (!okTools.length && !memWrote) {
    return "⚠ 系统核对：本轮没有成功执行任何工具，以上「已…」的声明只是文字描述，并未真正执行。";
  }
  const okWrites = toolLog.filter((t) => t["write"] && !toolFailed(t));
  const failedWrites = toolLog.filter((t) => t["write"] && toolFailed(t));
  if (failedWrites.length && !okWrites.length) {
    return "⚠ 系统核对：本轮写操作全部失败，以上完成声明不成立。";
  }
  return "";
}

export function claimsMemory(text: unknown): boolean {
  const s = String(text ?? "");
  if (!MEMORY_CLAIM_RE.test(s)) return false;
  if (/现在(?:真的)?改|马上改|这就改|真的改|改短|改好/.test(s)) return true;
  return ["记忆", "条目", "节点"].some((k) => s.includes(k));
}

/** 「工具已发出 / 正在查」这类声明。 */
export function claimsPendingTool(text: unknown, agentMode = true): boolean {
  const pat = agentMode ? PENDING_CLAIM_RE : PENDING_CLAIM_SEARCH_RE;
  return pat.test(String(text ?? ""));
}

export function needsToolClaimNudge(
  text: unknown,
  hasTools: boolean,
  nudged: boolean,
  agentMode = true,
): boolean {
  return Boolean(text && claimsPendingTool(text, agentMode) && !hasTools && !nudged);
}

export function needsMemoryNudge(text: unknown, memWrote: boolean, nudged: boolean): boolean {
  return Boolean(text && claimsMemory(text) && !memWrote && !nudged);
}

export function needsEmptyFinalNudge(
  visible: unknown,
  reasoning: unknown,
  hasActions: boolean,
  hasControl: boolean,
  nudged: boolean,
): boolean {
  return Boolean(
    !String(visible ?? "").trim() && String(reasoning ?? "").trim()
    && !hasActions && !hasControl && !nudged,
  );
}

export function needsAskNudge(text: unknown, hasAsk: boolean, nudged: boolean): boolean {
  if (nudged || hasAsk) return false;
  return pendingDecision(text);
}

/** 用户在提问卡里反问（而不是选择）的识别。 */
/** 用户在回答里说「按这个改 / 直接做」这类授权，不算反问。 */
export const AUTHORIZE_RE = /(按这个|按那个|按这种|按那种|照这个|照那个|就按|直接|就这么).{0,10}(改|做|实现|执行|写|加|删|替换|动手)|接着改/;

export function looksLikeQuestion(text: unknown): boolean {
  const t = String(text ?? "").trim();
  if (!t || t === "（未回答）") return false;
  if (/[?？]\s*$/.test(t)) return true;
  return QUESTION_RE.test(t);
}

/** 高置信度意图 + 模型完全没调工具 → 给它一次回到工具轨道的机会。 */
export function needsIntentNudge(
  text: unknown,
  hint: Dict | null | undefined,
  hasTools: boolean,
  nudged: boolean,
): boolean {
  if (!hint || nudged || hasTools) return false;
  const conf = Number(hint["confidence"] ?? 0);
  if (!Number.isFinite(conf) || conf < 0.9) return false;
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (/[?？]|请问|需要你|缺少|无法|不能|没找到|找不到/.test(t)) return false;
  return true;
}

/** 把可见文本末尾的裸 {"calls":[...]} 提升为真正的工具调用（就地改 rr）。 */
export function adoptBareCalls(rr: unknown): boolean {
  if (!isDict(rr) || !rr["visible"]) return false;
  const existing = rr["tool_calls"];
  if (Array.isArray(existing) ? existing.length : Boolean(existing)) return false;
  const [before, bare] = extractBareCalls(rr["visible"]);
  const calls = bare ? parseCalls(bare) : [];
  if (!calls.length) {
    if (before !== rr["visible"]) rr["visible"] = before;
    return false;
  }
  rr["visible"] = before;
  rr["tool_block"] = bare;
  rr["tool_calls"] = calls;
  return true;
}

/** 最终正文里如果还残留裸工具 JSON，就摘掉；返回 [正文, 是否发现]。 */
export function stripFinalBareCalls(text: unknown): [string, boolean] {
  const [before, bare] = extractBareCalls(text ?? "");
  if (!bare) return [before, false];
  return [before.trim(), true];
}

/** 按本轮用户消息 + 意图提示决定挂哪些能力域。 */
export function capDomainsFor(text: unknown, intent?: Dict | null): Set<string> {
  const low = String(text ?? "").toLowerCase();
  const doms = new Set<string>();
  for (const [dom, keys] of Object.entries(CAP_DOMAIN_KEYS)) {
    if (keys.some((k) => low.includes(k))) doms.add(dom);
  }
  for (const [dom, keys] of Object.entries(TOOL_GROUP_KEYS)) {
    if (keys.some((k) => low.includes(k))) doms.add(dom);
  }
  const tool = String(intent?.["tool"] ?? "");
  if (tool.includes(".")) doms.add(tool.split(".", 1)[0]);
  return doms;
}

/** Skill 索引注入时，保证 skill_read 也在本轮 schema 里。 */
export function capDomainsWithSkills(doms: Set<string> | null, hasSkills: boolean): Set<string> | null {
  if (doms !== null && hasSkills) doms.add("skill");
  return doms;
}
