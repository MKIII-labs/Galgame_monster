/**
 * 聊天请求里的引用解析：对齐 app/api/chat.py 的 _client_refs / _special_refs /
 * _auto_code_refs / _past_chat_ref。正文一律在发送时现取。
 */
import { findSession, loadSessions } from "./sessions.ts";
import * as fileref from "./fileref.ts";
import * as codeindex from "./codeindex.ts";
import { loadConfig } from "./config.ts";

type Dict = Record<string, unknown>;

const FOLDER_MENTION = /@folder:([^\s@，。；、]+)/gi;
const WORKSPACE_MENTION = /@workspace\b/gi;
const RULE_MENTION = /@rule\b/gi;
const PROBLEMS_MENTION = /@problems\b/gi;
const CHAT_MENTION = /@chat:([A-Za-z0-9_-]+)/gi;
const WEB_MENTION = /#web(?:\s+https?:\/\/\S+)?/gi;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 历史对话摘要引用。 */
export function pastChatRef(sid: unknown, currentSid: unknown): Dict | null {
  const key = String(sid ?? "").trim();
  if (!key || key === String(currentSid ?? "")) return null;
  let old: Dict | null = null;
  try {
    old = findSession(loadSessions(false), key) as Dict | null;
  } catch {
    return null;
  }
  if (!old) return null;
  const msgs = (Array.isArray(old["messages"]) ? old["messages"] : []).slice(-24);
  const lines: string[] = [];
  for (const raw of msgs) {
    if (!isDict(raw)) continue;
    const txt = String(raw["content"] ?? "").trim();
    if (!txt) continue;
    const who = raw["role"] === "user" ? "用户" : "AI";
    lines.push(`${who}：${txt.slice(0, 600)}`);
  }
  if (!lines.length) return null;
  return {
    path: "历史对话：" + String(old["title"] || key),
    type: "chat",
    virtual: true,
    text: lines.join("\n\n").slice(0, 12000),
  };
}

/** 前端 `#` 菜单 chip 引用：chat 类在这里解析，其余交给 fileref。 */
export async function clientRefs(
  refs: unknown,
  s: Dict | null,
  body: Dict,
): Promise<[Dict[], boolean]> {
  const list = Array.isArray(refs) ? refs.slice(0, 24) : [];
  if (!list.length) return [[], false];
  const chats: Dict[] = [];
  const rest: Dict[] = [];
  for (const raw of list) {
    if (!isDict(raw)) continue;
    if (String(raw["type"] ?? "").toLowerCase() === "chat") chats.push(raw);
    else rest.push(raw);
  }
  const [out, forceWs] = await fileref.fromClient(
    rest,
    (s ?? {})["sandbox"],
    body["problems"],
    ((s ?? {})["memory"] as Dict | undefined)?.["nodes"],
  );
  for (const r of chats) {
    const one = pastChatRef(r["sid"] ?? r["id"], (s ?? {})["id"]);
    if (one) out.push(one);
  }
  return [out, forceWs];
}

/** 解析 @folder / @workspace / @rule / @problems / @chat。 */
export function specialRefs(
  text: unknown,
  s: Dict | null,
  body: Dict,
): [Dict[], string, boolean] {
  const raw = String(text ?? "");
  let clean = raw;
  const refs: Dict[] = [];
  let forceWs = false;
  const sandbox = (s ?? {})["sandbox"];

  for (const rel of raw.match(FOLDER_MENTION) ?? []) {
    const path = rel.replace(/^@folder:/i, "");
    clean = clean.replace(FOLDER_MENTION, " ");
    refs.push(...fileref.folderRefs(sandbox, path));
  }
  if (raw.search(WORKSPACE_MENTION) >= 0) {
    clean = clean.replace(WORKSPACE_MENTION, " ");
    forceWs = true;
  }
  if (raw.search(RULE_MENTION) >= 0) {
    clean = clean.replace(RULE_MENTION, " ");
    const rules = fileref.projectRules(sandbox);
    if (rules.trim()) {
      refs.push({
        path: "项目规则（AGENTS.md / CLAUDE.md）",
        virtual: true,
        text: rules.slice(0, 20000),
      });
    }
  }
  if (raw.search(PROBLEMS_MENTION) >= 0) {
    clean = clean.replace(PROBLEMS_MENTION, " ");
    refs.push(fileref.problemsRef(body["problems"]));
  }
  for (const sid of raw.match(CHAT_MENTION) ?? []) {
    clean = clean.replace(CHAT_MENTION, " ");
    const one = pastChatRef(sid.replace(/^@chat:/i, ""), (s ?? {})["id"]);
    if (one) refs.push(one);
  }
  return [refs, clean, forceWs];
}

