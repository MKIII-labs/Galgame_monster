/**
 * 划词问答（旁注 / 笔记 / PDF）的持久化线程：对齐 app/aside_store.py。
 *
 * 线程按作用域分组：session:<sid>（对话旁注）/ doc:<doc_key>（笔记、PDF）。
 * 只保存「选中片段 + 问答对」，不写会话存储 / memory / trajectory。
 */
import { readJson, writeJson } from "@gm/shared";
import { DATA_DIR } from "@gm/shared";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

type Dict = Record<string, unknown>;

export const ASIDE_FILE = join(DATA_DIR, "aside.json");
export const MAX_THREADS = 20;
export const MAX_HISTORY = 12;
export const MAX_TITLE = 40;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function normScope(key: unknown): string {
  const s = String(key ?? "").trim();
  if (!s) return "session:_";
  if (s.startsWith("session:") || s.startsWith("doc:")) return s;
  return "session:" + s;
}

function load(): Dict {
  const raw = readJson<unknown>(ASIDE_FILE, {});
  const data: Dict = isDict(raw) ? { ...raw } : {};
  let by = isDict(data["by_scope"]) ? (data["by_scope"] as Dict) : {};
  const legacy = data["by_session"];
  delete data["by_session"];
  if (isDict(legacy)) {
    by = { ...by };
    for (const [sid, items] of Object.entries(legacy)) {
      if (Array.isArray(items) && !(("session:" + sid) in by)) {
        by["session:" + sid] = items;
      }
    }
  }
  data["by_scope"] = by;
  return data;
}

function save(data: Dict): void {
  writeJson(ASIDE_FILE, data);
}

export function listThreads(scope: unknown): Dict[] {
  const data = load();
  const items = ((data["by_scope"] as Dict)[normScope(scope)]) as unknown;
  return Array.isArray(items) ? (items.slice(-MAX_THREADS) as Dict[]) : [];
}

export function getThread(scope: unknown, tid: unknown): Dict | null {
  const key = String(tid ?? "");
  for (const t of listThreads(scope)) {
    if (isDict(t) && t["id"] === key) return t;
  }
  return null;
}

export function createThread(
  scopeIn: unknown,
  selection: unknown,
  opts: {
    includeMessage?: boolean;
    messageText?: string;
    title?: string;
    source?: string;
    anchor?: string;
    docKey?: string;
  } = {},
): Dict {
  const scope = normScope(scopeIn);
  const data = load();
  const by = data["by_scope"] as Dict;
  if (!Array.isArray(by[scope])) by[scope] = [];
  const list = by[scope] as Dict[];
  const now = Date.now() / 1000;
  const sel = isDict(selection) ? selection : {};
  const text = String(sel["text"] ?? "").trim();
  const title0 = String(opts.title ?? "").trim()
    || text.replace(/\n/g, " ").slice(0, MAX_TITLE) || "新问答";
  const t: Dict = {
    id: "as_" + randomBytes(5).toString("hex"),
    title: title0.slice(0, MAX_TITLE),
    source: String(opts.source || "chat"),
    anchor: String(opts.anchor || text).slice(0, 600),
    doc_key: String(opts.docKey ?? "").slice(0, 500),
    selection: sel,
    include_message: Boolean(opts.includeMessage),
    message_text: String(opts.messageText ?? "").slice(0, 8000),
    history: [],
    created_at: now,
    updated_at: now,
  };
  list.push(t);
  if (list.length > MAX_THREADS) by[scope] = list.slice(-MAX_THREADS);
  save(data);
  return t;
}

/** 把一轮问答写进线程；线程不存在返回 null。 */
export function appendQa(scope: unknown, tid: unknown, question: unknown, answer: unknown): Dict | null {
  const key = normScope(scope);
  const data = load();
  const by = data["by_scope"] as Dict;
  const list = Array.isArray(by[key]) ? (by[key] as Dict[]) : [];
  by[key] = list;
  for (const t of list) {
    if (!isDict(t) || t["id"] !== String(tid ?? "")) continue;
    const history = Array.isArray(t["history"]) ? (t["history"] as Dict[]) : [];
    history.push({
      q: String(question ?? "").slice(0, 2000),
      a: String(answer ?? "").slice(0, 4000),
      at: Date.now() / 1000,
    });
    t["history"] = history.slice(-MAX_HISTORY);
    t["updated_at"] = Date.now() / 1000;
    save(data);
    return t;
  }
  return null;
}

export function renameThread(scope: unknown, tid: unknown, title: unknown): Dict | null {
  const key = normScope(scope);
  const data = load();
  const by = data["by_scope"] as Dict;
  const list = Array.isArray(by[key]) ? (by[key] as Dict[]) : [];
  for (const t of list) {
    if (!isDict(t) || t["id"] !== String(tid ?? "")) continue;
    const name = String(title ?? "").trim().slice(0, MAX_TITLE);
    if (name) t["title"] = name;
    t["updated_at"] = Date.now() / 1000;
    save(data);
    return t;
  }
  return null;
}

export function deleteThread(scope: unknown, tid: unknown): boolean {
  const key = normScope(scope);
  const data = load();
  const by = data["by_scope"] as Dict;
  const items = Array.isArray(by[key]) ? (by[key] as Dict[]) : [];
  const left = items.filter((t) => !isDict(t) || t["id"] !== String(tid ?? ""));
  if (left.length === items.length) return false;
  by[key] = left;
  save(data);
  return true;
}
