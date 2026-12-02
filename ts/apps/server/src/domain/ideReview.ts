/**
 * AI 改动审阅：对齐 app/ide_review.py。
 *
 * 两类输入：scope=ai 按 undo 快照算 diff；scope=git 用 git.diffText 的文本。
 * 模型要求严格 JSON，但解析要宽松：先剥围栏，再截取第一个 `{` 到最后一个 `}`；
 * 实在解析不了就把原文当摘要。
 */
import { readFileSync } from "node:fs";
import { getApiConf } from "./config.ts";
import { quickChat } from "./llm/quick.ts";
import { build as buildDiff } from "./diffview.ts";
import { resolvePath, SandboxError } from "./agent/sandbox.ts";
import { ensureUndoLoaded, undoOldContent } from "./agent/undoStore.ts";

type Dict = Record<string, unknown>;

export const MAX_DIFF_CHARS = 60000;
export const MAX_FILE_DIFF = 12000;
export const REVIEW_MAX_TOKENS = 1600;
export const MESSAGE_MAX_TOKENS = 240;

function readText(p: string): string {
  try {
    return readFileSync(p).toString("utf8");
  } catch {
    return "";
  }
}

/** 把 hunk 结构转成紧凑的 unified 文本（只保留真正增删的行）。 */
export function hunksText(d: Dict, limit = MAX_FILE_DIFF): string {
  const out: string[] = [];
  for (const h of ((d["hunks"] ?? []) as Dict[])) {
    const old = (h["old"] ?? []) as string[];
    const next = (h["new"] ?? []) as string[];
    const ok = (h["old_kinds"] ?? []) as string[];
    const nk = (h["new_kinds"] ?? []) as string[];
    out.push(`@@ -${Number(h["old_start"] ?? 1) || 1} +${Number(h["new_start"] ?? 1) || 1} @@`);
    for (let i = 0; i < old.length; i += 1) {
      if (i < ok.length && ok[i] === "del") out.push("- " + old[i]);
    }
    for (let i = 0; i < next.length; i += 1) {
      if (i < nk.length && nk[i] === "ins") out.push("+ " + next[i]);
    }
    if (out.join("\n").length > limit) break;
  }
  return out.join("\n").slice(0, limit);
}

/** 按审阅队列收集 AI 改动，返回 {ok,label,text,files,skipped}。 */
export function aiDiff(sandbox: unknown, sid: unknown, itemsIn: unknown): Dict {
  ensureUndoLoaded(String(sid ?? ""));
  const items = Array.isArray(itemsIn) ? (itemsIn as unknown[]) : [];
  const files: Dict[] = [];
  let skipped = 0;
  const seen = new Set<string>();
  for (const itRaw of items) {
    const it: Dict = itRaw && typeof itRaw === "object" && !Array.isArray(itRaw)
      ? (itRaw as Dict) : {};
    const rel = String(it["path"] ?? "").trim().replace(/\\/g, "/");
    const token = String(it["undo"] ?? "").trim();
    if (!rel || !token || seen.has(rel)) continue;
    seen.add(rel);
    let target = "";
    try {
      target = resolvePath(sandbox, rel);
    } catch (e) {
      if (e instanceof SandboxError) {
        skipped += 1;
        continue;
      }
      throw e;
    }
    const old = undoOldContent(token, target);
    if (old === null) {
      skipped += 1;
      continue;
    }
    const next = readText(target);
    const d = buildDiff(old, next, 3);
    if (!d.adds && !d.dels) continue;
    files.push({ path: rel, adds: d.adds, dels: d.dels, text: hunksText(d as unknown as Dict) });
  }
  if (!files.length) {
    return {
      ok: false, error: "没有可审查的改动（快照可能已过期）",
      label: "", text: "", files: [], skipped,
    };
  }
  const label = `AI 改动 · ${files.length} 个文件`;
  const text = files
    .map((f) => `### ${f["path"]} (+${f["adds"]} −${f["dels"]})\n${f["text"]}`)
    .join("\n\n");
  return {
    ok: true, error: "", label, text: text.slice(0, MAX_DIFF_CHARS), files, skipped,
  };
}

/** 去掉整体包裹的 ``` 围栏。 */
export function stripFence(text: unknown): string {
  let t = String(text ?? "").trim();
  if (t.startsWith("```")) {
    const nl = t.indexOf("\n");
    t = nl >= 0 ? t.slice(nl + 1) : "";
  }
  const tail = t.replace(/\s+$/, "");
  if (tail.endsWith("```")) t = tail.slice(0, -3);
  return t.trim();
}

/** 从模型输出里抠出 JSON 对象；失败返回 null。 */
function jsonObject(text: unknown): Dict | null {
  const t = stripFence(text);
  const i = t.indexOf("{");
  const j = t.lastIndexOf("}");
  if (i < 0 || j <= i) return null;
  try {
    const obj = JSON.parse(t.slice(i, j + 1)) as unknown;
    return obj && typeof obj === "object" && !Array.isArray(obj) ? (obj as Dict) : null;
  } catch {
    return null;
  }
}

