/**
 * 会话自动标题：对齐旧 Python app/api/chat.py 的 _auto_title_session / _auto_title_task。
 *
 * 首轮回复落库后，用轻量模型把这一轮对话概括成一句短标题；
 * 只对仍叫「新对话」且未手动改名 / 未自动命名过的会话生效，成功后推 session_title 事件。
 */
import { loadConfig } from "./config.ts";
import { quickChat } from "./llm/quick.ts";
import * as eventsBus from "./eventsBus.ts";
import { loadSession, mutateSession } from "./sessions.ts";
type Dict = Record<string, unknown>;
export const TITLE_MAX_CHARS = 20;
export const TITLE_PROMPT = "你是会话标题生成器。根据下面这一轮对话，用不超过 16 个汉字概括对话主题。"
  + "只输出标题本身：不要引号、不要「标题：」前缀、不要句号，不要照抄用户原句。";
/** 给标题模型看的对话片段：去掉代码块与多余空白，避免把整段代码塞进去。 */
export function titleExcerpt(text: unknown, limit: number): string {
  let t = String(text ?? "");
  t = t.replace(/```[\s\S]*?```/g, " ").replace(/```[\s\S]*$/g, " ");
  t = t.replace(/\s+/g, " ").trim();
  const n = Math.max(0, Math.trunc(limit));
  return Array.from(t).slice(0, n).join("");
}
/** 清洗模型输出：去引号 / 「标题：」前缀 / 结尾标点，并限制长度。 */
export function cleanSessionTitle(raw: unknown): string {
  let t = String(raw ?? "").trim();
  if (!t) return "";
  t = t.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  t = t.replace(/^(会话)?标题\s*[:：]\s*/, "");
  t = (t.split(/\r?\n/)[0] ?? "").trim();
  const strip = " \t\"'“”「」『』《》<>";
  // 引号可能包着句末标点（「标题：「xxx」。」）：引号与标点交替剥两轮
  for (let i = 0; i < 2; i += 1) {
    while (t && strip.includes(t[0])) t = t.slice(1);
    while (t && strip.includes(t[t.length - 1])) t = t.slice(0, -1);
    t = t.replace(/[\s。．.!！?？;；,，、]+$/g, "").trim();
  }
  t = t.replace(/\s+/g, " ");
  const chars = Array.from(t);
  if (chars.length > TITLE_MAX_CHARS) {
    t = chars.slice(0, TITLE_MAX_CHARS).join("").replace(/[ ，。,.、；;：:]+$/g, "");
  }
  return t;
}
/** 可取标题的来源：会话仍叫「新对话」且非手动 / 自动命名，且有首条用户与助手正文。 */
export function titleSourceOf(s: Dict | null | undefined): { user: string; assistant: string } | null {
  if (!s || typeof s !== "object") return null;
  const src = String(s["title_source"] ?? "");
  if (src === "auto" || src === "manual") return null;
  const title = String(s["title"] ?? "");
  if (title && title !== "新对话") return null;
  const msgs = Array.isArray(s["messages"]) ? (s["messages"] as Dict[]) : [];
  const u = msgs.find((m) => m && m["role"] === "user" && String(m["content"] ?? "").trim());
  const a = msgs.find((m) => m && m["role"] === "assistant" && String(m["content"] ?? "").trim());
  if (!u || !a) return null;
  return { user: String(u["content"] ?? ""), assistant: String(a["content"] ?? "") };
}
/**
 * 后台生成会话标题；成功落库并推 session_title，失败 / 跳过返回空串。
 * 调用方不要 await 它阻塞回复：`void autoTitleAfterTurn(...)`。
 */
export async function autoTitleAfterTurn(sid: string, apiKey: string, apiUrl: string, apiModel: string,
  cfg: Dict = loadConfig(),): Promise<string> {
  try {
    const session = loadSession(sid, false) as Dict | null;
    const pick = titleSourceOf(session);
    if (!pick) return "";
    const raw = await quickChat({
      apiKey, apiUrl, apiModel, cfg, messages: [{ role: "system", content: TITLE_PROMPT }, {
          role: "user", content: "用户：" + titleExcerpt(pick.user, 500)
            + "\n\n助手：" + titleExcerpt(pick.assistant, 800),
        }, ], maxTokens: 40, source: "session_title", timeoutSec: 6, tries: 1,
    });
    const title = cleanSessionTitle(raw);
    if (!title) return "";
    // 生成期间用户可能已经手动改名：写入前重新读一次，标题变了就放弃。
    let applied = false;
    mutateSession(sid, (sess) => {
      const row = sess as Dict;
      if (!titleSourceOf(row)) return "skip";
      row["title"] = title;
      row["title_source"] = "auto";
      applied = true;
      return "";
    });
    if (!applied) return "";
    try {
      eventsBus.publish({ type: "session_title", sid, title });
    } catch {
      /* 推送失败不影响已落库标题 */
    }
    return title;
  } catch (e) {
    console.log(`[标题] 摘要生成失败：${(e as Error).message ?? String(e)}`);
    return "";
  }
}
