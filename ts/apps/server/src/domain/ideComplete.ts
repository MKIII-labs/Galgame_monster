/**
 * IDE 内联补全：对齐 app/ide_complete.py。
 *
 * 上下文裁剪、提示构造、结果清洗与限流；补全只是一段「建议文本」，
 * 永远不写文件，是否接受由用户在编辑器里按 Tab 决定。
 */
import { getApiConf, loadConfig } from "./config.ts";
import { quickChat } from "./llm/quick.ts";

type Dict = Record<string, unknown>;

export const PREFIX_MAX = 6000;
export const SUFFIX_MAX = 2000;
export const MAX_LINES = 8;
export const MAX_CHARS = 600;
export const MAX_CANDIDATES = 2;
/** 模型输出多个候选时的分隔行。 */
export const CANDIDATE_SEP = "---CANDIDATE---";
const CAND_RE = new RegExp("^[ \\t]*---CANDIDATE---[ \\t]*$", "m");
const MIN_INTERVAL = 0.8;
const FAIL_LIMIT = 5;
const COOLDOWN = 60.0;

const LAST = new Map<string, number>();
const FAILS = new Map<string, number>();
const COOLDOWN_UNTIL = new Map<string, number>();

function nowSec(now?: number): number {
  return now === undefined ? Date.now() / 1000 : now;
}

/** 兼容 Python `int(x)`：数字截断、整数字符串、布尔；失败回退。 */
function intOr(v: unknown, fallback: number): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) return Number(v.trim());
  return fallback;
}

function trimPrefix(text: unknown, limit = PREFIX_MAX): string {
  const s = String(text ?? "");
  return limit && s.length > limit ? s.slice(-limit) : s;
}

function trimSuffix(text: unknown, limit = SUFFIX_MAX): string {
  const s = String(text ?? "");
  return limit && s.length > limit ? s.slice(0, limit) : s;
}

/** 构造 FIM 提示：光标前文 + 后文，让模型只补中间那段。 */
export function buildMessages(
  path: unknown,
  language: unknown,
  prefix: unknown,
  suffix: unknown,
  maxLines: unknown = MAX_LINES,
  maxCandidates: unknown = MAX_CANDIDATES,
): Dict[] {
  const pre = trimPrefix(prefix);
  const post = trimSuffix(suffix);
  const lines = intOr(maxLines || MAX_LINES, MAX_LINES);
  let sys = "你是代码补全引擎。只输出「光标处应当插入的文本」，不要解释、不要 Markdown "
    + "代码块、不要重复光标前后已有的内容。补全要短且能直接接在前文之后、"
    + `与后文自然衔接；最多 ${lines} 行。没有把握或不需要补全时输出空字符串。`;
  if (intOr(maxCandidates || 1, 1) > 1) {
    sys += `\n如果同一位置有多个同样合理的补全，用单独一行 ${CANDIDATE_SEP} 分隔，最多 `
      + `${intOr(maxCandidates, 1)} 个，第一个放最推荐的；除补全文本和分隔行外不要输出任何其它内容。`;
  }
  const user = `文件：${String(path ?? "")}（${String(language || "plaintext")}）`
    + `\n\n--- 光标前 ---\n${pre}\n--- 光标后 ---\n${post}`;
  return [
    { role: "system", content: sys },
    { role: "user", content: user },
  ];
}

/** 把模型输出收拾成「能直接插进光标处」的一段文本。 */
export function cleanCompletion(
  text: unknown,
  suffix: unknown = "",
  maxLines: unknown = MAX_LINES,
  maxChars: unknown = MAX_CHARS,
): string {
  let t = String(text ?? "").replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
  if (!t.trim()) return "";
  const head = t.replace(/^\s+/, "");
  if (head.startsWith("```")) {
    const nl = head.indexOf("\n");
    t = nl >= 0 ? head.slice(nl + 1) : "";
  }
  let tail = t.replace(/\s+$/, "");
  if (tail.endsWith("```")) tail = tail.slice(0, -3);
  t = tail.replace(/\s+$/, "");
  if (!t) return "";
  // 与后文开头重叠：取最长公共前缀，超过 8 个字符才裁
  const post = String(suffix ?? "");
  if (post) {
    let k = Math.min(t.length, post.length, 200);
    let hit = 0;
    while (k >= 8) {
      if (t.slice(t.length - k) === post.slice(0, k)) {
        hit = k;
        break;
      }
      k -= 1;
    }
    if (hit) t = t.slice(0, t.length - hit).replace(/\s+$/, "");
  }
  if (!t) return "";
  let lines = t.split("\n");
  const limit = intOr(maxLines || 0, MAX_LINES);
  if (limit > 0 && lines.length > limit) {
    lines = lines.slice(0, limit);
    t = lines.join("\n");
  }
  const cap = intOr(maxChars || 0, MAX_CHARS);
  if (cap > 0 && t.length > cap) {
    const cut = t.slice(0, cap);
    const nl = cut.lastIndexOf("\n");
    t = nl > 0 ? cut.slice(0, nl) : cut;
  }
  return t.replace(/\s+$/, "");
}

