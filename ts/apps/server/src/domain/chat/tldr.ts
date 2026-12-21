/**
 * 后台 AI TL;DR 摘要生成（方案 1）。
 *
 * 主对话结束后，用 quickChat 发起一次独立的轻量摘要请求：
 * - 请求只带固定的 system 提示 + 用户问题 + 最终回答，不改主对话 prompt/tools/历史前缀，避免影响主对话缓存命中；
 * - 只在没有显式 finish.summary、回答足够长且正常完成时触发；
 * - 生成成功后写入该条 assistant.run_meta.tldr，并通过 eventsBus 推送 tldr 事件刷新前端；
 * - 失败 / 超时 / 公式未闭合时静默放弃，不回退为正文截取。
 */
import { loadConfig } from "../config.ts";
import { quickChat } from "../llm/quick.ts";
import * as eventsBus from "../eventsBus.ts";
import { loadSession, mutateSession } from "../sessions.ts";
type Dict = Record<string, unknown>;

export const TLDR_MIN_CHARS = 160;
const TLDR_USER_MAX_CHARS = 600;
const TLDR_ANSWER_MAX_CHARS = 6000;

export const TLDR_PROMPT = [
  "你是对话摘要生成器。根据用户问题和助手回答，提炼 1–3 条真正简短的结论要点（TL;DR）。",
  "要求：",
  "- 只输出摘要本身，不要“摘要：”或“TL;DR：”前缀，不要用代码围栏包裹整个摘要，不要解释。",
  "- 使用 Markdown 行内格式（短段落或 `- ` 列表）；保留必要公式的 LaTeX 语法（$...$/$$...$$），不要改写公式。",
  "- 只概括核心结论、结果与关键步骤，不要复述整段回答，不要编造，不要客套话。",
  "- 最多 3 条，整体尽量简洁（普通文字控制在 120 字以内，公式不计入）。",
].join("\n");

/** 截取给摘要模型的文本：超长时保留开头 + 结尾，避免只看开头漏掉结论。 */
export function clipPromptText(raw: unknown, limit: number): string {
  const text = String(raw ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  const chars = Array.from(text);
  const max = Math.max(0, Math.trunc(limit));
  if (chars.length <= max) return text;
  const head = Math.max(0, Math.floor(max * 0.75));
  const tail = Math.max(0, max - head);
  if (!tail) return chars.slice(0, head).join("");
  return chars.slice(0, head).join("") + "\n…\n" + chars.slice(-tail).join("");
}

/** 公式定界符必须成对：避免模型输出被截断的 `$...` 导致前端露出源码。 */
export function hasBalancedMathDelimiters(text: string): boolean {
  const s = String(text ?? "");
  let dollars = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== "$") continue;
    if (i > 0 && s[i - 1] === "\\") continue;
    dollars += 1;
  }
  if (dollars % 2 !== 0) return false;
  const count = (re: RegExp): number => (s.match(re) ?? []).length;
  return count(/\\\(/g) === count(/\\\)/g) && count(/\\\[/g) === count(/\\\]/g);
}

/** 清理摘要模型输出：只去掉整段代码围栏与固定前缀，保留 Markdown / LaTeX。 */
export function cleanTldrOutput(raw: unknown): string {
  let t = String(raw ?? "").trim();
  if (!t) return "";
  t = t.replace(/^```(?:markdown|md|text)?\s*\n?([\s\S]*?)\n?```\s*$/i, "$1").trim();
  t = t.replace(/^(?:摘要|TL;DR|总结)\s*[:：]\s*/i, "").trim();
  if (!t || !hasBalancedMathDelimiters(t)) return "";
  return t;
}

/** 判断一条 assistant 消息是否值得后台生成 TL;DR。 */
export function shouldSummarizeMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;
  const m = msg as Dict;
  if (String(m["role"] ?? "") !== "assistant") return false;
  if (m["interrupted"]) return false;
  const content = String(m["content"] ?? "").trim();
  if (content.length < TLDR_MIN_CHARS) return false;
  const er = m["end_reason"];
  if (er && typeof er === "object" && !Array.isArray(er)) {
    const kind = String((er as Dict)["kind"] ?? "");
    if (kind && kind !== "done") return false;
    if (String((er as Dict)["summary"] ?? "").trim()) return false;
  }
  const rm = m["run_meta"];
  if (rm && typeof rm === "object" && !Array.isArray(rm)) {
    const r = rm as Dict;
    if (Array.isArray(r["tldr"]) && r["tldr"].length && String(r["tldr_source"] ?? "") === "summary") return false;
  }
  return true;
}