/** mermaid 源码：去掉围栏和常见的前后噪声。 */
function cleanFlow(flow: unknown): string {
  let t = stripFence(flow);
  t = t.replace(/^\s*(?:```)?mermaid\s*/i, "");
  return t.trim();
}

/** 把模型输出解析成 {summary, risks, flow}；格式坏了也不报错。 */
export function parseReview(raw: unknown): Dict {
  const obj = jsonObject(raw);
  if (obj === null) {
    return { summary: stripFence(raw).slice(0, 1200), risks: [], flow: "" };
  }
  const summary = String(obj["summary"] ?? "").trim();
  let rawRisks: unknown = obj["risks"] ?? [];
  if (typeof rawRisks === "string") rawRisks = [rawRisks];
  const arr = Array.isArray(rawRisks) ? (rawRisks as unknown[]) : [];
  const list = arr
    .map((x: unknown) => String(x ?? "").trim())
    .filter((x: string) => x);
  return {
    summary: summary || "（模型没有返回摘要）",
    risks: list.slice(0, 8),
    flow: cleanFlow(obj["flow"] ?? ""),
  };
}

function reviewPrompt(label: unknown, diffText: string): Dict[] {
  const sys = "你是代码审阅助手。下面是一组改动（- 是删除行，+ 是新增行）。"
    + "请用中文给出：\n"
    + "1) 一句话总结这次改动的目的和影响范围；\n"
    + "2) 3-6 条风险或需要确认的点（确实没有明显风险时写「没有明显风险」）；\n"
    + "3) 一张 mermaid flowchart，展示改动涉及的模块与数据流。"
    + "节点标签只用中文或英文单词，不要用括号、引号、分号、冒号等符号，"
    + "否则 mermaid 会解析失败。\n"
    + "严格只输出 JSON，不要 Markdown 围栏："
    + '{"summary": "...", "risks": ["..."], "flow": "flowchart TD\\n  A[入口] --> B[处理]"}';
  const user = `范围：${String(label || "改动")}\n\n${diffText}`;
  return [
    { role: "system", content: sys },
    { role: "user", content: user },
  ];
}

/** 请求一次审阅，返回 {ok, summary, risks, flow, error}。 */
export async function review(label: unknown, diffIn: unknown): Promise<Dict> {
  const text = String(diffIn ?? "").trim();
  if (!text) {
    return {
      ok: false, summary: "", risks: [], flow: "", error: "没有可审查的改动",
    };
  }
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey) {
    return {
      ok: false, summary: "", risks: [], flow: "", error: "未配置接口密钥",
    };
  }
  let raw = "";
  try {
    raw = await quickChat({
      apiKey, apiUrl, apiModel,
      messages: reviewPrompt(label, text.slice(0, MAX_DIFF_CHARS)),
      maxTokens: REVIEW_MAX_TOKENS, source: "ide-review",
      timeoutSec: 120, tries: 1, useCache: false, temperature: 0.2, useLight: false,
    });
  } catch (e) {
    return {
      ok: false, summary: "", risks: [], flow: "",
      error: String((e as Error).message).slice(0, 200),
    };
  }
  const out = parseReview(raw);
  out["ok"] = true;
  out["error"] = "";
  return out;
}

/** 根据 diff 生成一条 Git 提交信息（返回 [message, error]）。 */
export async function commitMessage(
  diffIn: unknown,
  history: unknown = "",
): Promise<[string, string]> {
  const text = String(diffIn ?? "").trim();
  if (!text) return ["", "没有可提交的改动"];
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey) return ["", "未配置接口密钥"];
  const sys = "你是 Git 提交信息生成器。根据下面的改动写一条提交信息：第一行不超过 50 个字符，"
    + "用祈使句概括做了什么；需要时空一行再写 1-3 条要点。"
    + "不要 Markdown 代码块、不要引号、不要解释、不要重复 diff 内容。";
  const user = `最近提交（参考风格）：\n${String(history || "（无）")}`
    + `\n\n本次改动：\n${text.slice(0, MAX_DIFF_CHARS)}`;
  let raw = "";
  try {
    raw = await quickChat({
      apiKey, apiUrl, apiModel,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: user },
      ],
      maxTokens: MESSAGE_MAX_TOKENS, source: "git-message",
      timeoutSec: 60, tries: 1, useCache: false, temperature: 0.2, useLight: false,
    });
  } catch (e) {
    return ["", String((e as Error).message).slice(0, 200)];
  }
  const msg = stripFence(raw).trim().replace(/^["']+|["']+$/g, "").trim();
  if (!msg) return ["", "模型没有返回提交信息"];
  return [msg.slice(0, 4000), ""];
}