/** 该会话现在能不能再发一次补全请求（间隔 + 冷却）。 */
export function allow(sid: unknown, now?: number): boolean {
  const t = nowSec(now);
  const key = String(sid ?? "");
  if ((COOLDOWN_UNTIL.get(key) ?? 0) > t) return false;
  if (t - (LAST.get(key) ?? 0) < MIN_INTERVAL) return false;
  LAST.set(key, t);
  return true;
}

/** 记录结果：连续失败到阈值就冷却一段时间。 */
export function noteResult(sid: unknown, ok: boolean, now?: number): void {
  const t = nowSec(now);
  const key = String(sid ?? "");
  if (ok) {
    FAILS.delete(key);
    return;
  }
  const n = (FAILS.get(key) ?? 0) + 1;
  if (n >= FAIL_LIMIT) {
    COOLDOWN_UNTIL.set(key, t + COOLDOWN);
    FAILS.delete(key);
  } else {
    FAILS.set(key, n);
  }
}

/** 把模型输出拆成候选列表（去空、去重、保持顺序）。 */
export function parseCandidates(
  raw: unknown,
  suffix: unknown = "",
  maxLines: unknown = MAX_LINES,
  maxChars: unknown = MAX_CHARS,
  limit: unknown = MAX_CANDIDATES,
): string[] {
  const parts = String(raw ?? "").split(CAND_RE);
  const out: string[] = [];
  const want = Math.max(1, intOr(limit || 1, 1));
  for (const part of parts) {
    const text = cleanCompletion(part, suffix, maxLines, maxChars);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= want) break;
  }
  return out;
}

/** 清空限流状态（测试用）。 */
export function resetThrottle(): void {
  LAST.clear();
  FAILS.clear();
  COOLDOWN_UNTIL.clear();
}

/** 请求一次补全，返回 [候选文本, 错误说明]。 */
export async function completeCandidates(
  path: unknown,
  language: unknown,
  prefix: unknown,
  suffix: unknown,
  maxLines: unknown = null,
  maxCandidates: unknown = MAX_CANDIDATES,
): Promise<[string[], string]> {
  const cfg = loadConfig() || {};
  if (cfg["ide_ai_complete"] === false) return [[], "已关闭 AI 补全"];
  if (!String(cfg["light_model"] ?? "").trim()) return [[], "未配置轻量模型"];
  let lines = maxLines;
  if (lines === null || lines === undefined) {
    lines = intOr(cfg["ide_ai_complete_max_lines"] || MAX_LINES, MAX_LINES);
  }
  const lineLimit = Math.max(1, Math.min(40, intOr(lines || MAX_LINES, MAX_LINES)));
  let want = intOr(maxCandidates || 1, 1);
  want = Math.max(1, Math.min(MAX_CANDIDATES, want));
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey) return [[], "未配置接口密钥"];
  const msgs = buildMessages(path, language, prefix, suffix, lineLimit, want);
  let tok = 96;
  try {
    tok = Math.max(32, Math.min(512, lineLimit * 24 * want));
  } catch {
    tok = 96;
  }
  let raw = "";
  try {
    raw = await quickChat({
      apiKey, apiUrl, apiModel, messages: msgs,
      maxTokens: tok, source: "ide-complete", timeoutSec: 5,
      tries: 1, useCache: false, temperature: 0,
    });
  } catch (e) {
    return [[], String((e as Error).message).slice(0, 160)];
  }
  return [parseCandidates(raw, suffix, lineLimit, MAX_CHARS, want), ""];
}
