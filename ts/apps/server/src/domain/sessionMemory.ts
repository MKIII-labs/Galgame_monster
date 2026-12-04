/**
 * 会话工作记忆（L2）：回合结束后用轻量模型把新增对话合并成一份结构化笔记。
 *
 * 对齐 app/session_memory.py：
 * - 双阈值：token 增长达标，且工具调用够多或本轮自然停顿；
 * - 后台执行，不阻塞回复；
 * - 压缩时 sessionMemoryReady 可直接复用这份笔记，省一次摘要调用。
 */
import { getApiConf, hybridOn, isLocalUrl, loadConfig } from "./config.ts";
import { rangeFingerprint } from "./compress.ts";
import { estimateMessagesTokens, msgText } from "./context.ts";
import { quickChat } from "./llm/quick.ts";
import { loadSession, mutateSession } from "./sessions.ts";
import { asFacts, diffFacts, extractFacts } from "./sessionFacts.ts";

type Dict = Record<string, unknown>;

const MIN_TOKENS = 6000;
const INITIAL_TOKENS = 8000;
const MIN_TOOL_CALLS = 3;
const MAX_INPUT_CHARS = 24000;
const MAX_MEMORY_CHARS = 12000;
const MIN_OUTPUT_CHARS = 60;

const PROMPT_HEAD = "你是会话工作记忆维护器。把「现有工作记忆」和「新增对话」合并成一份"
  + "供另一个模型无损接续的 Markdown 笔记。\n"
  + "要求：\n"
  + "- 只保留仍然有效的事实；旧结论被推翻就改写，不要留下矛盾的两份说法；\n"
  + "- 不要编造原文没有的信息，不要大段复述对话；\n"
  + "- 保留精确的文件路径、命令、错误串、数值、函数名；\n"
  + "- 结构固定（每节都要有，空的写「(none)」）：\n"
  + "## 目标\n## 已完成\n## 关键决定与理由\n## 文件与命令\n"
  + "## 错误与修复\n## 未完成与下一步\n## 用户偏好与纠正\n"
  + "- 总长不超过 6000 字。\n\n";

const PROMPT_PATCH = "你是会话工作记忆维护器。现有工作记忆已经存在，不要重写整篇。\n"
  + "只输出本次需要修改或新增的章节：\n"
  + "- 每节以 `## 章节名` 开头，章节名沿用现有笔记；\n"
  + "- 没改动的章节不要输出；旧结论被推翻时改写对应章节；\n"
  + "- 确实需要新章节时直接新增；\n"
  + "- 不要解释、不要代码块、不要输出整篇笔记。\n\n";

export interface MemorySection {
  title: string;
  body: string;
}

/** 按 `## 标题` 切分会话笔记；标题前的正文归到 title="" 的段落。 */
export function splitMemorySections(text: unknown): MemorySection[] {
  const out: MemorySection[] = [];
  let title = "";
  let buf: string[] = [];
  const push = (): void => {
    const body = buf.join("\n").trim();
    if (title || body) out.push({ title, body });
  };
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      push();
      title = m[1];
      buf = [];
    } else {
      buf.push(line);
    }
  }
  push();
  return out;
}

/** 把「只含变化章节」的补丁合并回旧笔记；补丁没有有效章节时返回空串。 */
export function mergeMemoryPatch(oldText: unknown, patchText: unknown): string {
  const oldSections = splitMemorySections(oldText);
  const patches = splitMemorySections(patchText).filter((s) => s.title);
  if (!patches.length) return "";
  const merged = oldSections.map((s) => ({ ...s }));
  const index = new Map(merged.map((s, i) => [s.title, i]));
  for (const p of patches) {
    const i = index.get(p.title);
    if (i === undefined) {
      index.set(p.title, merged.length);
      merged.push({ ...p });
    } else {
      merged[i] = { title: p.title, body: p.body };
    }
  }
  return merged
    .filter((s) => s.title || s.body)
    .map((s) => (s.title ? `## ${s.title}\n${s.body || "(none)"}` : s.body))
    .join("\n\n")
    .trim();
}

function enabled(cfg: Dict): boolean {
  return cfg["session_memory_enabled"] !== false;
}

