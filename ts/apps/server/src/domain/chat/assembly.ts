/**
 * 聊天提示装配：对齐 app/prompt_assembly.py 与 app/context.py 的相关纯函数。
 *
 * 本文件只放可复用的装配纯函数：全局规则 / 场景模板 / 系统时间 / 当前界面 /
 * 历史消息拼接 / 历史过程压缩 / 引用规整。记忆工具说明、检索注入与 Agent 工具
 * 提示由 api/chat.ts 按本轮能力组装。
 */
import type { Session } from "@gm/shared";
import { loadConfig } from "../config.ts";
import { historyImageMsgs, msgText, summaryBlock } from "../context.ts";
import { manualBlock, loadProfile } from "../profile.ts";
import { memoryIndexBlock, retrieveMemory } from "../knowledge.ts";
import { contextBlock as memoryContextBlock } from "../memory.ts";
import * as taskState from "../taskState.ts";
import * as searchLedger from "../agent/searchLedger.ts";

type Dict = Record<string, unknown>;

export const GLOBAL_RULES_HEAD = "【全局规则（必须遵守；与本轮用户消息冲突时以本轮为准）】";
export const SCENE_HEAD = "【场景模板（系统默认补充；被全局规则覆盖）】";
export const EXECUTION_RULES =
  "\n\n【执行纪律（每轮适用）】\n"
  + "1. 回答前先判断：本轮是否推进了全局规则里的目标？偏离就先纠正。\n"
  + "2. 规则要求证据时，只使用对话、记忆、工具结果里的事实；没有就说「证据不足」。\n"
  + "3. 规则冲突时按 本轮用户消息 > 全局规则 > 场景模板 取舍，并说明选了哪条。";

const HISTORY_PROCESS_KEEP_TURNS = 2;
const HISTORY_PROCESS_DIGEST = 240;
const HISTORY_REBUILD_STEP = 4;
const QUOTE_MAX_ONE = 4000;
const QUOTE_MAX_TOTAL = 12000;
const QUOTE_MAX_COUNT = 8;

const SCENE_PROMPTS: Record<string, string> = {
  general: "",
  office: "【场景：办公】\n"
    + "- 先给结论，再给依据；能用清单/表格就不要写长段散文。\n"
    + "- 涉及时间安排时，主动用 calendar_create 建日程；涉及多步执行时，用 task_create 拆解。\n"
    + "- 产出尽量落成可交付物（文件、清单、邮件草稿），而不是只给建议。",
  study: "【场景：学习】\n"
    + "- 先讲原理与直觉，再给例子；复杂概念拆成 2–4 步。\n"
    + "- 不要直接代写作业或给出完整答案；先给思路，必要时再展开。\n"
    + "- 适当用一个小问题确认用户是否理解；涉及复习计划时用 task_create 拆成每日步骤。",
  life: "【场景：生活】\n"
    + "- 语气轻松、简短，不要写成工作汇报。\n"
    + "- 涉及约会/出行/缴费等时间点时，主动确认并用 calendar_create 记下来。\n"
    + "- 不主动给医疗、法律、投资等高风险建议；必要时提醒用户咨询专业人士。",
};

