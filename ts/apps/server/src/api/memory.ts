/**
 * 统一记忆 API：对齐 app/api/memory.py 的 POST /api/memory（op 分发）。
 * 记忆的源在知识库 / 会话记忆；这里负责全局搜索、写回与索引刷新。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  addMemory, estimate, forget, reindex, search, similar, stats,
} from "../domain/memory.ts";
import { recallDetail } from "../domain/knowledge.ts";
import {
  ensureSessionKbFields, findSession, loadSessions, saveSessions, slimSessions,
} from "../domain/sessions.ts";
import { loadKbIndex } from "../domain/kb.ts";
import { getDb, initDb } from "../domain/db.ts";
import { undo as memUndo } from "../domain/memTool.ts";
import { currentContext } from "../domain/context.ts";

type Dict = Record<string, unknown>;

function bad(h: { req: Request }, msg: string, code = 400): Response {
  return jsonResponse({ ok: false, error: msg }, code, h.req);
}

function currentSid(body: Dict): string {
  return String(body["session_id"] || loadSessions().current || "");
}

function kbList(): Array<Dict> {
  return loadKbIndex().kbs.map((k) => ({
    id: k["id"] ?? null, name: k["name"] || "知识库",
  }));
}

route("/api/memory")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] || "search").trim();

  if (op === "search") {
    let sources: unknown[] | null = null;
    if (Array.isArray(body["sources"])) sources = body["sources"];
    const items = search(body["query"] || "", {
      scope: String(body["scope"] || ""),
      sources,
      limit: Number(body["limit"] || 20),
    });
    return jsonResponse({ ok: true, items, stats: stats(), kbs: kbList() }, 200, h.req);
  }

  if (op === "recall") {
    const s = findSession(loadSessions(false), currentSid(body)) as unknown as Dict | null;
    if (!s) return bad(h, "会话不存在", 404);
    const detail = await recallDetail(s, body["query"] || "", {
      includeKbs: body["include_kbs"] !== false,
    });
    return jsonResponse({ ok: true, ...detail }, 200, h.req);
  }

  if (op === "similar") {
    try {
      const hits = similar(body["text"] || "", {
        target: String(body["target"] || "auto"),
        type: String(body["type"] || "fact"),
        sessionId: currentSid(body),
        kbId: String(body["kb_id"] || ""),
        limit: Number(body["limit"] || 3),
      });
      return jsonResponse({ ok: true, items: hits }, 200, h.req);
    } catch (e) {
      return bad(h, (e as Error).message);
    }
  }

  if (op === "add") {
    try {
      const result = addMemory(body["text"] || "", {
        type: String(body["type"] || "fact"),
        target: String(body["target"] || "auto"),
        sessionId: currentSid(body),
        kbId: String(body["kb_id"] || ""),
        importance: Number(body["importance"] || 0.6),
        tags: String(body["tags"] || ""),
      });
      return jsonResponse({ ok: true, ...result }, 200, h.req);
    } catch (e) {
      return bad(h, (e as Error).message);
    }
  }

  if (op === "delete") {
    initDb();
    const mid = String(body["id"] || "");
    const row = getDb().query(
      "SELECT source FROM memory_items WHERE id=?",
    ).get(mid) as Dict | null;
    if (row && ["kb", "session", "note"].includes(String(row["source"] ?? ""))) {
      return bad(h, "知识库/会话/笔记镜像是只读的，请到原入口删除", 403);
    }
    return jsonResponse({ ok: forget(mid) }, 200, h.req);
  }

  if (op === "reindex") {
    return jsonResponse({ ok: true, result: reindex() }, 200, h.req);
  }

  if (op === "stats") {
    return jsonResponse({ ok: true, stats: stats(), kbs: kbList() }, 200, h.req);
  }

  return bad(h, `未知操作：${op}`);
});

/** 会话记忆 / 知识库挂载 / AI 写开关（对齐 _api_memory_get）。 */
route("/api/memory/get")(async (h) => {
  const body = await h.body();
  const data = loadSessions();
  const s = findSession(data, body["session_id"]) as unknown as Dict | null;
  if (!s) return bad(h, "no session", 404);
  ensureSessionKbFields(s);
  return jsonResponse({
    ok: true, memory: s["memory"], kb_ids: s["kb_ids"], ai_write: s["ai_write"],
  }, 200, h.req);
});

/** 保存会话记忆（节点 / 边 / 图谱布局）。 */
route("/api/memory/save")(async (h) => {
  const body = await h.body();
  const data = loadSessions();
  const s = findSession(data, body["session_id"]) as unknown as Dict | null;
  if (!s) return bad(h, "no session", 404);
  ensureSessionKbFields(s);
  const mem = body["memory"];
  if (mem && typeof mem === "object" && !Array.isArray(mem)) {
    const m = mem as Dict;
    const target = (s["memory"] ?? {}) as Dict;
    if (Array.isArray(m["nodes"])) target["nodes"] = m["nodes"];
    if (Array.isArray(m["edges"])) target["edges"] = m["edges"];
    if (m["graph"] && typeof m["graph"] === "object" && !Array.isArray(m["graph"])) {
      target["graph"] = m["graph"];
    }
    if (Array.isArray(m["families"])) target["families"] = m["families"];
    if (["stable", "physics"].includes(String(m["layout_mode"]))) {
      target["layout_mode"] = m["layout_mode"];
    }
    const lv = m["layout_version"];
    if (typeof lv === "number" && Number.isInteger(lv)) {
      target["layout_version"] = Math.max(1, Math.min(lv, 99));
    }
    s["memory"] = target;
  }
  s["updated_at"] = Date.now() / 1000;
  saveSessions(data);
  return jsonResponse({ ok: true, memory: s["memory"] }, 200, h.req);
});

/** 撤销一次聊天里的记忆写入。 */
route("/api/memory/undo")(async (h) => {
  const body = await h.body();
  const ok = memUndo(body["token"], body["session_id"], body["index"]);
  const data = loadSessions();
  return jsonResponse({
    ok, sessions: slimSessions(data), context: currentContext(data),
  }, 200, h.req);
});

/** 会话记忆 / 用户画像的注入量估算（只读索引表）。 */
route("/api/memory/estimate")(async (h) => {
  const body = await h.body();
  return jsonResponse({
    ok: true, ...estimate(String(body["session_id"] || "")),
  }, 200, h.req);
});
