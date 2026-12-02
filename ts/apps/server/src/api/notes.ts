/** 笔记库接口：对齐 app/api/notes.py（读取 + 写入）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import * as notes from "../domain/notes.ts";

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
  return jsonResponse(
    { ok: true, path: rel, content, backlinks: notes.backlinks(rel) },
    200,
    h.req,
  );
});

route("/api/notes/save")(async (h) => {
  const body = await h.body();
  const rel = body["path"];
  if (!notes.writeNote(rel, body["content"])) {
    return jsonResponse({ ok: false, error: "保存失败（路径非法）" }, 400, h.req);
  }
  return jsonResponse(
    {
      ok: true,
      saved_at: Date.now() / 1000,
      backlinks: notes.backlinks(rel),
      graph: notes.graph(),
    },
    200,
    h.req,
  );
});

route("/api/notes/new")(async (h) => {
  const body = await h.body();
  const [ok, info] = notes.createNote(body["path"]);
  if (!ok) return jsonResponse({ ok: false, error: "已存在", path: info }, 400, h.req);
  return jsonResponse(
    { ok: true, path: info, content: "", backlinks: [], tree: notes.listTree(), graph: notes.graph() },
    200,
    h.req,
  );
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
  return jsonResponse(
    { ok: true, path: info, tree: notes.listTree(), graph: notes.graph() },
    200,
    h.req,
  );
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
    return jsonResponse(
      { ok: true, moved, errors, tree: notes.listTree(), graph: notes.graph() },
      200,
      h.req,
    );
  }
  const [ok, info] = notes.movePath(body["path"], to);
  if (!ok) return jsonResponse({ ok: false, error: info }, 400, h.req);
  return jsonResponse(
    { ok: true, path: info, tree: notes.listTree(), graph: notes.graph() },
    200,
    h.req,
  );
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

route("/api/notes/graph")((h) => {
  return jsonResponse({ ok: true, graph: notes.graph() }, 200, h.req);
});

route("/api/notes/backlinks")(async (h) => {
  const body = await h.body();
  return jsonResponse({ ok: true, backlinks: notes.backlinks(body["path"]) }, 200, h.req);
});

route("/api/notes/search")(async (h) => {
  const body = await h.body();
  return jsonResponse({ ok: true, hits: notes.search(body["q"]) }, 200, h.req);
});

route("/api/notes/anno/list")(async (h) => {
  const body = await h.body();
  return jsonResponse(
    { ok: true, items: notes.listNoteAnnotations(body["path"]) },
    200,
    h.req,
  );
});

route("/api/notes/anno/save")(async (h) => {
  const body = await h.body();
  const aid = notes.saveNoteAnnotation(body["path"], body);
  if (!aid) {
    return jsonResponse({ ok: false, error: "批注内容不能为空" }, 400, h.req);
  }
  return jsonResponse(
    { ok: true, id: aid, items: notes.listNoteAnnotations(body["path"]) },
    200,
    h.req,
  );
});

route("/api/notes/anno/delete")(async (h) => {
  const body = await h.body();
  notes.deleteNoteAnnotation(body["path"], String(body["id"] ?? ""));
  return jsonResponse(
    { ok: true, items: notes.listNoteAnnotations(body["path"]) },
    200,
    h.req,
  );
});

route("/api/notes/capture")(async (h) => {
  const body = await h.body();
  const [ok, info] = notes.captureFromChat(body);
  if (!ok) {
    return jsonResponse({ ok: false, error: info }, 400, h.req);
  }
  return jsonResponse(
    { ...(info as Record<string, unknown>), ok: true, tree: notes.listTree(), graph: notes.graph() },
    200,
    h.req,
  );
});

route("/api/notes/captures")(async (h) => {
  const body = await h.body();
  return jsonResponse(
    { ok: true, items: notes.listChatCaptures(body["session_id"]) },
    200,
    h.req,
  );
});