export function scenePrompt(scene: unknown): string {
  const key = String(scene ?? "").trim().toLowerCase();
  return SCENE_PROMPTS[key] ?? "";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 本机系统时间（每轮现算）：对齐 prompt_assembly.system_clock_text。 */
export function systemClockText(now: Date = new Date()): string {
  const offsetMin = -now.getTimezoneOffset(); // 东八区 = 480
  const sign = offsetMin >= 0 ? "+" : "-";
  const total = Math.abs(offsetMin);
  const weekday = "日一二三四五六"[now.getDay()];
  const date = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const hhmm = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  return "【当前时间】" + `${date} 星期${weekday} ${hhmm}（UTC${sign}${pad2(Math.trunc(total / 60))}:${pad2(total % 60)}）\n`
    + "（这是本轮请求开始时的本机系统时间，每轮都会重新读取；历史消息、记忆、"
    + "迁移提示词里的日期只是当时记录，不是现在。被问到「今天几号 / 现在几点 / "
    + "今年是哪一年」时，直接以本行为准：不要联网搜索，不要凭训练数据猜，"
    + "也不要说「拿不到实时时钟」。如果本行日期晚于你的训练截止时间，这是正常的，"
    + "仍以本行为准；除非用户要求精确到秒，否则不要反复追问当前时间。）";
}

export { uiContextLine } from "./uiContext.ts";

/** 稳定段系统提示：全局规则 + 场景模板 + 执行纪律（对齐 base_system_parts 的 fixed）。 */
export function baseSystemFixed(s: Session | null): string {
  let manual = "";
  try {
    manual = manualBlock(loadProfile()).trim();
  } catch {
    manual = "";
  }
  let fixed = manual ? GLOBAL_RULES_HEAD + "\n" + manual : "";
  const sceneText = scenePrompt((s as Dict | null)?.["scene"]);
  if (sceneText) {
    const block = SCENE_HEAD + "\n" + sceneText;
    fixed = fixed ? fixed + "\n\n" + block : block;
  }
  if (manual) fixed += EXECUTION_RULES;
  // Skill 索引由 api/chat.ts 注入；只读画像在 3.5.2 也没有调用方，这里不生成。
  return fixed;
}

export interface SystemPartsOptions {
  /** 用户手动规则（profile.manual）；不传则从 profile 读。 */
  profileManual?: string;
  /** 记忆工具静态说明（buildToolPrompt(parts=true)[0]）。 */
  toolText?: string;
  /** Skill 索引（尚未移植，留空）。 */
  skillsText?: string;
  /** 只读画像块（GAL 场景用）。 */
  profileText?: string;
  clock?: string;
  observations?: string;
  skipProfile?: boolean;
  includeKbs?: boolean;
  includeSession?: boolean;
}

/**
 * 系统提示拆成「稳定段 / 易变段」：对齐 prompt_assembly.base_system_parts。
 * 动态段（记忆索引 / 检索记忆 / 任务状态 / 时钟）必须贴到本轮 user 消息末尾，
 * 否则会让 system 之后的历史每轮都 miss 前缀缓存。
 */
export async function baseSystemParts(
  s: Session | Dict | null,
  query: string,
  opts: SystemPartsOptions = {},
): Promise<[string, string, number]> {
  const row = (s ?? {}) as Dict;
  const manual = String(opts.profileManual ?? "").trim()
    || (() => {
      try {
        return manualBlock(loadProfile()).trim();
      } catch {
        return "";
      }
    })();
  let fixed = manual ? GLOBAL_RULES_HEAD + "\n" + manual : "";
  const sceneText = scenePrompt(row["scene"]);
  if (sceneText) {
    const block = SCENE_HEAD + "\n" + sceneText;
    fixed = fixed ? fixed + "\n\n" + block : block;
  }
  if (opts.skillsText) fixed = fixed ? fixed + "\n\n" + opts.skillsText : opts.skillsText;
  if (opts.profileText) fixed = fixed ? fixed + "\n\n" + opts.profileText : opts.profileText;
  if (opts.toolText) fixed = fixed ? fixed + "\n\n" + opts.toolText : opts.toolText;

  const idxText = memoryIndexBlock(row, {
    includeProfile: false,
    includeKbs: opts.includeKbs !== false,
    includeSession: opts.includeSession !== false,
  });

  if (manual) fixed += EXECUTION_RULES;

  let dyn = idxText;
  let memCount = 0;
  try {
    const [memBlock, count] = await retrieveMemory(row, query, {
      excludePinned: false,
      skipProfile: Boolean(opts.toolText) || Boolean(opts.skipProfile),
      includeKbs: opts.includeKbs !== false,
      includeSession: opts.includeSession !== false,
    });
    if (memBlock) {
      dyn = dyn ? dyn + "\n\n" + memBlock : memBlock;
      memCount = count;
    }
  } catch (e) {
    console.log(`[记忆检索] 失败：${(e as Error).message}`);
  }

  if (opts.observations) {
    dyn = dyn ? dyn + "\n\n" + opts.observations : opts.observations;
  }
  // 统一记忆：只取手动记录与任务结果（知识库检索已在上面完成，避免重复）
  if (opts.includeSession !== false) {
    try {
      const memLong = memoryContextBlock(row, query);
      if (memLong) dyn = dyn ? dyn + "\n\n" + memLong : memLong;
    } catch (e) {
      console.log(`[长期记忆] 注入失败：${(e as Error).message}`);
    }
  }
  const ledText = taskState.text(row);
  if (ledText) dyn = dyn ? dyn + "\n\n" + ledText : ledText;
  const searchText = searchLedger.text(row);
  if (searchText) dyn = dyn ? dyn + "\n\n" + searchText : searchText;
  if (opts.clock) dyn = dyn ? dyn + "\n\n" + opts.clock : opts.clock;
  return [fixed, dedupeBlockLines(dyn), memCount];
}

/** 去掉完全重复的行：同一段记忆可能同时从索引 / 检索 / 台账拼进来。 */
function dedupeBlockLines(text: string): string {
  if (!text) return text;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const key = line.trim();
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(line);
  }
  return out.join("\n");
}

