/**
 * 对话后处理：伪工具调用清理、裸调用提升、提问卡反问识别、能力域判定。
 * 只做纯函数，不碰请求状态、不写会话。
 *
 * 完成声明核对 / 记忆核对已由 finish + qualityGate 承担，这里不再保留旧版平行实现。
 */
import legacyJson from "../../../../../packages/shared/src/generated/legacy-static.json";
import { extractBareCalls, stripUnknownTags } from "../llm/text.ts";
import { parseCalls } from "../agent/calls.ts";

type Dict = Record<string, unknown>;

const TOOL_GROUP_KEYS = (legacyJson as unknown as {
  agent: { tool_group_keys: Record<string, string[]> };
}).agent.tool_group_keys;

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

/** 用户在回答里说「按这个改 / 直接做」这类授权，不算反问。 */
export const AUTHORIZE_RE = /(按这个|按那个|按这种|按那种|照这个|照那个|就按|直接|就这么).{0,10}(改|做|实现|执行|写|加|删|替换|动手)|接着改/;

export function looksLikeQuestion(text: unknown): boolean {
  const t = String(text ?? "").trim();
  if (!t || t === "（未回答）") return false;
  if (/[?？]\s*$/.test(t)) return true;
  return QUESTION_RE.test(t);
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
