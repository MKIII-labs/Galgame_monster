/** 会话接口： / 元数据写操作。 */
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { SECURITY_HEADERS, jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { newId } from "@gm/shared";
import type { Session } from "@gm/shared";
import { currentContext } from "../domain/context.ts";
import { cleanSandbox } from "../domain/agent.ts";
import { loadConfig, saveConfig } from "../domain/config.ts";
import { sessionStart } from "../domain/hooks.ts";
import * as thread from "../domain/thread.ts";
import { stopPreview } from "../domain/preview.ts";
import {
  dropUploadFiles, mimeByExt, uploadPath,
} from "../domain/uploads.ts";
import {
  branchAt, cacheSessions, ensureSessionKbFields, findSession, invalidateCompression, loadSession, loadSessions,
  markSessionDeleted, mdName, mutateSession, mutateSessions, reorderSessions, resetCache, sandboxGroup, saveIndex,
  saveSession, saveSessions, sessionMarkdown, setCurrent, slimMessageForClient, slimSessions, trimCompressMarks,
  trimQmarks,
} from "../domain/sessions.ts";
import {
  listSessionTrash, purgeSessionTrash, restoreSessionFromTrash, trashSession,
} from "../domain/sessionTrash.ts";
import { streamAlive } from "../domain/chat/runtime.ts";
import { isDir as isDirectory } from "@gm/shared/util";
type Dict = Record<string, unknown>;
function okSessions(h: { req: Request }, data: { current: string; sessions: Session[] }) {
  return jsonResponse({ ok: true, sessions: slimSessions(data), context: currentContext(data) }, 200, h.req,);
}
route("/api/session/rename")(async (h) => {
  const body = await h.body();
  const title = String(body["title"] ?? "").trim();
  if (title) {
    mutateSession(body["id"], (s) => {
      (s as Record<string, unknown>)["title"] = title;
      (s as Record<string, unknown>)["title_source"] = "manual";
      return "";
    });
  }
  return okSessions(h, loadSessions(false));
});
route("/api/session/pin")(async (h) => {
  const body = await h.body();
  const pinned = Boolean(body["pinned"]);
  if (Array.isArray(body["ids"])) {
    const ids = [...new Set((body["ids"] as unknown[]).map((x) => String(x ?? "").trim()).filter(Boolean),)];
    if (!ids.length) return jsonResponse({ ok: false, error: "缺少会话 id" }, 400, h.req);
    let hit = 0;
    for (const id of ids) {
      const [s] = mutateSession(id, (sess) => {
        (sess as unknown as Dict)["pinned"] = pinned;
        return "";
      });
      if (s) hit += 1;
    }
    if (!hit) return jsonResponse({ ok: false, error: "没有匹配的会话" }, 400, h.req);
    return okSessions(h, loadSessions(false));
  }
  mutateSession(body["id"], (s) => {
    (s as Record<string, unknown>)["pinned"] = pinned;
    return "";
  });
  return okSessions(h, loadSessions(false));
});
route("/api/session/reorder")(async (h) => {
  const body = await h.body();
  const ids = body["ids"];
  if (!Array.isArray(ids) || !ids.length) {
    return jsonResponse({ ok: false, error: "缺少 ids" }, 400, h.req);
  }
  const [data, err] = mutateSessions((d) => reorderSessions(d, ids));
  if (err) return jsonResponse({ ok: false, error: err }, 400, h.req);
  saveIndex();
  return okSessions(h, data);
});
route("/api/session/select")(async (h) => {
  const body = await h.body();
  // 只读视图：不要 loadSessions() 的整份深拷贝（大会话可达几十 MB）
  const data = loadSessions(false);
  const sid = String(body["id"] ?? "");
  if (findSession(data, sid)) {
    data.current = sid;
    setCurrent(sid);
  }
  return okSessions(h, data);
});
route("/api/session/new")(async (h) => {
  const body = await h.body();
  const s: Dict = {
    id: newId(), title: (String(body["title"] || "新对话")).trim().slice(0, 60), updated_at: Date.now() / 1000, messages: [],
  };
  ensureSessionKbFields(s);
  if (body["agent_enabled"]) s["agent_enabled"] = true;
  const sb = String(body["sandbox"] ?? "").trim();
  if (sb) {
    const val = cleanSandbox(sb);
    if (val && isDirectory(val)) s["sandbox"] = val;
  }
  // SessionStart：钩子可以给新会话注入一段长期上下文（跟着会话保存）。
  try {
    const hookCtx = await sessionStart(String(s["id"]), "");
    if (hookCtx) s["hook_session_context"] = hookCtx.slice(0, 6000);
  } catch {
    /* 钩子 fail-open：失败不影响建会话 */
  }
  const [data, err] = mutateSessions((d) => {
    d.sessions.unshift(s as unknown as Session);
    d.current = String(s["id"]);
    return "";
  });
  if (err) return jsonResponse({ ok: false, error: err }, 400, h.req);
  saveSession(s as unknown as Session);
  saveIndex();
  // index 与 sidecar 必须同步更新：只写 index 的话，下一次 loadSessions 会认为
  // 新会话不是 current，前端拿到 messages:null，发第二条消息直接抛异常。
  setCurrent(String(s["id"]));
  return okSessions(h, data);
});
/** 把上一个会话压成交接摘要（对齐 _handoff_text：确定性、不调模型）。 */
function handoffText(src: Session, note: unknown): string {
  const row = src as Dict;
  const txt = (m: unknown): string => {
    const msg = m && typeof m === "object" && !Array.isArray(m) ? (m as Dict) : {};
    let c = msg["content"];
    if (Array.isArray(c)) {
      c = c.filter((x) => x && typeof x === "object" && !Array.isArray(x))
        .map((x) => String((x as Dict)["text"] ?? "")).join(" ");
    }
    return String(c ?? "").trim();
  };
  const msgs = ((row["messages"] as unknown[]) ?? []).filter((m) => m && typeof m === "object" && !Array.isArray(m),
  ) as Dict[];
  const led = row["task_ledger"] && typeof row["task_ledger"] === "object"
    ? (row["task_ledger"] as Dict) : {};
  const plan = row["plan"] && typeof row["plan"] === "object" ? (row["plan"] as Dict) : {};
  const lines: string[] = [];
  const goal = String(led["goal"] || plan["goal"] || "").trim();
  if (goal) lines.push("目标：" + goal.slice(0, 600));
  const steps = ((led["steps"] as unknown[]) ?? []).filter((x) => x && typeof x === "object" && !Array.isArray(x),
  ) as Dict[];
  if (steps.length) {
    const done = steps.filter((x) => ["done", "skipped"].includes(String(x["status"] ?? "")));
    const todo = steps.filter((x) => !["done", "skipped"].includes(String(x["status"] ?? "")));
    lines.push(`计划进度：${done.length}/${steps.length} 步完成`);
    for (const x of todo.slice(0, 8)) {
      lines.push("- 待做：" + String(x["text"] ?? x["title"] ?? "").slice(0, 160));
    }
  }
  const acc = ((led["acceptance"] as unknown[]) ?? []).map((x) => String(x)).filter((x) => x.trim());
  if (acc.length) lines.push("验收项：" + acc.slice(0, 6).join("；"));
  const users = msgs.filter((m) => m["role"] === "user" && txt(m));
  if (users.length) lines.push("最近请求：" + txt(users[users.length - 1]).slice(0, 800));
  const ans = msgs.filter((m) => m["role"] === "assistant" && txt(m));
  if (ans.length) lines.push("最后结论：" + txt(ans[ans.length - 1]).slice(0, 800));
  const extra = String(note ?? "").trim();
  if (extra) lines.push("用户补充：" + extra.slice(0, 800));
  const head = "【上一轮交接】以下是上一会话的关键上下文（自动整理；细节可以回原会话查）。";
  const tail = "直接接着做，不要重问已经确认过的事；缺信息再用 read / search 查。";
  return lines.length ? [head, ...lines, tail].join("\n") : head + "\n" + tail;
}
route("/api/session/handoff")(async (h) => {
  const body = await h.body();
  const sid = String(body["session_id"] ?? "").trim();
  const data = loadSessions();
  const src = findSession(data, sid);
  if (!src) return jsonResponse({ ok: false, error: "找不到要交接的会话" }, 404, h.req);
  const title = String((src as Dict)["title"] || "新对话").trim().slice(0, 24);
  const s: Dict = {
    id: newId(), title: (title + " · 续").slice(0, 60), updated_at: Date.now() / 1000,
    messages: [{ role: "user", content: handoffText(src, body["note"]) }],
  };
  for (const key of ["sandbox", "agent_enabled", "approval_mode", "ai_write", "scene"]) {
    const v = (src as Dict)[key];
    if (v !== null && v !== undefined && v !== "" && v !== false) s[key] = v;
  }
  ensureSessionKbFields(s);
  const [data2, err] = mutateSessions((d) => {
    d.sessions.unshift(s as unknown as Session);
    d.current = String(s["id"]);
    return "";
  });
  if (err) return jsonResponse({ ok: false, error: err }, 400, h.req);
  saveSession(s as unknown as Session);
  saveIndex();
  return okSessions(h, data2);
});
route("/api/session/qmark")(async (h) => {
  const body = await h.body();
  const idx = Number.parseInt(String(body["idx"] ?? ""), 10);
  if (!Number.isFinite(idx)) {
    return jsonResponse({ ok: false, error: "消息下标不合法" }, 400, h.req);
  }
  const label = String(body["label"] ?? "").trim().slice(0, 40);
  const [s, err] = mutateSession(body["id"], (sess) => {
    const row = sess as Dict;
    const msgs = ((row["messages"] as unknown[]) ?? []) as Dict[];
    if (!(idx >= 0 && idx < msgs.length)) return "这条消息已不存在";
    if (!msgs[idx] || msgs[idx]["role"] !== "user") return "只能标记用户提问";
    let marks = ((row["qmarks"] as unknown[]) ?? []).filter(
      (m): m is Dict => !!m && typeof m === "object" && !Array.isArray(m),);
    marks = marks.filter((m) => {
      const mi = Number.parseInt(String(m["idx"] ?? ""), 10);
      if (!Number.isFinite(mi)) return false;
      return mi !== idx;
    });
    if (label) {
      marks.push({
        idx, label, text: String(body["text"] ?? "").slice(0, 120), at: Date.now() / 1000,
      });
      marks.sort((a, b) => (Number(a["idx"] ?? 0) || 0) - (Number(b["idx"] ?? 0) || 0));
      marks = marks.slice(-20);
    }
    row["qmarks"] = marks;
    return "";
  });
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  if (err) return jsonResponse({ ok: false, error: err }, 400, h.req);
  return okSessions(h, loadSessions(false));
});
route("/api/session/clear")(async (h) => {
  const body = await h.body();
  const data = loadSessions();
  const s = findSession(data, body["id"]);
  if (s) {
    dropUploadFiles(s.id, s.messages ?? []);
    const row = s as Dict;
    row["messages"] = [];
    row["summary"] = "";
    row["summary_upto"] = 0;
    row["compress_marks"] = [];
    row["qmarks"] = [];
    delete row["plan"];
    delete row["acceptance"];
    delete row["task_goal"];
    delete row["sandbox_warned"];
    saveSessions(data);
    // 研究台账保存在 data/research/<sid>.json，独立于会话消息，不在此处清理
  }
  return okSessions(h, data);
});
route("/api/session/delete")(async (h) => {
  const body = await h.body();
  const confirmedCurrent = body["confirm_current"] === true || String(body["confirm_current"] ?? "").toLowerCase() === "yes";
  if (Array.isArray(body["ids"])) {
    const ids = [...new Set((body["ids"] as unknown[]).map((x) => String(x ?? "").trim()).filter(Boolean),)];
    if (!ids.length) return jsonResponse({ ok: false, error: "缺少要删除的会话" }, 400, h.req);
    const data = loadSessions();
    const rows = data.sessions;
    const drop = new Set(ids);
    const removed = rows.filter((s) => drop.has(String(s.id)));
    if (!removed.length) return jsonResponse({ ok: false, error: "没有匹配的会话" }, 400, h.req);
    const remain = rows.filter((s) => !drop.has(String(s.id)));
    if (!remain.length) return jsonResponse({ ok: false, error: "至少保留一个会话" }, 400, h.req);
    if (drop.has(String(data.current)) && !confirmedCurrent) {
      return jsonResponse({ ok: false, error: "删除当前会话需要确认（confirm_current=yes）" }, 400, h.req);
    }
    if (ids.some((id) => streamAlive(id))) {
      return jsonResponse({ ok: false, error: "所选会话正在生成，请先停止再删除" }, 400, h.req);
    }
    data.sessions = remain;
    if (drop.has(String(data.current))) data.current = String(remain[0].id);
    cacheSessions(data);
    for (const s of removed) {
      const sid = String(s.id);
      const orderIndex = rows.findIndex((x) => String(x.id) === sid);
      trashSession(sid, { title: String((s as Dict)["title"] ?? ""), order_index: orderIndex, deleted_from: "user" });
      markSessionDeleted(sid);
      stopPreview(sid);
    }
    saveIndex();
    setCurrent(data.current);
    return okSessions(h, data);
  }
  const data = loadSessions();
  const dropId = String(body["id"] ?? "");
  // 重复删除 / 已不存在的 id：保持现状，不重置用户当前会话
  if (!data.sessions.some((s) => String(s.id) === dropId)) return okSessions(h, data);
  if (data.sessions.length <= 1) {
    return jsonResponse({ ok: false, sessions: data }, 200, h.req);
  }
  if (dropId === String(data.current) && !confirmedCurrent) {
    return jsonResponse({ ok: false, error: "删除当前会话需要确认（confirm_current=yes）" }, 400, h.req);
  }
  if (streamAlive(dropId)) {
    return jsonResponse({ ok: false, error: "这个会话正在生成，请先停止再删除" }, 400, h.req);
  }
  const rows = data.sessions;
  const orderIndex = rows.findIndex((s) => String(s.id) === dropId);
  const target = rows[orderIndex];
  data.sessions = rows.filter((s) => String(s.id) !== dropId);
  data.current = String(data.sessions[0].id);
  cacheSessions(data);
  stopPreview(dropId);                 // 会话没了，它的预览服务也一起收掉
  trashSession(dropId, { title: String((target as Dict | undefined)?.["title"] ?? ""), order_index: orderIndex, deleted_from: "user" });
  markSessionDeleted(dropId);
  saveIndex();
  setCurrent(data.current);
  return okSessions(h, data);
});
route("/api/session/trash/list")(async (h) => {
  return jsonResponse({ ok: true, items: listSessionTrash() }, 200, h.req);
});
route("/api/session/trash/restore")(async (h) => {
  const body = await h.body();
  try {
    const out = restoreSessionFromTrash(body["slot"]);
    resetCache();
    const data = loadSessions(false);
    return jsonResponse({
      ok: true, restored: out.sid, sessions: slimSessions(data), context: currentContext(data),
    }, 200, h.req);
  } catch (e) {
    return jsonResponse({ ok: false, error: String((e as Error).message || e) }, 400, h.req);
  }
});
route("/api/session/trash/purge")(async (h) => {
  const body = await h.body();
  if (body["confirm"] !== "purge") {
    return jsonResponse({ ok: false, error: "清理回收站需要确认（confirm=purge）" }, 400, h.req);
  }
  const days = body["days"] !== undefined ? Number(body["days"]) : Number(loadConfig()["backup_trash_days"] ?? 7);
  const out = purgeSessionTrash(days);
  return jsonResponse({ ok: true, ...out, remaining: listSessionTrash().length }, 200, h.req);
});
route("/api/session/group")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "").trim();
  const key = String(body["key"] ?? "").trim().slice(0, 500);
  const cfg = loadConfig();
  if (op === "pin") {
    if (!key) return jsonResponse({ ok: false, error: "缺少分组 key" }, 400, h.req);
    const pins = ((cfg["session_group_pins"] as unknown[]) ?? []).filter((x) => x !== key);
    if (body["pinned"]) pins.push(key);
    cfg["session_group_pins"] = pins;
    saveConfig(cfg);
    return jsonResponse({ ok: true, group_pins: pins }, 200, h.req);
  }
  if (op === "rename") {
    if (!key) return jsonResponse({ ok: false, error: "缺少分组 key" }, 400, h.req);
    const names: Dict = { ...((cfg["session_group_names"] as Dict) ?? {}) };
    const name = String(body["name"] ?? "").trim().slice(0, 40);
    if (name) names[key] = name;
    else delete names[key];
    cfg["session_group_names"] = names;
    saveConfig(cfg);
    return jsonResponse({ ok: true, group_names: names }, 200, h.req);
  }
  if (op === "delete") {
    const ids = ((body["ids"] as unknown[]) ?? []).map((x) => String(x ?? "").trim())
      .filter(Boolean);
    if (!ids.length) return jsonResponse({ ok: false, error: "缺少要删除的会话" }, 400, h.req);
    const data = loadSessions();
    const rows = data.sessions;
    const drop = new Set(ids);
    const removed = rows.filter((s) => drop.has(String(s.id)));
    if (!removed.length) return jsonResponse({ ok: false, error: "没有匹配的会话" }, 400, h.req);
    if (key && removed.some((s) => sandboxGroup((s as Dict)["sandbox"])[0] !== key)) {
      return jsonResponse({ ok: false, error: "会话不属于该分组" }, 400, h.req);
    }
    const remain = rows.filter((s) => !drop.has(String(s.id)));
    if (!remain.length) return jsonResponse({ ok: false, error: "至少保留一个会话" }, 400, h.req);
    const confirmedCurrent = body["confirm_current"] === true || String(body["confirm_current"] ?? "").toLowerCase() === "yes";
    if (drop.has(String(data.current)) && !confirmedCurrent) {
      return jsonResponse({ ok: false, error: "删除当前会话需要确认（confirm_current=yes）" }, 400, h.req);
    }
    if (ids.some((id) => streamAlive(id))) {
      return jsonResponse({ ok: false, error: "组内有会话正在生成，请先停止再删除" }, 400, h.req);
    }
    data.sessions = remain;
    if (drop.has(String(data.current))) data.current = String(remain[0].id);
    cacheSessions(data);
    for (const s of removed) {
      const sid = String(s.id);
      const orderIndex = rows.findIndex((x) => String(x.id) === sid);
      trashSession(sid, { title: String((s as Dict)["title"] ?? ""), order_index: orderIndex, deleted_from: "group" });
      markSessionDeleted(sid);
      stopPreview(sid);
    }
    saveIndex();
    setCurrent(data.current);
    if (key) {
      cfg["session_group_pins"] = ((cfg["session_group_pins"] as unknown[]) ?? []).filter((x) => x !== key);
      const names: Dict = { ...((cfg["session_group_names"] as Dict) ?? {}) };
      delete names[key];
      cfg["session_group_names"] = names;
      saveConfig(cfg);
    }
    return okSessions(h, data);
  }
  return jsonResponse({ ok: false, error: `未知操作：${op}` }, 400, h.req);
});
route("/api/session/messages")(async (h) => {
  const body = await h.body();
  const data = loadSessions(false);
  const s = findSession(data, body["session_id"]);
  if (!s) return jsonResponse({ ok: false, error: "not found" }, 404, h.req);
  const msgs = s.messages ?? [];
  const total = msgs.length;
  let before = Number.parseInt(String(body["before"] ?? total), 10);
  if (!Number.isFinite(before)) before = total;
  let limit = Number.parseInt(String(body["limit"] ?? 60), 10);
  if (!Number.isFinite(limit)) limit = 60;
  before = Math.max(0, Math.min(before, total));
  limit = Math.max(1, Math.min(limit, 200));
  const start = Math.max(0, before - limit);
  const slim = Boolean(body["slim"]);
  return jsonResponse({
      ok: true, messages: msgs.slice(start, before).map((m) => slimMessageForClient(m, slim)), from: start, before, total,
    }, 200, h.req,);
});
// ---- 对话大纲（全量用户提问的轻量索引，供左缘时间线 / 大纲面板快速跳转） ----
const OUTLINE_PREVIEW_MAX = 160;
const OUTLINE_INDEX = new Map<string, { sig: string; items: Array<{ idx: number; n: number; text: string }> }>();
const OUTLINE_INDEX_MAX = 32;
function outlineSig(s: Dict): string {
  const msgs = ((s["messages"] as unknown[]) ?? []);
  const last = msgs.length ? (msgs[msgs.length - 1] as Dict) : {};
  return JSON.stringify([s["updated_at"] ?? null, msgs.length, String(last?.["content"] ?? "").length]);
}
function outlinePreview(m: Dict): string {
  let t = String(m["content"] ?? "");
  t = t.replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "[图片]")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*`_~]/g, "")
    .replace(/\s+/g, " ").trim();
  if (!t && (m["images"] || m["image"])) t = "[图片]";
  if (!t && m["doc"]) {
    const doc = m["doc"];
    const name = doc && typeof doc === "object" && !Array.isArray(doc)
      ? String((doc as Dict)["name"] ?? "") : "";
    t = "[附件] " + name;
  }
  return (t || "（空消息）").slice(0, OUTLINE_PREVIEW_MAX);
}
function outlineItems(s: Dict): Array<{ idx: number; n: number; text: string }> {
  const sid = String(s["id"] ?? "");
  const sig = outlineSig(s);
  const hit = OUTLINE_INDEX.get(sid);
  if (hit && hit.sig === sig) return hit.items;
  const msgs = ((s["messages"] as unknown[]) ?? []);
  const items: Array<{ idx: number; n: number; text: string }> = [];
  msgs.forEach((m, idx) => {
    if (!m || typeof m !== "object" || Array.isArray(m)) return;
    const row = m as Dict;
    if (String(row["role"] ?? "") !== "user") return;
    items.push({ idx, n: items.length + 1, text: outlinePreview(row) });
  });
  OUTLINE_INDEX.set(sid, { sig, items });
  while (OUTLINE_INDEX.size > OUTLINE_INDEX_MAX) {
    const first = OUTLINE_INDEX.keys().next().value;
    if (first === undefined) break;
    OUTLINE_INDEX.delete(first);
  }
  return items;
}
route("/api/session/outline")(async (h) => {
  const body = await h.body();
  const sid = String(body["session_id"] ?? "");
  const s = loadSession(sid, false);
  if (!s) return jsonResponse({ ok: false, error: "not found" }, 404, h.req);
  const row = s as unknown as Dict;
  const msgs = ((row["messages"] as unknown[]) ?? []);
  return jsonResponse({ ok: true, total: msgs.length, items: outlineItems(row) }, 200, h.req);
});
// ---- 会话搜索（对齐 _api_session_search 与其进程内索引） ----
interface SearchRow {
  index: number;
  role: string;
  text: string;
  low: string;
}
const SEARCH_INDEX = new Map<string, { sig: string; rows: SearchRow[] }>();
const SEARCH_INDEX_MAX = 32;
function searchSig(s: Dict): string {
  const msgs = ((s["messages"] as unknown[]) ?? []) as unknown[];
  const last = msgs.length ? (msgs[msgs.length - 1] as Dict) : {};
  return JSON.stringify([s["updated_at"] ?? null, msgs.length, String(last?.["content"] ?? "").length,
    String(last?.["blocks"] ?? "").length, ]);
}
function searchRows(s: Dict): SearchRow[] {
  const sid = String(s["id"] ?? "");
  const sig = searchSig(s);
  const ent = SEARCH_INDEX.get(sid);
  if (ent && ent.sig === sig) return ent.rows;
  const rows: SearchRow[] = [];
  const msgs = ((s["messages"] as unknown[]) ?? []) as unknown[];
  msgs.forEach((m, i) => {
    if (!m || typeof m !== "object" || Array.isArray(m)) return;
    const row = m as Dict;
    const text = row["content"];
    // 一条消息只搜第一段正文，与旧行为一致
    if (typeof text === "string" && text.trim()) {
      rows.push({ index: i, role: String(row["role"] ?? ""), text, low: text.toLowerCase() });
    }
  });
  SEARCH_INDEX.set(sid, { sig, rows });
  while (SEARCH_INDEX.size > SEARCH_INDEX_MAX) {
    const first = SEARCH_INDEX.keys().next().value;
    if (first === undefined) break;
    SEARCH_INDEX.delete(first);
  }
  return rows;
}
route("/api/session/search")(async (h) => {
  const body = await h.body();
  const q = String(body["q"] ?? "").trim().toLowerCase();
  const data = loadSessions(false);
  const rows = data.sessions as unknown as Dict[];
  // 已删除的会话不留在索引里
  const alive = new Set(rows.map((s) => String(s["id"] ?? "")));
  for (const k of [...SEARCH_INDEX.keys()]) {
    if (!alive.has(k)) SEARCH_INDEX.delete(k);
  }
  const items: Dict[] = [];
  for (const s of rows) {
    const title = String(s["title"] || "新对话");
    const titleHit = Boolean(q) && title.toLowerCase().includes(q);
    const hits: Dict[] = [];
    if (q) {
      for (const row of searchRows(s)) {
        const pos = row.low.indexOf(q);
        if (pos < 0) continue;
        const start = Math.max(0, pos - 24);
        const end = Math.min(row.text.length, pos + q.length + 40);
        const snippet = row.text.slice(start, end).split(/\s+/).filter(Boolean).join(" ");
        hits.push({
          index: row.index, role: row.role, snippet: (start ? "…" : "") + snippet + (end < row.text.length ? "…" : ""),
        });
        if (hits.length >= 3) break;
      }
    }
    if (!q || titleHit || hits.length) {
      items.push({
        id: s["id"], title, updated_at: s["updated_at"] || 0, pinned: Boolean(s["pinned"]),
        msg_count: (((s["messages"] as unknown[]) ?? []) as unknown[]).length, title_hit: titleHit, hits,
      });
    }
  }
  items.sort((a, b) => {
    const pa = a["pinned"] ? 0 : 1;
    const pb = b["pinned"] ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return Number(b["updated_at"] ?? 0) - Number(a["updated_at"] ?? 0);
  });
  return jsonResponse({ ok: true, q, items: items.slice(0, 30) }, 200, h.req);
});
route("/api/session/export")(async (h) => {
  const body = await h.body();
  const data = loadSessions();
  const s = findSession(data, body["session_id"]);
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  return jsonResponse({
      ok: true, filename: mdName((s as Dict)["title"], "conversation") + ".md", markdown: sessionMarkdown(s),
    }, 200, h.req,);
});
route("/api/message/withdraw")(async (h) => {
  const body = await h.body();
  const data = loadSessions();
  const s = findSession(data, body["session_id"]);
  const idx = Number.parseInt(String(body["index"] ?? ""), 10);
  if (!Number.isFinite(idx)) {
    return jsonResponse({ ok: false, error: "bad index" }, 400, h.req);
  }
  const onlyThis = Boolean(body["only_this"]);
  if (s) {
    const msgs = ((s as Dict)["messages"] as unknown[]) ?? [];
    if (idx >= 0 && idx < msgs.length) {
      const removed = onlyThis ? [msgs[idx]] : msgs.slice(idx);
      dropUploadFiles(s.id, removed); // 连带删除这些消息的图片附件
      if (onlyThis) msgs.splice(idx, 1);
      else msgs.length = idx;
      const row = s as Dict;
      const upto = Number.parseInt(String(row["summary_upto"] ?? 0), 10) || 0;
      if (upto > 0 && idx < upto) {
        // 删掉的消息在压缩区内：摘要描述的内容已经不存在，直接作废
        invalidateCompression(row);
      } else if (!onlyThis) {
        row["summary_upto"] = Math.min(upto, idx);
      }
      if (onlyThis) {
        trimCompressMarks(row, { shiftAfter: idx }); // 后面的标记整体前移
        // 被删掉的这条如果是提问标记，先移除；后面的标记整体前移
        row["qmarks"] = ((row["qmarks"] as unknown[]) ?? []).filter((m) => !(m && typeof m === "object" && !Array.isArray(m)
            && String((m as Dict)["idx"]) === String(idx)),);
        trimQmarks(row, { shiftAfter: idx });
      } else {
        trimCompressMarks(row, { dropAfter: idx }); // 删除点之后的标记丢弃
        trimQmarks(row, { dropAfter: idx - 1 }); // 标记下标 >= idx 的全部丢弃
      }
      row["updated_at"] = Date.now() / 1000;
      saveSessions(data);
    }
  }
  return okSessions(h, data);
});
route("/api/attach/get")(async (h) => {
  const body = await h.body();
  const p = uploadPath(body["session_id"], body["name"]);
  if (!p) return jsonResponse({ ok: false, error: "not found" }, 404, h.req);
  let data: Buffer;
  try {
    data = readFileSync(p);
  } catch {
    return jsonResponse({ ok: false, error: "read failed" }, 500, h.req);
  }
  return new Response(new Uint8Array(data), {
    status: 200, headers: {
      "Content-Type": mimeByExt(extname(p)),...SECURITY_HEADERS,
    },
  });
});
route("/api/save/branch")(async (h) => {
  const body = await h.body();
  const data = loadSessions();
  const s = findSession(data, body["session_id"] ?? body["id"]);
  if (!s) return jsonResponse({ ok: false, error: "no session" }, 404, h.req);
  const [newSid, err] = branchAt(data, s, body["upto"]);
  if (err) return jsonResponse({ ok: false, error: err }, 400, h.req);
  saveSessions(data);
  try {
    const srcMsgs = Array.isArray((s as unknown as Record<string, unknown>)["messages"])
      ? ((s as unknown as Record<string, unknown>)["messages"] as unknown[]) : [];
    const rawUpto = Number.parseInt(String(body["upto"] ?? ""), 10);
    const upto = Number.isFinite(rawUpto) ? Math.max(0, Math.min(rawUpto, srcMsgs.length)) : 0;
    thread.forkThread(s.id, newSid, { upto, legacyMessages: srcMsgs.slice(0, upto) });
  } catch {
    /* 账本复制失败不影响分叉 */
  }
  return jsonResponse({
      ok: true, mode: "branch", new_session_id: newSid, sessions: slimSessions(data), context: currentContext(data),
    }, 200, h.req,);
});