/** 把动态上下文（检索记忆 / 时钟）贴到本轮最后一条 user 消息末尾。 */
export function attachDynTail(messages: Dict[], dyn: string, clock: string): string {
  const tail = [dyn, clock].filter(Boolean).join("\n\n");
  if (!tail) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m["role"] !== "user") continue;
    const content = m["content"];
    if (typeof content === "string") {
      m["content"] = (content || "") + "\n\n" + tail;
      return tail;
    }
    if (Array.isArray(content)) {
      (content as unknown[]).push({ type: "text", text: tail });
      return tail;
    }
  }
  return "";
}

function historyCompactCfg(): [number, number] {
  const cfg = loadConfig();
  const keepRaw = Number.parseInt(String(cfg["history_process_keep_turns"] ?? HISTORY_PROCESS_KEEP_TURNS), 10);
  const digestRaw = Number.parseInt(String(cfg["history_process_digest"] ?? HISTORY_PROCESS_DIGEST), 10);
  const keep = Number.isFinite(keepRaw) ? keepRaw : HISTORY_PROCESS_KEEP_TURNS;
  const digest = Number.isFinite(digestRaw) ? digestRaw : HISTORY_PROCESS_DIGEST;
  return [Math.max(0, keep), Math.max(0, digest)];
}

function historyRebuildStep(): number {
  const n = Number.parseInt(String(loadConfig()["history_rebuild_step"] ?? HISTORY_REBUILD_STEP), 10);
  return Math.max(1, Number.isFinite(n) ? n : HISTORY_REBUILD_STEP);
}

function assistantKeepSet(msgs: Dict[], keepTurns: number, step: number): Set<number> {
  const asst: number[] = [];
  msgs.forEach((m, i) => {
    if (m && typeof m === "object" && !Array.isArray(m) && m["role"] === "assistant") asst.push(i);
  });
  if (!asst.length) return new Set();
  const keep = Math.max(1, Math.trunc(keepTurns));
  const st = Math.max(1, Math.trunc(step));
  if (st === 1) return new Set(asst.slice(-keep));
  const boundary = Math.trunc(asst.length / st) * st;
  return new Set(asst.slice(Math.max(0, boundary - keep)));
}

