/** 知识库接口：对齐 app/api/kb.py 的 list / nodes / get / create / delete /
 *  save / write / export，以及 session/bind 的绑定字段。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { loadKb, loadKbIndex } from "../domain/kb.ts";
import { tagList } from "../domain/tags.ts";
import {
  MAX_KB_PROMPT, deleteKb, isProfileKb, kbMarkdown, kbStats, newKb, saveKb, setKbWrite,
} from "../domain/knowledge.ts";
import {
  ensureSessionKbFields, findSession, loadSessions, saveSessions, slimSessions,
} from "../domain/sessions.ts";
import { currentContext } from "../domain/context.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

/** 节点入库前统一标签结构；旧数据是字符串时也拆成数组。 */
function cleanNode(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const n = { ...(v as Dict) };
  n["tags"] = tagList(n["tags"]);
  return n;
}

route("/api/kb/list")((h) => {
  return jsonResponse({ ok: true, kbs: loadKbIndex().kbs }, 200, h.req);
});

route("/api/kb/nodes")(async (h) => {
  const body = await h.body();
  const q = String(body["q"] ?? "").trim().toLowerCase();
  const items: Array<{ kb: unknown; node: unknown; title: string; category: string }> = [];
  for (const item of loadKbIndex().kbs ?? []) {
    const kb = loadKb(item.id);
    if (!kb) continue;
    for (const n of (kb.nodes ?? []) as Array<Record<string, unknown>>) {
      const title = String(n["title"] ?? "").trim();
      if (!title) continue;
      const cat = String(n["category"] ?? "");
      const tags = (Array.isArray(n["tags"]) ? n["tags"] : []).map(String);
      const aliases = (Array.isArray(n["aliases"]) ? n["aliases"] : []).map(String);
      const hay = [title, cat, String(n["content"] ?? ""), ...tags, ...aliases]
        .join("\n").toLowerCase();
      if (q && !hay.includes(q)) continue;
      items.push({ kb: item.id, node: n["id"], title, category: cat });
      if (items.length >= 200) return jsonResponse({ ok: true, items }, 200, h.req);
    }
  }
  return jsonResponse({ ok: true, items }, 200, h.req);
});

route("/api/kb/get")(async (h) => {
  const body = await h.body();
  const kb = loadKb(body["id"]);
  if (!kb) return jsonResponse({ ok: false, error: "not found" }, 404, h.req);
  return jsonResponse({ ok: true, kb }, 200, h.req);
});

route("/api/kb/create")(async (h) => {
  const body = await h.body();
  const kb = newKb(body["name"]);
  return jsonResponse({ ok: true, kb, kbs: loadKbIndex().kbs }, 200, h.req);
});

route("/api/kb/delete")(async (h) => {
  const body = await h.body();
  const ok = deleteKb(body["id"]);
  return jsonResponse({
    ok, error: ok ? "" : "系统库不可删除", kbs: loadKbIndex().kbs,
  }, 200, h.req);
});

route("/api/kb/save")(async (h) => {
  const body = await h.body();
  const kb = loadKb(body["id"]);
  if (!kb) return jsonResponse({ ok: false, error: "not found" }, 404, h.req);
  const row = kb as unknown as Dict;
  const name = body["name"];
  if (typeof name === "string" && name.trim() && name.trim() !== row["name"]) {
    if (isProfileKb(body["id"])) {
      return jsonResponse({ ok: false, error: "系统库不可重命名" }, 400, h.req);
    }
    row["name"] = name.trim();
  }
  if (Array.isArray(body["nodes"])) row["nodes"] = (body["nodes"] as unknown[]).map(cleanNode);
  if (Array.isArray(body["edges"])) row["edges"] = body["edges"];
  if (body["graph"] && typeof body["graph"] === "object" && !Array.isArray(body["graph"])) {
    row["graph"] = body["graph"];
  }
  if (typeof body["prompt"] === "string") {
    row["prompt"] = body["prompt"].trim().slice(0, MAX_KB_PROMPT);
  }
  if (Array.isArray(body["families"])) row["families"] = body["families"];
  if (["stable", "physics"].includes(str(body["layout_mode"]))) {
    row["layout_mode"] = body["layout_mode"];
  }
  const lv = body["layout_version"];
  if (typeof lv === "number" && Number.isInteger(lv)) {
    row["layout_version"] = Math.max(1, Math.min(lv, 99));
  }
  saveKb(kb as unknown as Dict);
  return jsonResponse({ ok: true, kb, kbs: loadKbIndex().kbs }, 200, h.req);
});

route("/api/kb/write")(async (h) => {
  const body = await h.body();
  const idx = setKbWrite(body["id"], body["ai_write"]);
  return jsonResponse({ ok: true, kbs: idx["kbs"] }, 200, h.req);
});

/** 导出当前库（或本会话记忆）为 Markdown / JSON，前端用 Blob 下载。 */
route("/api/kb/export")(async (h) => {
  const body = await h.body();
  const fmt = str(body["format"] || "markdown").toLowerCase();
  const kbId = body["id"];
  let kb: Dict | null;
  if (kbId === "session") {
    const data = loadSessions();
    const s = findSession(data, body["session_id"] || data.current) as unknown as Dict | null;
    if (!s) return jsonResponse({ ok: false, error: "no session" }, 404, h.req);
    const mem = (s["memory"] ?? {}) as Dict;
    kb = {
      name: "会话记忆", nodes: mem["nodes"] ?? [], edges: mem["edges"] ?? [],
      id: "", prompt: "", graph: {}, families: [],
    };
  } else {
    kb = loadKb(kbId) as unknown as Dict | null;
  }
  if (!kb) return jsonResponse({ ok: false, error: "not found" }, 404, h.req);
  const safe = str(kb["name"] || "知识库").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 40);
  if (fmt === "json") {
    return jsonResponse({
      ok: true, filename: safe + ".json",
      content: JSON.stringify(kb, null, 2), mime: "application/json",
    }, 200, h.req);
  }
  return jsonResponse({
    ok: true, filename: safe + ".md",
    content: kbMarkdown(kb), mime: "text/markdown",
  }, 200, h.req);
});

/** 知识库的「AI 读取成本」预估。 */
route("/api/kb/stats")(async (h) => {
  const body = await h.body();
  let ids = body["ids"];
  if (!Array.isArray(ids)) {
    const one = str(body["id"]).trim();
    ids = one ? [one] : [];
  }
  return jsonResponse({
    ok: true, ...kbStats((ids as unknown[]).filter((x) => str(x).trim())),
  }, 200, h.req);
});

/** 会话绑定的知识库 / AI 写开关 / 是否读取画像与记忆。 */
route("/api/session/bind")(async (h) => {
  const body = await h.body();
  const data = loadSessions();
  const s = findSession(data, body["id"]) as unknown as Dict | null;
  if (!s) return jsonResponse({ ok: false, error: "no session" }, 404, h.req);
  ensureSessionKbFields(s);
  if (Array.isArray(body["kb_ids"])) {
    s["kb_ids"] = (body["kb_ids"] as unknown[]).filter((k) => typeof k === "string");
  }
  if ("ai_write" in body) s["ai_write"] = Boolean(body["ai_write"]);
  if ("use_profile" in body) s["use_profile"] = Boolean(body["use_profile"]);
  if ("use_memory" in body) s["use_memory"] = Boolean(body["use_memory"]);
  s["updated_at"] = Date.now() / 1000;
  saveSessions(data);
  return jsonResponse({
    ok: true, sessions: slimSessions(data), context: currentContext(data),
  }, 200, h.req);
});