function countToolCalls(msgs: unknown[]): number {
  let n = 0;
  for (const m of msgs) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const row = m as Dict;
    if (row["role"] === "assistant" && Array.isArray(row["tools"])) {
      n += (row["tools"] as unknown[]).length;
    }
  }
  return n;
}

function lastHadTools(msgs: unknown[]): boolean {
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const row = m as Dict;
    if (row["role"] === "assistant") return Array.isArray(row["tools"]) && row["tools"].length > 0;
  }
  return false;
}

function shouldUpdate(s: Dict, hadTools: boolean): boolean {
  const msgs = Array.isArray(s["messages"]) ? s["messages"] as unknown[] : [];
  if (!msgs.length) return false;
  const total = estimateMessagesTokens(msgs as Dict[]);
  if (!String(s["session_memory"] ?? "").trim()) return total >= INITIAL_TOKENS;
  const prev = Number.parseInt(String(s["session_memory_tokens"] ?? 0), 10);
  const upto = Number.parseInt(String(s["session_memory_upto"] ?? 0), 10);
  if (!Number.isFinite(prev) || !Number.isFinite(upto)) return false;
  if (upto > msgs.length || total - prev < MIN_TOKENS) return false;
  const toolsSince = countToolCalls(msgs.slice(upto));
  return toolsSince >= MIN_TOOL_CALLS || !hadTools;
}

function excerpt(m: Dict): string {
  let text = msgText(m).trim();
  const tools = Array.isArray(m["tools"]) ? m["tools"] as unknown[] : [];
  if (tools.length) {
    const rows: string[] = [];
    for (const raw of tools.slice(-20)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const t = raw as Dict;
      const name = String(t["tool"] ?? "");
      let args = String(t["args"] ?? "");
      if (t["args"] && typeof t["args"] === "object" && !Array.isArray(t["args"])) {
        args = Object.entries(t["args"] as Dict).slice(0, 4)
          .map(([k, v]) => `${k}=${String(v)}`).join(" ");
      }
      const res = String(t["result"] ?? "").replace(/\n/g, " ").slice(0, 180);
      rows.push(`- ${name} ${args.slice(0, 120)} → ${res}`);
    }
    if (rows.length) text = (text + "\n【本轮工具】\n" + rows.join("\n")).trim();
  }
  return text;
}

function newDialogText(s: Dict): string {
  const msgs = Array.isArray(s["messages"]) ? s["messages"] as unknown[] : [];
  const upto = Number.parseInt(String(s["session_memory_upto"] ?? 0), 10) || 0;
  const out: string[] = [];
  let used = 0;
  for (const raw of msgs.slice(Math.max(0, upto))) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const m = raw as Dict;
    const role = m["role"] === "user" ? "用户" : "助手";
    const piece = `${role}：${excerpt(m).slice(0, 3000)}`;
    if (used + piece.length > MAX_INPUT_CHARS) {
      out.push(`…（后面还有 ${Math.max(0, msgs.length - upto - out.length)} 条，已省略）`);
      break;
    }
    out.push(piece);
    used += piece.length;
  }
  return out.join("\n\n");
}

function cleanOutput(text: unknown): string {
  let t = String(text ?? "").trim();
  if (t.startsWith("```")) {
    t = t.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  }
  if (t.length < MIN_OUTPUT_CHARS) return "";
  if (t.length > MAX_MEMORY_CHARS) t = t.slice(0, MAX_MEMORY_CHARS) + "\n…（已截断）";
  return t;
}

function wouldUseLight(cfg: Dict): boolean {
  const lm = String(cfg["light_model"] ?? "").trim();
  if (!lm) return false;
  if (isLocalUrl(cfg["light_url"]) && !hybridOn(cfg)) return false;
  return true;
}

