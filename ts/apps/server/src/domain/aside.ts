/**
 * Solo 旁注提问：就一段选中文本临时问答（对齐 app/aside.py 的拼消息逻辑）。
 *
 * 旁注只读「选中片段 + 少量上下文」，不写 messages / memory / trajectory，
 * 也不挂任何工具；上下文由前端冻结后传进来。
 */
type Dict = Record<string, unknown>;

export const MAX_SELECTION = 4000;
export const MAX_CONTEXT = 1200;
export const MAX_QUESTION = 2000;
export const MAX_ANSWER = 4000;
export const MAX_HISTORY = 12;
export const MAX_TOTAL = 14000;

export const SYSTEM = [
  "你是「旁注助手」，只解释用户在对话或编辑器里选中的一小段内容。",
  "规则：",
  "1. 只回答问题，不执行任务、不调用工具、不修改文件、不评价整个项目。",
  "2. 面向中文读者；原文是英文 / 术语 / 代码时，先直译关键句，再解释。",
  "3. 先给结论，再补必要背景；默认控制在 6 行以内，用户要求展开时才写长。",
  "4. 不确定就直说不知道，不要编造；不要复述整段原文。",
  "5. 选中的是代码时：先说清它在做什么、有什么坑；不要整段重写，除非用户明确要求。",
  "6. 需要写数学公式、变量关系或分式时，一律用 LaTeX 定界符：行内 $...$，独立成行用 $$...$$；不要输出 e^{ax}、1/cos x、y=C1y1+C2y2 这类裸文本。",
].join("\n");

export const SYSTEM_NOTES = [
  "你是「笔记助手」，基于给出的笔记标题、上下文和选中片段回答用户的问题。",
  "规则：",
  "1. 只回答与这段笔记相关的问题；信息不足就直说，不要编造。",
  "2. 先给结论，再补必要背景；默认简洁，用户要求展开时才写长。",
  "3. 引用笔记原文时保持原样，不要改写用户笔记。",
  "4. 需要写数学公式、变量关系或分式时，一律用 LaTeX 定界符：行内 $...$，独立成行用 $$...$$；不要输出 e^{ax}、1/cos x、y=C1y1+C2y2 这类裸文本。",
].join("\n");

export const SYSTEM_READER = [
  "你是「论文阅读助手」，基于给出的文档上下文和选中片段回答用户的问题。",
  "规则：",
  "1. 只回答与这段文档相关的问题；信息不足就直说，不要编造。",
  "2. 公式、符号、编号的含义保持原样；术语与文档保持一致。",
  "3. 先给结论，再补必要背景；默认简洁，用户要求展开时才写长。",
  "4. 需要写数学公式、变量关系或分式时，用 LaTeX 定界符输出：行内 $...$，独立成行用 $$...$$；不要用 e^{ax}、1/cos x 这类裸文本。",
].join("\n");

const SOURCE_SYSTEM: Record<string, string> = {
  notes: SYSTEM_NOTES,
  reader: SYSTEM_READER,
};

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function clip(text: unknown, limit: number): string {
  const s = String(text ?? "").trim();
  if (limit && s.length > limit) return s.slice(0, limit) + "\n…（已截断）";
  return s;
}

function chars(messages: Dict[]): number {
  return messages.reduce((sum, m) => sum + String(m["content"] ?? "").length, 0);
}

function assemble(
  ctx: string,
  hist: Dict[],
  question: string,
  system: string,
): Dict[] {
  const firstQ = hist.length
    ? clip(hist[0]["q"], MAX_QUESTION)
    : question;
  const msgs: Dict[] = [
    { role: "system", content: system },
    { role: "user", content: ctx + "\n\n【问题】\n" + (firstQ || question) },
  ];
  hist.forEach((item, i) => {
    if (i) {
      const hq = clip(item["q"], MAX_QUESTION);
      if (hq) msgs.push({ role: "user", content: hq });
    }
    const ans = clip(item["a"], MAX_ANSWER);
    if (ans) msgs.push({ role: "assistant", content: ans });
  });
  if (hist.length) msgs.push({ role: "user", content: question });
  return msgs;
}

