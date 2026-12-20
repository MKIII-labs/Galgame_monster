/**
 * 聊天请求里的引用解析：对齐 app/api/chat.py 的 _client_refs / _special_refs /
 * _past_chat_ref。正文一律在发送时现取。
 */
import { findSession, loadSessions } from "./sessions.ts";
import * as fileref from "./fileref.ts";
import { isDict } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const FOLDER_MENTION = /@folder:([^\s@，。；、]+)/gi;
const WORKSPACE_MENTION = /@workspace\b/gi;
const RULE_MENTION = /@rule\b/gi;
const PROBLEMS_MENTION = /@problems\b/gi;
const CHAT_MENTION = /@chat:([A-Za-z0-9_-]+)/gi;
/** 历史对话摘要引用。 */
function pastChatRef(sid: unknown, currentSid: unknown): Dict | null {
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
    path: "历史对话：" + String(old["title"] || key), type: "chat", virtual: true, text: lines.join("\n\n").slice(0, 12000),
  };
}
/** 前端 `#` 菜单 chip 引用：chat 类在这里解析，其余交给 fileref。 */
export async function clientRefs(refs: unknown, s: Dict | null, body: Dict,): Promise<[Dict[], boolean]> {
  const list = Array.isArray(refs) ? refs.slice(0, 24) : [];
  if (!list.length) return [[], false];
  const chats: Dict[] = [];
  const rest: Dict[] = [];
  for (const raw of list) {
    if (!isDict(raw)) continue;
    if (String(raw["type"] ?? "").toLowerCase() === "chat") chats.push(raw);
    else rest.push(raw);
  }
  const [out, forceWs] = await fileref.fromClient(rest, (s ?? {})["sandbox"], body["problems"],
    ((s ?? {})["memory"] as Dict | undefined)?.["nodes"],);
  for (const r of chats) {
    const one = pastChatRef(r["sid"] ?? r["id"], (s ?? {})["id"]);
    if (one) out.push(one);
  }
  return [out, forceWs];
}
/** 解析 @folder / @workspace / @rule / @problems / @chat。 */
export function specialRefs(text: unknown, s: Dict | null, body: Dict,): [Dict[], string, boolean] {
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
        path: "项目规则（AGENTS.md / CLAUDE.md）", virtual: true, text: rules.slice(0, 20000),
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