function findUserPrompt(msgs: Dict[], index: number): string {
  for (let i = index - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m && m["role"] === "user" && String(m["content"] ?? "").trim()) return String(m["content"]);
  }
  return "";
}
function hasExplicitSummary(msg: Dict): boolean {
  const er = msg["end_reason"];
  if (er && typeof er === "object" && !Array.isArray(er) && String((er as Dict)["summary"] ?? "").trim()) return true;
  const rm = msg["run_meta"];
  return Boolean(
    rm && typeof rm === "object" && !Array.isArray(rm)
    && String((rm as Dict)["tldr_source"] ?? "") === "summary"
    && Array.isArray((rm as Dict)["tldr"]) && ((rm as Dict)["tldr"] as unknown[]).length,
  );
}

export interface TldrTaskInput {
  sid: string;
  index: number;
  apiKey: string;
  apiUrl: string;
  apiModel: string;
  cfg?: Dict;
}

/**
 * 后台生成 TL;DR；成功落库并推 tldr 事件。
 * 调用方不要 await 它阻塞回答：`void autoTldrAfterTurn(...)`。
 */
export async function autoTldrAfterTurn(opts: TldrTaskInput): Promise<string[]> {
  try {
    const session = loadSession(opts.sid, false) as Dict | null;
    if (!session) return [];
    const msgs = Array.isArray(session["messages"]) ? session["messages"] as Dict[] : [];
    const msg = msgs[opts.index];
    if (!msg || !shouldSummarizeMessage(msg)) return [];
    const content = String(msg["content"] ?? "").trim();
    const doneAt = Number(msg["done_at"] ?? 0);
    const userText = findUserPrompt(msgs, opts.index);
    const raw = await quickChat({
      apiKey: opts.apiKey,
      apiUrl: opts.apiUrl,
      apiModel: opts.apiModel,
      cfg: opts.cfg ?? loadConfig(),
      messages: [
        { role: "system", content: TLDR_PROMPT },
        {
          role: "user", content: "用户问题：\n" + clipPromptText(userText, TLDR_USER_MAX_CHARS)
            + "\n\n助手回答：\n" + clipPromptText(content, TLDR_ANSWER_MAX_CHARS),
        },
      ],
      maxTokens: 600,
      source: "chat_tldr",
      timeoutSec: 15,
      tries: 1,
      temperature: 0.2,
    });
    const tldr = cleanTldrOutput(raw);
    if (!tldr) return [];
    let applied = false;
    mutateSession(opts.sid, (sess) => {
      const row = sess as Dict;
      const list = Array.isArray(row["messages"]) ? row["messages"] as Dict[] : [];
      const cur = list[opts.index];
      if (!cur || cur["role"] !== "assistant") return "skip";
      if (Number(cur["done_at"] ?? 0) !== doneAt) return "skip";
      if (String(cur["content"] ?? "").trim() !== content) return "skip";
      if (hasExplicitSummary(cur)) return "skip";
      const rm = cur["run_meta"] && typeof cur["run_meta"] === "object" && !Array.isArray(cur["run_meta"])
        ? cur["run_meta"] as Dict : {};
      cur["run_meta"] = { ...rm, tldr: [tldr], tldr_source: "ai" };
      applied = true;
      return "";
    });
    if (!applied) return [];
    try {
      eventsBus.publish({ type: "tldr", sid: opts.sid, index: opts.index, tldr: [tldr] });
    } catch {
      /* 推送失败不影响已落库摘要 */
    }
    return [tldr];
  } catch (e) {
    console.log(`[摘要] TL;DR 生成失败：${(e as Error)?.message ?? String(e)}`);
    return [];
  }
}
