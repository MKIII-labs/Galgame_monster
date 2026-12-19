/**
 * 统一批注存储（SQLite）里与笔记相关的迁移：对齐 app/anno.py 的
 * norm_key / doc_type_of / remap_note_keys / drop_note_keys。
 *
 * 说明：旧版 `data/notes/.annotations/*.json` 的导入（migrate_legacy）尚未移植；
 * 迁移期 Python 进程已经导入过并留下 `.migrated_sqlite` 标记，切全量前补上即可。
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { DATA_DIR } from "@gm/shared";
import { getDb, initDb } from "./db.ts";
import { tagList } from "./tags.ts";

const DB_FILE = resolve(DATA_DIR, "assistant.db");

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif", ".ico"]);
const CODE_EXT = new Set([
  ".py", ".js", ".mjs", ".ts", ".tsx", ".jsx", ".java", ".c", ".h", ".cpp", ".hpp",
  ".cs", ".go", ".rs", ".rb", ".php", ".sh", ".bat", ".ps1", ".sql", ".lua",
  ".kt", ".swift", ".css", ".html", ".htm", ".xml", ".json", ".yaml", ".yml",
  ".toml", ".ini", ".conf",
]);

export function normKey(path: unknown): string {
  let p = String(path ?? "").trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  return p.replace(/^\/+/, "").slice(0, 500);
}

function docTypeOf(docKey: unknown): string {
  const key = String(docKey ?? "");
  if (key.startsWith("notes:")) return "md";
  const dot = key.lastIndexOf(".");
  const ext = dot >= 0 ? key.slice(dot).toLowerCase() : "";
  if (ext === ".pdf") return "pdf";
  if (ext === ".md" || ext === ".markdown") return "md";
  if (ext === ".tex") return "tex";
  if (IMAGE_EXT.has(ext)) return "image";
  if (ext === ".docx") return "docx";
  if (ext === ".pptx") return "pptx";
  if (CODE_EXT.has(ext)) return "code";
  return "text";
}

function noteKeyMatch(key: string, base: string, isDir: boolean): boolean {
  if (key === base) return true;
  return Boolean(isDir && key.startsWith(base + "/"));
}

function withDb<T>(fn: (db: Database) => T): T | null {
  if (!existsSync(DB_FILE)) return null;
  const db = new Database(DB_FILE, { readwrite: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** 笔记改名 / 移动后迁移批注与文献条目：notes:<old> → notes:<new>。 */
export function remapNoteKeys(oldRelIn: unknown, newRelIn: unknown, isDir = false): number {
  const oldRel = normKey(oldRelIn);
  const newRel = normKey(newRelIn);
  const oldBase = "notes:" + oldRel;
  const newBase = "notes:" + newRel;
  if (!oldRel || !newRel || oldBase === newBase) return 0;
  try {
    const changed = withDb((db) => {
      let n = 0;
      const target = (key: string): string => {
        if (key === oldBase) return newBase;
        if (isDir && key.startsWith(oldBase + "/")) return newBase + key.slice(oldBase.length);
        return "";
      };
      const tx = db.transaction(() => {
        const rows = db.query(
          "SELECT id, doc_key FROM annotations WHERE doc_key LIKE 'notes:%'",
        ).all() as Array<{ id: string; doc_key: string }>;
        const upd = db.prepare("UPDATE annotations SET doc_key=?, doc_type=? WHERE id=?");
        for (const r of rows) {
          const nk = target(String(r.doc_key ?? ""));
          if (!nk) continue;
          upd.run(nk, docTypeOf(nk), r.id);
          n++;
        }
        const docs = db.query(
          "SELECT doc_key FROM documents WHERE doc_key LIKE 'notes:%'",
        ).all() as Array<{ doc_key: string }>;
        for (const r of docs) {
          const key = String(r.doc_key ?? "");
          const nk = target(key);
          if (!nk) continue;
          const exists = db.query("SELECT 1 FROM documents WHERE doc_key=?").get(nk);
          if (exists) db.run("DELETE FROM documents WHERE doc_key=?", [key]);
          else db.run("UPDATE documents SET doc_key=? WHERE doc_key=?", [nk, key]);
          n++;
        }
      });
      tx();
      return n;
    });
    return changed ?? 0;
  } catch (err) {
    console.log(`[批注] 迁移失败：${(err as Error).message}`);
    return 0;
  }
}