async function callModel(cfg: Dict, messages: Dict[]): Promise<string> {
  const [apiKey, apiUrl, apiModel] = getApiConf("chat", cfg);
  if (!apiKey) return "";
  const opts = {
    apiKey, apiUrl, apiModel, messages,
    maxTokens: 1400, source: "session-memory", timeoutSec: 120, tries: 2,
    useCache: false, cfg,
  };
  try {
    const txt = await quickChat({ ...opts, useLight: true });
    if (String(txt).trim()) return txt;
    throw new Error("轻量模型返回空");
  } catch (e) {
    if (!wouldUseLight(cfg)) {
      console.log(`[会话记忆] 调用失败：${(e as Error).message}`);
      return "";
    }
    console.log(`[会话记忆] 轻量模型失败，回退主模型：${(e as Error).message}`);
  }
  try {
    return await quickChat({ ...opts, useLight: false });
  } catch (e) {
    console.log(`[会话记忆] 主模型兜底也失败：${(e as Error).message}`);
    return "";
  }
}

/** 跑一次轻量模型，返回要写回会话的字段；失败返回 null。 */
export async function buildSessionMemoryUpdate(
  s: Dict, cfg: Dict,
): Promise<Dict | null> {
  const dialog = newDialogText(s);
  if (!dialog.trim()) return null;
  const old = String(s["session_memory"] ?? "").trim();
  const msgs = Array.isArray(s["messages"]) ? s["messages"] as Dict[] : [];
  let text = "";
  // 已有笔记时先要「变化章节」，输出量小、也不容易把旧事实整篇写丢；
  // 补丁无效 / 模型不按格式输出时再退回整篇重写。
  if (old) {
    const patchUser = PROMPT_PATCH + "现有工作记忆：\n" + old
      + "\n\n新增对话：\n" + dialog + "\n\n请输出需要修改或新增的章节。";
    const patch = await callModel(cfg, [
      { role: "system", content: "你是会话工作记忆维护器，只输出变化章节的 Markdown。" },
      { role: "user", content: patchUser },
    ]);
    text = cleanOutput(mergeMemoryPatch(old, patch));
  }
  if (!text) {
    const user = PROMPT_HEAD + "现有工作记忆：\n" + (old || "（暂无）")
      + "\n\n新增对话：\n" + dialog + "\n\n请输出合并后的完整笔记。";
    const txt = await callModel(cfg, [
      { role: "system", content: "你是会话工作记忆维护器，只输出 Markdown 笔记。" },
      { role: "user", content: user },
    ]);
    text = cleanOutput(txt);
  }
  if (!text) return null;
  const facts = extractFacts(text);
  let oldFacts = asFacts(s["session_memory_facts"]);
  if (!oldFacts.length && old) oldFacts = extractFacts(old);
  return {
    session_memory: text,
    session_memory_upto: msgs.length,
    session_memory_at: Date.now() / 1000,
    session_memory_tokens: estimateMessagesTokens(msgs),
    session_memory_tool_calls: countToolCalls(msgs),
    session_memory_fp: rangeFingerprint(msgs, msgs.length),
    session_memory_facts: facts,
    session_memory_conflicts: diffFacts(oldFacts, facts),
  };
}

/** 回合结束后在后台尝试更新一次；不阻塞、失败不影响回复。 */
export async function maybeUpdateSessionMemory(sid: string, cfg?: Dict): Promise<void> {
  const conf = cfg ?? loadConfig();
  if (!enabled(conf)) return;
  try {
    const s = loadSession(sid, false) as Dict | null;
    const msgs = s && Array.isArray(s["messages"]) ? s["messages"] as unknown[] : [];
    if (!s || !shouldUpdate(s, lastHadTools(msgs))) return;
    const fields = await buildSessionMemoryUpdate(s, conf);
    if (!fields) return;
    mutateSession(sid, (sess) => {
      const row = sess as Dict;
      const cur = Number.parseInt(String(row["session_memory_upto"] ?? 0), 10) || 0;
      if (Number(fields["session_memory_upto"] ?? 0) < cur) return "";
      Object.assign(row, fields);
      // 版本号在提交时递增：并发更新只反映真正落库的先后顺序
      const ver = Number.parseInt(String(row["session_memory_ver"] ?? 0), 10) || 0;
      row["session_memory_ver"] = ver + 1;
      return "";
    });
  } catch (e) {
    console.log(`[会话记忆] 更新失败：${(e as Error).message}`);
  }
}