function chatContext(sel: Dict, payload: Dict): string {
  const role = String(sel["role"] ?? "");
  const idx = sel["msg_index"];
  let head = "【旁注上下文】";
  if (role || Number.isInteger(idx)) {
    const who = role === "ai" ? "AI 回复" : role === "user" ? "用户消息" : "对话内容";
    head += `来自${who}${Number.isInteger(idx) ? ` #${String(idx)}` : ""}`;
  }
  const parts = [head];
  const before = clip(sel["before"], MAX_CONTEXT);
  const after = clip(sel["after"], MAX_CONTEXT);
  if (before) parts.push("【前文】\n" + before);
  parts.push("【选中片段】\n" + clip(sel["text"], MAX_SELECTION));
  if (after) parts.push("【后文】\n" + after);
  if (payload["include_message"]) {
    const full = clip(payload["message_text"], MAX_SELECTION * 2);
    if (full) parts.push("【所在消息全文】\n" + full);
  }
  return parts.join("\n\n");
}

function codeContext(sel: Dict): string {
  let where = "【旁注上下文】来自编辑器选区";
  const path = String(sel["path"] ?? "");
  const start = sel["start_line"];
  const end = sel["end_line"];
  if (path) where += " " + path;
  if (Number.isInteger(start) && Number(start) > 0) {
    const endLine = Number.isInteger(end) && Number(end) > 0 ? String(end) : String(start);
    where += ` 第 ${String(start)}-${endLine} 行`;
  }
  const lang = String(sel["language"] ?? "");
  if (lang) where += `（${lang}）`;
  const parts = [where];
  const before = clip(sel["before"], MAX_CONTEXT);
  if (before) parts.push("【选区前的代码】\n" + before);
  parts.push("【选中的代码】\n" + clip(sel["text"], MAX_SELECTION));
  const after = clip(sel["after"], MAX_CONTEXT);
  if (after) parts.push("【选区后的代码】\n" + after);
  return parts.join("\n\n");
}

function noteContext(sel: Dict, payload: Dict): string {
  const title = String(payload["title"] ?? sel["title"] ?? "").trim();
  const parts = ["【笔记上下文】" + (title || "（未命名笔记）")];
  const prefix = clip(sel["prefix"], MAX_CONTEXT);
  if (prefix) parts.push("【前文】\n" + prefix);
  parts.push("【选中片段】\n" + clip(sel["text"], MAX_SELECTION));
  const suffix = clip(sel["suffix"], MAX_CONTEXT);
  if (suffix) parts.push("【后文】\n" + suffix);
  return parts.join("\n\n");
}

function readerContext(sel: Dict, payload: Dict): string {
  const title = String(payload["title"] ?? sel["title"] ?? "").trim();
  const page = sel["page"] || payload["page"];
  let head = "【文档上下文】" + (title || "（未命名文档）");
  if (page) head += ` · 第 ${String(page)} 页`;
  const parts = [head];
  const context = clip(sel["context"] || payload["context"], MAX_CONTEXT);
  if (context) parts.push("【段落原文】\n" + context);
  parts.push("【选中片段】\n" + clip(sel["text"], MAX_SELECTION));
  return parts.join("\n\n");
}

/** 前端 payload → 模型 messages；内容不足时返回空数组（调用方回 400）。 */
export function buildMessages(payloadIn: unknown): Dict[] {
  const payload = isDict(payloadIn) ? payloadIn : {};
  const sel = isDict(payload["selection"]) ? (payload["selection"] as Dict) : {};
  const text = clip(sel["text"], MAX_SELECTION);
  const question = clip(payload["question"], MAX_QUESTION);
  if (!text || !question) return [];

  const source = String(payload["source"] || "chat");
  let ctx: string;
  if (source === "notes") ctx = noteContext(sel, payload);
  else if (source === "reader") ctx = readerContext(sel, payload);
  else if (String(sel["kind"] ?? "") === "code") ctx = codeContext(sel);
  else ctx = chatContext(sel, payload);

  let hist = (Array.isArray(payload["history"]) ? (payload["history"] as unknown[]) : [])
    .filter(isDict)
    .slice(-MAX_HISTORY);
  const system = SOURCE_SYSTEM[source] ?? SYSTEM;
  let msgs = assemble(ctx, hist, question, system);
  // 超预算时从最老的追问开始丢，保留上下文 + 当前问题
  while (chars(msgs) > MAX_TOTAL && hist.length) {
    hist = hist.slice(1);
    msgs = assemble(ctx, hist, question, system);
  }
  return msgs;
}
