/** 笔记库接口（读取 + 写入）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import * as notes from "../domain/notes.ts";
import { searchKnowledge } from "../domain/knowledgeSearch.ts";
import { buildTextDocument } from "../domain/changes/diffService.ts";
function notesState() {
  return { ok: true, tree: notes.listTree(), graph: notes.graph() };
}
route("/api/notes/tree")((h) => {
  return jsonResponse(notesState(), 200, h.req);
});
route("/api/notes/get")(async (h) => {
  const body = await h.body();
  const rel = body["path"];
  const content = notes.readNote(rel);
  if (content === null) {
    return jsonResponse({ ok: false, error: "笔记不存在" }, 404, h.req);
  }
  return jsonResponse({
      ok: true, path: rel, content, rev: notes.contentRev(content), backlinks: notes.backlinks(rel),
    }, 200, h.req,);
});
route("/api/notes/save")(async (h) => {
  const body = await h.body();
  const rel = body["path"];
  const result = notes.saveNote(rel, body["content"], {
    baseRev: body["base_rev"], force: body["force"] === true,
  });
  if (result.conflict) {
    return jsonResponse({
        ok: false, error: "conflict", message: "笔记已在别处修改", rev: result.rev, content: result.content ?? "",
      }, 409, h.req,);
  }
  if (!result.ok) {
    return jsonResponse({ ok: false, error: "保存失败（路径非法）" }, 400, h.req);
  }
  return jsonResponse({
      ok: true, rev: result.rev, saved_at: Date.now() / 1000, versioned: !!result.versioned,
      backlinks: notes.backlinks(rel), graph: notes.graph(),
    }, 200, h.req,);
});
route("/api/notes/versions")(async (h) => {
  const body = await h.body();
  return jsonResponse({ ok: true, versions: notes.listVersions(body["path"]) }, 200, h.req,);
});
route("/api/notes/version")(async (h) => {
  const body = await h.body();
  const content = notes.readVersion(body["path"], body["id"]);
  if (content == null) {
    return jsonResponse({ ok: false, error: "版本不存在" }, 404, h.req);
  }
  return jsonResponse({ ok: true, id: body["id"], content }, 200, h.req);
});
/** 版本对比：旧版本 → 当前（可带编辑器里的未保存内容），统一产出 DiffDocument。 */
route("/api/notes/version/diff")(async (h) => {
  const body = await h.body();
  const oldText = notes.readVersion(body["path"], body["id"]);
  if (oldText == null) {
    return jsonResponse({ ok: false, error: "版本不存在" }, 404, h.req);
  }
  const current = body["current"] != null ? String(body["current"]) : (notes.readNote(body["path"]) ?? "");
  const MAX_BYTES = 2 * 1024 * 1024;
  if (Buffer.byteLength(oldText, "utf8") > MAX_BYTES || Buffer.byteLength(current, "utf8") > MAX_BYTES) {
    return jsonResponse({ ok: false, error: "笔记过大，暂不支持版本对比" }, 413, h.req);
  }
  const path = String(body["path"] ?? "");
  try {
    const document = buildTextDocument({
      oldText, newText: current, path, options: { context: 3 },
    });
    return jsonResponse({ ok: true, id: body["id"], path, document }, 200, h.req);
  } catch (e) {
    return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
  }
});
route("/api/notes/version/create")(async (h) => {
  const body = await h.body();
  const id = notes.createVersion(body["path"]);
  if (!id) return jsonResponse({ ok: false, error: "无法创建版本" }, 400, h.req);
  return jsonResponse({ ok: true, version: { id, ts: Number(id) }, versions: notes.listVersions(body["path"]) }, 200, h.req,
  );
});
route("/api/notes/new")(async (h) => {
  const body = await h.body();
  const [ok, info] = notes.createNote(body["path"]);
  if (!ok) return jsonResponse({ ok: false, error: "已存在", path: info }, 400, h.req);
  return jsonResponse({ ok: true, path: info, content: "", backlinks: [], tree: notes.listTree(), graph: notes.graph() },
    200, h.req,);
});
route("/api/notes/delete")(async (h) => {
  const body = await h.body();
  if (!notes.deleteNote(body["path"])) {
    return jsonResponse({ ok: false, error: "删除失败" }, 400, h.req);
  }
  return jsonResponse(notesState(), 200, h.req);
});
route("/api/notes/rename")(async (h) => {
  const body = await h.body();
  const [ok, info] = notes.renamePath(body["path"], body["name"]);
  if (!ok) return jsonResponse({ ok: false, error: info }, 400, h.req);
  return jsonResponse({ ok: true, path: info, tree: notes.listTree(), graph: notes.graph() }, 200, h.req,);
});
route("/api/notes/move")(async (h) => {
  const body = await h.body();
  const to = body["to"] ?? "";
  const paths = body["paths"];
  if (Array.isArray(paths) && paths.length) {
    const moved: Array<{ from: unknown; to: string }> = [];
    const errors: Array<{ path: unknown; error: string }> = [];
    for (const rel of paths) {
      const [ok, info] = notes.movePath(rel, to);
      if (ok) moved.push({ from: rel, to: info });
      else errors.push({ path: rel, error: info });
    }
    return jsonResponse({ ok: true, moved, errors, tree: notes.listTree(), graph: notes.graph() }, 200, h.req,);
  }
  const [ok, info] = notes.movePath(body["path"], to);
  if (!ok) return jsonResponse({ ok: false, error: info }, 400, h.req);
  return jsonResponse({ ok: true, path: info, tree: notes.listTree(), graph: notes.graph() }, 200, h.req,);
});
route("/api/notes/folder/new")(async (h) => {
  const body = await h.body();
  const [ok, info] = notes.createFolder(body["path"]);
  if (!ok) return jsonResponse({ ok: false, error: info }, 400, h.req);
  return jsonResponse(notesState(), 200, h.req);
});
route("/api/notes/folder/delete")(async (h) => {
  const body = await h.body();
  if (!notes.deleteFolder(body["path"])) {
    return jsonResponse({ ok: false, error: "删除失败" }, 400, h.req);
  }
  return jsonResponse(notesState(), 200, h.req);
});
route("/api/notes/graph")(async (h) => {
  let body: Record<string, unknown> = {};
  try {
    body = await h.body();
  } catch {
    body = {};
  }
  const text = body["text"] === true || body["withContent"] === true;
  const rich = body["rich"] === true || text;
  return jsonResponse({ ok: true, graph: notes.graph({ rich, text }) }, 200, h.req);
});
route("/api/notes/backlinks")(async (h) => {
  const body = await h.body();
  return jsonResponse({ ok: true, backlinks: notes.backlinks(body["path"]) }, 200, h.req);
});
route("/api/notes/search")(async (h) => {
  const body = await h.body();
  const out = searchKnowledge(body["q"], { types: ["note"], limit: 60 });
  const hits = out.items.map((hit) => ({
    path: hit.path || "", name: hit.title, line: hit.line ?? 0, snippet: hit.snippet,
  }));
  return jsonResponse({ ok: true, hits }, 200, h.req);
});
route("/api/notes/anno/list")(async (h) => {
  const body = await h.body();
  return jsonResponse({ ok: true, items: notes.listNoteAnnotations(body["path"]) }, 200, h.req,);
});
route("/api/notes/anno/save")(async (h) => {
  const body = await h.body();
  const aid = notes.saveNoteAnnotation(body["path"], body);
  if (!aid) {
    return jsonResponse({ ok: false, error: "批注内容不能为空" }, 400, h.req);
  }
  return jsonResponse({ ok: true, id: aid, items: notes.listNoteAnnotations(body["path"]) }, 200, h.req,);
});
route("/api/notes/anno/delete")(async (h) => {
  const body = await h.body();
  notes.deleteNoteAnnotation(body["path"], String(body["id"] ?? ""));
  return jsonResponse({ ok: true, items: notes.listNoteAnnotations(body["path"]) }, 200, h.req,);
});
route("/api/notes/capture")(async (h) => {
  const body = await h.body();
  const [ok, info] = notes.captureFromChat(body);
  if (!ok) {
    return jsonResponse({ ok: false, error: info }, 400, h.req);
  }
  return jsonResponse({ ...(info as Record<string, unknown>), ok: true, tree: notes.listTree(), graph: notes.graph() }, 200,
    h.req,);
});
route("/api/notes/captures")(async (h) => {
  const body = await h.body();
  return jsonResponse({ ok: true, items: notes.listChatCaptures(body["session_id"]) }, 200, h.req,);
});