/** 删除笔记 / 文件夹：清掉 notes:<rel> 的批注与文献条目，避免留下孤儿。 */
export function dropNoteKeys(relIn: unknown, isDir = false): number {
  const rel = normKey(relIn);
  const base = "notes:" + rel;
  if (!rel) return 0;
  try {
    const changed = withDb((db) => {
      let n = 0;
      const tx = db.transaction(() => {
        const rows = db.query(
          "SELECT id, doc_key FROM annotations WHERE doc_key LIKE 'notes:%'",
        ).all() as Array<{ id: string; doc_key: string }>;
        const del = db.prepare("DELETE FROM annotations WHERE id=?");
        for (const r of rows) {
          if (!noteKeyMatch(String(r.doc_key ?? ""), base, isDir)) continue;
          del.run(r.id);
          n++;
        }
        const docs = db.query(
          "SELECT doc_key FROM documents WHERE doc_key LIKE 'notes:%'",
        ).all() as Array<{ doc_key: string }>;
        for (const r of docs) {
          const key = String(r.doc_key ?? "");
          if (!noteKeyMatch(key, base, isDir)) continue;
          db.run("DELETE FROM documents WHERE doc_key=?", [key]);
          n++;
        }
      });
      tx();
      return n;
    });
    return changed ?? 0;
  } catch (err) {
    console.log(`[批注] 清理失败：${(err as Error).message}`);
    return 0;
  }
}

// ---------------- 批注 / 文献条目 ----------------

type Dict = Record<string, unknown>;

const ANNO_COLORS = new Set(["yellow", "green", "blue", "pink", "purple"]);
const ANNO_KINDS = new Set(["highlight", "note", "excerpt", "qa"]);

const ANCHOR_KEYS = [
  "block_id", "page", "side", "line_start", "line_end",
  "col_start", "col_end", "nth", "rects",
];

function parseJson<T>(raw: unknown, fallback: T): T {
  try {
    const v = JSON.parse(String(raw ?? ""));
    if (Array.isArray(fallback)) return (Array.isArray(v) ? v : fallback) as T;
    if (fallback && typeof fallback === "object") {
      return v && typeof v === "object" && !Array.isArray(v) ? (v as T) : fallback;
    }
    return (v as T) ?? fallback;
  } catch {
    return fallback;
  }
}

function annoRow(r: Dict): Dict {
  const d: Dict = { ...r };
  d["anchor"] = parseJson(d["anchor"], {});
  d["tags"] = tagList(parseJson(d["tags"], []), 12, 40);
  d["citation"] = parseJson(d["citation"], {});
  const anchor = d["anchor"] as Dict;
  for (const k of ANCHOR_KEYS) {
    if (k in anchor) d[k] = anchor[k];
  }
  return d;
}

function dbHandle(): Database {
  initDb();
  return getDb();
}

/** 列批注（可按文档 / 关键词 / 类型 / 标签过滤）。 */
export function listAnnotations(
  docKey: unknown = null,
  opts: { q?: unknown; kind?: unknown; tag?: unknown; limit?: unknown } = {},
): Dict[] {
  const db = dbHandle();
  const where: string[] = [];
  const params: unknown[] = [];
  if (docKey) {
    where.push("doc_key=?");
    params.push(normKey(docKey));
  }
  const kind = String(opts.kind ?? "");
  if (kind && ANNO_KINDS.has(kind)) {
    where.push("kind=?");
    params.push(kind);
  }
  const tag = String(opts.tag ?? "");
  if (tag) {
    where.push("tags LIKE ?");
    params.push('%"' + tag.replace(/"/g, "") + '"%');
  }
  const q = String(opts.q ?? "").trim();
  if (q) {
    const like = "%" + q + "%";
    where.push("(quote LIKE ? OR comment LIKE ? OR question LIKE ? OR answer LIKE ? OR tags LIKE ?)");
    params.push(like, like, like, like, like);
  }
  let sql = "SELECT * FROM annotations";
  if (where.length) sql += " WHERE " + where.join(" AND ");
  sql += " ORDER BY created_at ASC LIMIT ?";
  const limit = Number(opts.limit ?? 500);
  params.push(Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 500, 5000)));
  const rows = db.query(sql).all(...(params as never[])) as Dict[];
  return rows.map(annoRow);
}

function parseAnnoTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const v = JSON.parse(String(raw ?? "[]")) as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** 文档批注（阅读器 / IDE 通用扁平结构）。 */
export function docAnnoShape(row: Dict): Dict {
  let anchor: Dict = {};
  try {
    const v = JSON.parse(String(row["anchor"] ?? "{}")) as unknown;
    anchor = v && typeof v === "object" && !Array.isArray(v) ? v as Dict : {};
  } catch {
    anchor = {};
  }
  return {
    id: row["id"],
    block_id: row["block_id"] ?? anchor["block_id"] ?? "",
    page: Number(row["page"] ?? anchor["page"] ?? 0) || 0,
    side: row["side"] ?? anchor["side"] ?? "src",
    quote: row["quote"] ?? "",
    question: row["question"] ?? "",
    answer: row["answer"] ?? "",
    comment: row["comment"] ?? "",
    kind: row["kind"] ?? "note",
    color: row["color"] ?? "yellow",
    tags: parseAnnoTags(row["tags"]),
    created: row["created_at"],
    updated: row["updated_at"],
  };
}

/** 文档批注列表（阅读器 / IDE 通用扁平结构）。 */
export function listDocAnnotations(docKey: unknown): Dict[] {
  return listAnnotations(docKey).map(docAnnoShape);
}

/** 按类型统计某个文档的批注数。 */
export function annoCounts(docKey: unknown): Dict {
  const rows = dbHandle().query(
    "SELECT kind, COUNT(*) AS n FROM annotations WHERE doc_key=? GROUP BY kind",
  ).all(normKey(docKey)) as Dict[];
  const out: Dict = { total: 0, highlight: 0, note: 0, qa: 0, excerpt: 0 };
  for (const r of rows) {
    const k = String(r["kind"] || "note");
    const n = Number(r["n"]) || 0;
    out[k] = n;
    out["total"] = Number(out["total"]) + n;
  }
  return out;
}

/** 新建或更新一条批注；返回 id，参数不合法返回 null。 */
export function saveAnnotation(infoIn: unknown): string | null {
  const info = infoIn && typeof infoIn === "object" && !Array.isArray(infoIn)
    ? (infoIn as Dict) : {};
  const docKey = normKey(info["doc_key"] || info["path"]);
  if (!docKey) return null;
  const quote = String(info["quote"] ?? "").trim().slice(0, 4000);
  const comment = String(info["comment"] ?? "").trim().slice(0, 8000);
  const answer = String(info["answer"] ?? "").trim().slice(0, 12000);
  const question = String(info["question"] ?? "").trim().slice(0, 1000);
  if (!(quote || comment || answer || question)) return null;
  let kind = String(info["kind"] || "note");
  if (!ANNO_KINDS.has(kind)) kind = "note";
  let color = String(info["color"] || "yellow");
  if (!ANNO_COLORS.has(color)) color = "yellow";
  let anchor = info["anchor"];
  if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) {
    anchor = {};
    for (const k of ANCHOR_KEYS) {
      if (info[k] !== null && info[k] !== undefined) (anchor as Dict)[k] = info[k];
    }
  }
  const tags = tagList(info["tags"], 12, 40);
  const citation = info["citation"] && typeof info["citation"] === "object"
    && !Array.isArray(info["citation"]) ? info["citation"] : {};
  const now = Date.now() / 1000;
  const db = dbHandle();
  const aid = String(info["id"] ?? "").trim();
  const exists = aid
    ? db.query("SELECT 1 FROM annotations WHERE id=?").get(aid)
    : null;
  if (aid && exists) {
    db.query(
      "UPDATE annotations SET kind=?, anchor=?, quote=?, prefix=?, suffix=?, "
      + "color=?, tags=?, comment=?, question=?, answer=?, source=?, citation=?, "
      + "updated_at=? WHERE id=?",
    ).run(
      kind, JSON.stringify(anchor), quote,
      String(info["prefix"] ?? "").slice(0, 200), String(info["suffix"] ?? "").slice(0, 200),
      color, JSON.stringify(tags), comment, question, answer,
      info["source"] === "ai" ? "ai" : "user", JSON.stringify(citation), now, aid,
    );
    return aid;
  }
  const id = "a_" + randomBytes(6).toString("hex");
  let created = Number(info["created"] ?? 0) || now;
  if (!Number.isFinite(created)) created = now;
  db.query(
    "INSERT INTO annotations (id, doc_key, doc_type, kind, anchor, quote, prefix, "
    + "suffix, color, tags, comment, question, answer, source, citation, created_at, "
    + "updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    id, docKey, docTypeOf(docKey), kind, JSON.stringify(anchor), quote,
    String(info["prefix"] ?? "").slice(0, 200), String(info["suffix"] ?? "").slice(0, 200),
    color, JSON.stringify(tags), comment, question, answer,
    info["source"] === "ai" ? "ai" : "user", JSON.stringify(citation), created, now,
  );
  return id;
}