/** 提问时自动从代码索引召回相关片段（只读，不阻塞首次建索引）。 */
export async function autoCodeRefs(
  s: Dict | null,
  query: unknown,
  explicit: unknown = null,
  force = false,
): Promise<Dict[]> {
  const sandbox = String((s ?? {})["sandbox"] ?? "").trim();
  if (!sandbox) return [];
  const cfg = loadConfig() as Dict;
  if (cfg["chat_auto_context"] === false) return [];
  const q = String(query ?? "").replace(WEB_MENTION, " ").trim();
  const low = q.toLowerCase();
  if (!force && (q.length < 5
    || ["继续", "好的", "谢谢", "ok", "go on", "continue"].includes(low))) {
    return [];
  }
  try {
    const st = codeindex.statusFor(sandbox);
    if (st["state"] !== "ready") {
      if (st["state"] === "idle" || st["state"] === "error") {
        codeindex.reindex(sandbox, true);
      }
      return [];
    }
    const res = await codeindex.searchItemsAsync(sandbox, q, { limit: 8 });
    // Python 的语义索引不可用时 search_items 返回纯文本，_auto_code_refs 取不到 items → 不注入。
    // TS 侧有关键词兜底，但自动引用必须与 Python 保持一致：fallback 结果不参与自动召回。
    if (res["fallback"]) return [];
    let items = (Array.isArray(res["items"]) ? res["items"] : []) as Dict[];
    const explicitPaths = new Set(
      (Array.isArray(explicit) ? explicit : [])
        .map((r) => String((isDict(r) ? r["path"] : "") ?? ""))
        .filter(Boolean),
    );
    const budgetRaw = Number(cfg["auto_context_budget_chars"] ?? 8000);
    const budget = Number.isFinite(budgetRaw) ? Math.trunc(budgetRaw) : 8000;
    const inlineRaw = Number(cfg["auto_context_inline_max"] ?? 2);
    const inlineMax = Number.isFinite(inlineRaw) ? Math.trunc(inlineRaw) : 2;
    const itemsRaw = Number(cfg["auto_context_items"] ?? 0);
    const maxItems = Number.isFinite(itemsRaw) ? Math.trunc(itemsRaw) : 0;
    items = items.slice().sort(
      (a, b) => Number(b["score"] ?? 0) - Number(a["score"] ?? 0),
    );
    const out: Dict[] = [];
    let used = 0;
    let inlined = 0;
    for (const it of items) {
      const path = String(it["path"] ?? "");
      if (!path || explicitPaths.has(path)) continue;
      if (Number(it["score"] ?? 0) < 0.18 && !it["keyword"]) continue;
      const start = Math.trunc(Number(it["start"] ?? 0)) || 0;
      const end = Math.trunc(Number(it["end"] ?? 0)) || 0;
      const symbol = String(it["symbol"] ?? "");
      const body = `--- ${path}:${start}-${end}`
        + `${symbol ? "  " + symbol : ""}\n${String(it["snippet"] ?? "")}`;
      const inline = inlined < inlineMax && (budget <= 0 || used + body.length <= budget);
      if (inline) {
        used += body.length;
        inlined += 1;
      }
      out.push({
        path, start, end, symbol, auto: true,
        slim: !inline,
        text: inline ? body : "",
      });
      if (maxItems > 0 && out.length >= maxItems) break;
    }
    return out;
  } catch {
    return [];
  }
}