/** 旧回合「过程旁白」压成摘要，只保留最后一段（真正答案）。 */
function compactHistoryAssistant(m: Dict, digestChars: number): string | null {
  const blocks = Array.isArray(m["blocks"]) ? (m["blocks"] as unknown[]) : [];
  const texts: string[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object" || Array.isArray(b)) continue;
    if ((b as Dict)["kind"] !== "text") continue;
    const t = String((b as Dict)["text"] ?? "").trim();
    if (t) texts.push(t);
  }
  if (texts.length < 2) return null;
  const content = String(m["content"] ?? "");
  const total = texts.reduce((n, t) => n + t.length, 0);
  if (content && total < content.length * 0.6) return null;
  let proc = texts.slice(0, -1).join(" ").replace(/\s+/g, " ").trim();
  if (proc.length > digestChars) {
    const half = Math.max(40, Math.trunc(digestChars / 2));
    proc = proc.slice(0, half).replace(/\s+$/, "") + "…" + proc.slice(-half).replace(/^\s+/, "");
  }
  return "【本回合过程摘要】" + proc + "\n\n" + texts[texts.length - 1];
}

export interface BuildContextOptions {
  /**
   * 历史附图：把最近几条带图消息的图片重新作为多模态 content 附上。
   * 返回 content parts；返回 null / 空数组时退回纯文本。
   */
  imageLoader?: (m: Dict, text: string) => Dict[] | null;
  /** 最近几条「带图片的用户消息」重新附图（0 = 关闭） */
  imageKeep?: number;
}

/** 系统提示 + 摘要 + 压缩点之后的原文 → 真正发给模型的消息列表。 */
export function buildContextMessages(
  s: Session,
  systemPrompt: string,
  opts: BuildContextOptions = {},
): Dict[] {
  const row = s as Dict;
  const messages: Dict[] = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  const summary = String(row["summary"] ?? "");
  if (summary) {
    const block = summaryBlock(summary);
    if (messages.length && messages[0]["role"] === "system") {
      messages[0]["content"] = String(messages[0]["content"] ?? "") + "\n\n" + block;
    } else {
      messages.unshift({ role: "system", content: block });
    }
  }
  const cut = Number.parseInt(String(row["summary_upto"] ?? 0), 10) || 0;
  const msgs = ((row["messages"] as unknown[]) ?? []).slice(cut).filter(
    (m): m is Dict => !!m && typeof m === "object" && !Array.isArray(m),
  );
  const [keepTurns, digest] = historyCompactCfg();
  const compactOn = keepTurns > 0 && digest > 0;
  const keep = compactOn ? assistantKeepSet(msgs, keepTurns, historyRebuildStep()) : new Set<number>();
  // 最近几条带图消息：把图片重新附上（当前回合由调用方单独附图）
  const imgSet = new Set<Dict>();
  if (opts.imageLoader && (opts.imageKeep ?? 0) > 0) {
    for (const m of historyImageMsgs(msgs, opts.imageKeep!)) imgSet.add(m);
  }
  msgs.forEach((m, i) => {
    let text = msgText(m);
    if (compactOn && m["role"] === "assistant" && !keep.has(i)) {
      const compact = compactHistoryAssistant(m, digest);
      if (compact) text = compact;
    }
    if (imgSet.has(m)) {
      try {
        const parts = opts.imageLoader!(m, text);
        if (parts && parts.length) {
          messages.push({ role: m["role"], content: parts });
          return;
        }
      } catch {
        /* 附图失败退回纯文本 */
      }
    }
    messages.push({ role: m["role"], content: text });
  });
  return messages;
}

/** 把前端传入的 quotes 规整成可落库的 [{text, label}]。 */
export function normalizeQuotes(quotes: unknown): Array<{ text: string; label: string }> {
  if (!Array.isArray(quotes)) return [];
  const out: Array<{ text: string; label: string }> = [];
  let total = 0;
  for (const q of quotes.slice(0, QUOTE_MAX_COUNT)) {
    let text = String((q && typeof q === "object" && !Array.isArray(q) ? (q as Dict)["text"] : q) ?? "").trim();
    if (!text) continue;
    if (text.length > QUOTE_MAX_ONE) text = text.slice(0, QUOTE_MAX_ONE) + "…（已截断）";
    if (total + text.length > QUOTE_MAX_TOTAL) break;
    total += text.length;
    const label = String(
      (q && typeof q === "object" && !Array.isArray(q) ? (q as Dict)["label"] : "") ?? "",
    ).trim().slice(0, 24);
    out.push({ text, label });
  }
  return out;
}
