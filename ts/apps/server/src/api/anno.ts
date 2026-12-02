/**
 * 统一批注 API：对齐 app/api/anno.py 的 list / save / delete / export / excerpt，
 * 以及文献条目 doc/get、doc/save。
 *
 * 会话必须存在（与 Python 的 _guard 一致）；批注按文档主键归类。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  annoCounts, deleteAnnotation, getDocument, listAnnotations, normKey, saveAnnotation,
  saveDocument,
} from "../domain/anno.ts";
import { cleanName, createNote, readNote, writeNote } from "../domain/notes.ts";
import { findSession, loadSessions } from "../domain/sessions.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function guard(body: Dict): Response | null {
  const s = findSession(loadSessions(false), str(body["session_id"]));
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404);
  return null;
}

function citeLine(metaIn: unknown, page = 0): string {
  const meta = (metaIn && typeof metaIn === "object" ? metaIn : {}) as Dict;
  const authors = meta["authors"] ?? [];
  let who = "";
  if (Array.isArray(authors)) {
    who = authors.slice(0, 6).map((a) => String(a)).join(", ");
    if (authors.length > 6) who += " et al.";
  } else {
    who = str(authors);
  }
  const year = meta["year"] || "";
  const title = str(meta["title"]).trim();
  const venue = str(meta["venue"]).trim();
  const bits: string[] = [];
  if (who) bits.push(who);
  if (year) bits.push(`(${year})`);
  const head = bits.join(" ");
  const tail = [title, venue].filter(Boolean).join(". ");
  let line = [head, tail].filter(Boolean).join(". ");
  if (page) line += `, p.${page}`;
  return line.trim() || "(未命名文献)";
}

function mdEscape(s: unknown): string {
  return str(s).replace(/\r\n/g, "\n").trim();
}

route("/api/anno/list")(async (h) => {
  const body = await h.body();
  const denied = guard(body);
  if (denied) return denied;
  const items = listAnnotations(body["path"], {
    q: body["q"], kind: body["kind"], tag: body["tag"],
  });
  const out: Dict = { ok: true, items };
  if (body["path"]) out["counts"] = annoCounts(body["path"]);
  return jsonResponse(out, 200, h.req);
});

route("/api/anno/save")(async (h) => {
  const body = await h.body();
  const denied = guard(body);
  if (denied) return denied;
  const info: Dict = { ...body };
  if (info["doc_key"] === undefined) info["doc_key"] = body["path"];
  const aid = saveAnnotation(info);
  if (!aid) return jsonResponse({ ok: false, error: "批注内容不能为空" }, 400, h.req);
  const docKey = info["doc_key"];
  return jsonResponse({
    ok: true, id: aid,
    items: listAnnotations(docKey), counts: annoCounts(docKey),
  }, 200, h.req);
});

route("/api/anno/delete")(async (h) => {
  const body = await h.body();
  const denied = guard(body);
  if (denied) return denied;
  deleteAnnotation(str(body["id"]));
  const out: Dict = { ok: true };
  if (body["path"]) {
    out["items"] = listAnnotations(body["path"]);
    out["counts"] = annoCounts(body["path"]);
  }
  return jsonResponse(out, 200, h.req);
});

route("/api/anno/export")(async (h) => {
  const body = await h.body();
  const denied = guard(body);
  if (denied) return denied;
  const fmt = str(body["format"] || "md").toLowerCase();
  const path = body["path"];
  const items = listAnnotations(path);
  const doc = path ? getDocument(path) : null;
  if (fmt === "bibtex") {
    let key = str(path || "ref").replace(/\\/g, "/").split("/").pop() ?? "ref";
    const dot = key.lastIndexOf(".");
    if (dot >= 0) key = key.slice(0, dot);
    key = key.split("").filter((c) => /[A-Za-z0-9_-]/.test(c)).join("") || "ref";
    const meta = doc ?? {};
    const authors = meta["authors"] ?? [];
    const author = Array.isArray(authors)
      ? authors.map((a) => String(a)).join(" and ")
      : str(authors);
    const lines = [`@misc{${key},`];
    if (author) lines.push(`  author = {${author}},`);
    if (meta["title"]) lines.push(`  title = {${String(meta["title"])}},`);
    if (meta["year"]) lines.push(`  year = {${String(meta["year"])}},`);
    if (meta["venue"]) lines.push(`  howpublished = {${String(meta["venue"])}},`);
    if (meta["doi"]) lines.push(`  doi = {${String(meta["doi"])}},`);
    lines.push("}");
    return jsonResponse({
      ok: true, format: "bibtex", text: lines.join("\n"), name: key + ".bib",
    }, 200, h.req);
  }
  const title = (doc ?? {})["title"]
    || (str(path || "批注").replace(/\\/g, "/").split("/").pop() || "批注");
  const out = [`# ${String(title)}`, ""];
  if (doc) {
    out.push("> " + citeLine(doc));
    out.push("");
  }
  for (const it of items) {
    let head = `- [${str(it["kind"] || "note")}]`;
    if (it["page"]) head += ` p.${String(it["page"])}`;
    if (Array.isArray(it["tags"]) && (it["tags"] as unknown[]).length) {
      head += " · " + (it["tags"] as unknown[]).map((t) => "#" + String(t)).join(", ");
    }
    out.push(head);
    if (it["quote"]) {
      out.push("  > " + mdEscape(it["quote"]).replace(/\n/g, "\n  > "));
    }
    if (it["comment"]) out.push("  " + mdEscape(it["comment"]).replace(/\n/g, "\n  "));
    if (it["question"]) out.push("  **Q：** " + mdEscape(it["question"]));
    if (it["answer"]) {
      out.push("  **A：** " + mdEscape(it["answer"]).replace(/\n/g, "\n  "));
    }
    out.push("");
  }
  const name = String(title).split("").filter((c) => !'\\/:*?"<>|'.includes(c))
    .join("").slice(0, 60) + "-批注.md";
  return jsonResponse({ ok: true, format: "md", text: out.join("\n"), name }, 200, h.req);
});

/** 把选中段落摘录进笔记库，并留一条 excerpt 批注（带页码与引用）。 */
route("/api/anno/excerpt")(async (h) => {
  const body = await h.body();
  const denied = guard(body);
  if (denied) return denied;
  const docKey = normKey(body["path"]);
  const quote = str(body["quote"]).trim();
  if (!docKey || !quote) {
    return jsonResponse({ ok: false, error: "没有可摘录的内容" }, 400, h.req);
  }
  const comment = str(body["comment"]).trim();
  let page = Number.parseInt(str(body["page"] || "0"), 10);
  if (!Number.isFinite(page)) page = 0;
  const doc = getDocument(docKey) ?? {};
  const base = str(doc["title"] || str(docKey).replace(/\\/g, "/").split("/").pop() || "")
    .split(".")[0].slice(0, 80);
  let noteRel = "文献摘录/" + (cleanName(base) || "未命名") + ".md";
  let content = readNote(noteRel);
  if (content === null) {
    const [ok, created] = createNote(noteRel);
    if (ok) noteRel = created;
    content = "";
  }
  let head = "";
  if (!(content || "").trim()) {
    head = `# ${str(doc["title"] || base)}\n\n- 来源：\`${docKey}\`\n- 引用：${citeLine(doc, 0)}\n`;
  }
  const d = new Date();
  const p = (x: number): string => String(x).padStart(2, "0");
  const today = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const block = `\n## p.${page || "?"} · ${today}\n\n> ${quote.replace(/\n/g, "\n> ")}\n\n${comment}\n`;
  if (!writeNote(noteRel, (content || "") + head + block)) {
    return jsonResponse({ ok: false, error: "写入笔记失败" }, 400, h.req);
  }
  const aid = saveAnnotation({
    doc_key: docKey, kind: "excerpt",
    anchor: {
      page, block_id: str(body["block_id"]),
      side: body["side"] === "dst" ? "dst" : "src",
    },
    quote, comment,
    citation: {
      page, title: str(doc["title"]), authors: doc["authors"] ?? [],
      year: doc["year"] || 0,
    },
  });
  return jsonResponse({
    ok: true, id: aid, note: noteRel,
    items: listAnnotations(docKey), counts: annoCounts(docKey),
  }, 200, h.req);
});

route("/api/doc/get")(async (h) => {
  const body = await h.body();
  const denied = guard(body);
  if (denied) return denied;
  return jsonResponse({ ok: true, doc: getDocument(body["path"]) }, 200, h.req);
});

route("/api/doc/save")(async (h) => {
  const body = await h.body();
  const denied = guard(body);
  if (denied) return denied;
  const doc = saveDocument(body["path"], body);
  if (!doc) return jsonResponse({ ok: false, error: "路径为空" }, 400, h.req);
  return jsonResponse({ ok: true, doc }, 200, h.req);
});