export function deleteAnnotation(aid: unknown): boolean {
  dbHandle().query("DELETE FROM annotations WHERE id=?").run(String(aid ?? ""));
  return true;
}

/** 文献条目（标题 / 作者 / 年份 / 出处…）。 */
export function getDocument(docKey: unknown): Dict | null {
  const row = dbHandle().query("SELECT * FROM documents WHERE doc_key=?")
    .get(normKey(docKey)) as Dict | null;
  if (!row) return null;
  const d: Dict = { ...row };
  d["authors"] = parseJson(d["authors"], []);
  d["tags"] = tagList(parseJson(d["tags"], []));
  d["extra"] = parseJson(d["extra"], {});
  return d;
}

export function saveDocument(docKey: unknown, infoIn: unknown): Dict | null {
  const key = normKey(docKey);
  if (!key) return null;
  const info = infoIn && typeof infoIn === "object" && !Array.isArray(infoIn)
    ? (infoIn as Dict) : {};
  const old = getDocument(key) ?? {};
  const now = Date.now() / 1000;
  let authors = info["authors"] ?? old["authors"] ?? [];
  if (typeof authors === "string") {
    authors = authors.replace(/；/g, ";").split(";").map((x) => x.trim()).filter(Boolean);
  }
  const tags = tagList(info["tags"] ?? old["tags"] ?? []);
  let year = Number.parseInt(String(info["year"] ?? old["year"] ?? 0), 10);
  if (!Number.isFinite(year)) year = 0;
  const extra = info["extra"] ?? old["extra"] ?? {};
  dbHandle().query(
    "INSERT INTO documents (doc_key, title, authors, year, venue, doi, abstract, "
    + "tags, status, extra, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) "
    + "ON CONFLICT(doc_key) DO UPDATE SET title=excluded.title, authors=excluded.authors, "
    + "year=excluded.year, venue=excluded.venue, doi=excluded.doi, "
    + "abstract=excluded.abstract, tags=excluded.tags, status=excluded.status, "
    + "extra=excluded.extra, updated_at=excluded.updated_at",
  ).run(
    key,
    String(info["title"] ?? old["title"] ?? "").slice(0, 400),
    JSON.stringify(authors), year,
    String(info["venue"] ?? old["venue"] ?? "").slice(0, 200),
    String(info["doi"] ?? old["doi"] ?? "").slice(0, 200),
    String(info["abstract"] ?? old["abstract"] ?? "").slice(0, 4000),
    JSON.stringify(tags.slice(0, 20)),
    String(info["status"] ?? old["status"] ?? "unread").slice(0, 20),
    JSON.stringify(extra).slice(0, 8000),
    Number(old["created_at"]) || now, now,
  );
  return getDocument(key);
}
