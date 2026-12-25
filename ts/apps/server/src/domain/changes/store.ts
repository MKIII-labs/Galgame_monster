/**
 * 统一变更 / 快照存储（Phase 1A）。
 *
 * - 元数据放主 SQLite（assistant.db，随现有备份/恢复）；
 * - 写前/写后快照内容按 sha256 内容寻址放 `<db同级>/changes/blobs/<aa>/<sha256>`；
 * - ChangeSet/ChangeFile 记录一次写操作；token 唯一，支持从旧 `data/undo/*.json` 幂等导入；
 * - 现有 `undoStore` 继续是写路径主栈，本模块在 `registerUndo` 里**双写**（失败不影响旧功能）；
 * - 提供查询、状态联动、保留期裁剪与 blob GC；不改变任何旧 API 响应。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { databaseFile, getDb } from "../db.ts";
import { analyzeBuffers, diffCacheClear, languageOf } from "./diffService.ts";

type Dict = Record<string, unknown>;
export type ChangeStatus = "pending" | "accepted" | "rejected" | "expired" | "partial";
export type ChangeOpKind = "add" | "modify" | "delete" | "rename" | "copy" | "mkdir" | "rmdir" | "dir_delete";
interface StoreUndoOp {
  kind: string;
  path?: string;
  src?: string;
  dst?: string;
  existed?: boolean;
  data?: Buffer;
  after?: Buffer;
  after_existed?: boolean;
  after_partial?: boolean;
  data_missing?: boolean;
  after_missing?: boolean;
}
export interface ChangeFileRow {
  id: string;
  change_id: string;
  seq: number;
  rel_path: string;
  old_path: string | null;
  op: ChangeOpKind;
  before_ref: string | null;
  after_ref: string | null;
  adds: number;
  dels: number;
  binary: boolean;
  encoding: string;
  eol: string;
  truncated: boolean;
  conflict: string;
  meta: Dict;
}
export interface ChangeSetRow {
  id: string;
  sid: string;
  token: string | null;
  turn: number | null;
  tool_call_id: string;
  actor: string;
  tool: string;
  label: string;
  created_at: number;
  status: ChangeStatus;
  version: number;
  meta: Dict;
  files: ChangeFileRow[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS changesets (
  id TEXT PRIMARY KEY,
  sid TEXT NOT NULL,
  token TEXT UNIQUE,
  turn INTEGER,
  tool_call_id TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'agent',
  tool TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  version INTEGER NOT NULL DEFAULT 1,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_changesets_sid ON changesets(sid, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_changesets_status ON changesets(sid, status, created_at DESC);

CREATE TABLE IF NOT EXISTS changefiles (
  id TEXT PRIMARY KEY,
  change_id TEXT NOT NULL REFERENCES changesets(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  rel_path TEXT NOT NULL,
  old_path TEXT,
  op TEXT NOT NULL,
  before_ref TEXT,
  after_ref TEXT,
  adds INTEGER NOT NULL DEFAULT 0,
  dels INTEGER NOT NULL DEFAULT 0,
  binary INTEGER NOT NULL DEFAULT 0,
  encoding TEXT NOT NULL DEFAULT '',
  eol TEXT NOT NULL DEFAULT '',
  truncated INTEGER NOT NULL DEFAULT 0,
  conflict TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_changefiles_change ON changefiles(change_id, seq);

CREATE TABLE IF NOT EXISTS hunk_dispositions (
  change_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  hunk_index INTEGER NOT NULL,
  action TEXT NOT NULL,
  at REAL NOT NULL,
  hunk_key TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (change_id, file_id, hunk_index)
);
CREATE TABLE IF NOT EXISTS review_ops (
  op_id TEXT PRIMARY KEY,
  sid TEXT NOT NULL,
  kind TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT '{}',
  at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS change_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
`;
let readyConn: unknown = null;
const legacyDone = new Set<string>();
/** 回滚开关：GM_CHANGE_STORE_V2=0 时关闭双写与旧数据导入，旧 undo 为唯一源。 */
export function changeStoreV2Enabled(): boolean {
  return String(process.env.GM_CHANGE_STORE_V2 ?? "").trim() !== "0";
}
function db() {
  // 只需要变更表：不调用 initDb()（避免无关基础 schema 的初始化耦合）
  const conn = getDb();
  if (readyConn !== conn) {
    conn.exec(SCHEMA);
    // Phase 1 早期建的表没有 hunk_key：就地补列（幂等）
    try {
      const cols = conn.query("PRAGMA table_info(hunk_dispositions)").all() as Dict[];
      if (!cols.some((c) => String(c["name"] ?? "") === "hunk_key")) {
        conn.exec("ALTER TABLE hunk_dispositions ADD COLUMN hunk_key TEXT NOT NULL DEFAULT ''");
      }
    } catch { /* ignore */ }
    conn.query("INSERT OR IGNORE INTO change_meta(key, value) VALUES('schema_version', '1')").run();
    readyConn = conn;
    legacyDone.clear();
  }
  return conn;
}
function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}
function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}
function newId(prefix: string): string {
  return prefix + randomBytes(8).toString("hex");
}
export function changesBlobDir(): string {
  return resolve(dirname(databaseFile()), "changes", "blobs");
}
function blobPath(hash: string): string {
  return resolve(changesBlobDir(), hash.slice(0, 2), hash);
}
function putBlob(buf: Buffer): string {
  const hash = sha256(buf);
  const p = blobPath(hash);
  if (!existsSync(p)) {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, buf);
    try {
      renameSync(tmp, p);
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      if (!existsSync(p)) throw new Error("blob 写入失败");
    }
  }
  return hash;
}
/** 读取内容寻址快照；hash 非法或缺失返回 null（绝不返回空 Buffer 冒充）。 */
export function getBlob(hash: unknown): Buffer | null {
  const h = String(hash ?? "");
  if (!/^[0-9a-f]{64}$/.test(h)) return null;
  try {
    return readFileSync(blobPath(h));
  } catch {
    return null;
  }
}
function normRel(root: string, abs: string): string {
  const r = String(root ?? "").trim();
  if (r && abs) {
    try {
      const rel = relative(resolve(r), resolve(abs));
      if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !/^[A-Za-z]:/.test(rel)) {
        return rel.replace(/\\/g, "/");
      }
    } catch { /* ignore */ }
  }
  return String(abs ?? "").replace(/\\/g, "/");
}
function safeRead(p: string): Buffer | null {
  try {
    if (!existsSync(p) || !statSync(p).isFile()) return null;
    return readFileSync(p);
  } catch {
    return null;
  }
}
function publicMeta(meta: Dict): Dict {
  const out: Dict = {};
  for (const [k, v] of Object.entries(meta ?? {})) {
    if (k.startsWith("_") || k === "undo_token") continue;
    out[k] = v;
  }
  return out;
}
function parseMeta(raw: unknown): Dict {
  try {
    const v = JSON.parse(String(raw ?? "{}"));
    return v && typeof v === "object" && !Array.isArray(v) ? v as Dict : {};
  } catch {
    return {};
  }
}

function buildFileRow(changeId: string, seq: number, op: StoreUndoOp, root: string): ChangeFileRow | null {
  const id = newId("cf_");
  if (op.kind === "restore") {
    const abs = String(op.path ?? "");
    if (!abs) return null;
    const existed = Boolean(op.existed);
    const afterKnown = op.after_existed !== undefined || op.after !== undefined || op.after_missing;
    const afterExisted = op.after_missing ? false : Boolean(op.after_existed);
    const beforeRaw = existed ? (op.data_missing ? null : op.data ?? Buffer.alloc(0)) : null;
    if (existed && beforeRaw === null) return null; // 原始快照缺失：不导入成空内容
    const afterRaw = afterKnown ? (afterExisted ? op.after ?? Buffer.alloc(0) : null) : null;
    if (afterKnown && afterExisted && afterRaw === null) return null;
    const beforeRef = beforeRaw !== null ? putBlob(beforeRaw) : null;
    const afterRef = afterRaw !== null ? putBlob(afterRaw) : null;
    const kind: ChangeOpKind = !existed && afterKnown && afterExisted ? "add"
      : (existed && afterKnown && !afterExisted ? "delete" : "modify");
    const st = analyzeBuffers(beforeRaw, afterRaw);
    const truncated = Boolean(op.after_partial) || st.truncated;
    const meta: Dict = { _abs_path: abs };
    if (op.after_partial) meta["after_partial"] = true;
    if (!afterKnown) meta["after_unknown"] = true;
    return {
      id, change_id: changeId, seq, rel_path: normRel(root, abs), old_path: null, op: kind,
      before_ref: beforeRef, after_ref: afterRef, adds: st.adds, dels: st.dels,
      binary: st.binary, encoding: st.encoding, eol: "", truncated, conflict: "", meta,
    };
  }
  if (op.kind === "move_back") {
    const src = String(op.src ?? "");
    const dst = String(op.dst ?? "");
    if (!src || !dst) return null;
    const cur = safeRead(dst);
    const hash = cur ? putBlob(cur) : null;
    return {
      id, change_id: changeId, seq, rel_path: normRel(root, dst), old_path: normRel(root, src),
      op: "rename", before_ref: hash, after_ref: hash, adds: 0, dels: 0,
      binary: false, encoding: "", eol: "", truncated: false, conflict: "",
      meta: { _abs_path: dst, _rename_src: src },
    };
  }
  const abs = String(op.path ?? "");
  if (!abs) return null;
  const kind: ChangeOpKind = op.kind === "rmdir" ? "rmdir" : "mkdir";
  return {
    id, change_id: changeId, seq, rel_path: normRel(root, abs), old_path: null, op: kind,
    before_ref: null, after_ref: null, adds: 0, dels: 0, binary: false, encoding: "",
    eol: "", truncated: false, conflict: "", meta: { _abs_path: abs, dir: true },
  };
}

function insertChangeSet(sid: string, token: string, ops: StoreUndoOp[], label: string,
  root: string, status: ChangeStatus = "pending", createdAt?: number, metaExtra: Dict = {}): string | null {
  const key = String(sid ?? "").trim();
  const tok = String(token ?? "").trim();
  if (!key || !tok) return null;
  const conn = db();
  const existing = conn.query("SELECT id FROM changesets WHERE token=?").get(tok) as { id?: string } | null;
  if (existing?.id) return existing.id;
  const changeId = newId("chg_");
  const files: ChangeFileRow[] = [];
  const list = Array.isArray(ops) ? ops : [];
  for (let i = 0; i < list.length; i += 1) {
    const f = buildFileRow(changeId, i, list[i], root);
    if (f) files.push(f);
  }
  if (!files.length) return null;
  const now = Number.isFinite(Number(createdAt)) && Number(createdAt) > 0 ? Number(createdAt) : Date.now() / 1000;
  const csMeta: Dict = { undo_token: tok, source: "undo", ...metaExtra };
  // Phase 3：允许写路径把来源写进列（面向审阅筛选/观测）；下划线键不进公开 meta。
  const actorRaw = String(metaExtra["_actor"] ?? "agent").trim();
  const toolRaw = String(metaExtra["_tool"] ?? "").trim();
  const turnRaw = Number(metaExtra["_turn"]);
  const actor = actorRaw ? actorRaw.slice(0, 40) : "agent";
  const tool = toolRaw.slice(0, 80);
  const turn = Number.isFinite(turnRaw) && turnRaw > 0 ? Math.trunc(turnRaw) : null;
  try {
    const tx = conn.transaction(() => {
      conn.query(`INSERT INTO changesets
        (id, sid, token, turn, tool_call_id, actor, tool, label, created_at, status, version, meta)
        VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, 1, ?)`).run(
        changeId, key, tok, turn, actor, tool, String(label ?? "").slice(0, 200), now, status, JSON.stringify(csMeta),
      );
      const ins = conn.prepare(`INSERT INTO changefiles
        (id, change_id, seq, rel_path, old_path, op, before_ref, after_ref, adds, dels, binary, encoding, eol, truncated, conflict, meta)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const f of files) {
        ins.run(
          f.id, f.change_id, f.seq, f.rel_path, f.old_path, f.op, f.before_ref, f.after_ref,
          f.adds, f.dels, f.binary ? 1 : 0, f.encoding, f.eol, f.truncated ? 1 : 0, f.conflict, JSON.stringify(f.meta),
        );
      }
    });
    tx();
  } catch (e) {
    console.log(`[changes] 写入失败 sid=${key}: ${(e as Error).message}`);
    return null;
  }
  try { pruneSessionChanges(key); } catch { /* ignore */ }
  return changeId;
}

/** 双写入口：`undoStore.registerUndo` 成功后调用（失败不抛，不阻断旧写路径）。 */
export function recordUndoChange(sid: string, token: string, ops: StoreUndoOp[], label: string,
  root = "", metaExtra: Dict = {}): string | null {
  try {
    return insertChangeSet(sid, token, ops, label, root, "pending", undefined, metaExtra);
  } catch (e) {
    console.log(`[changes] 记录失败 sid=${sid}: ${(e as Error).message}`);
    return null;
  }
}

/** 撤销 / 重做 / 接纳后同步 ChangeSet 状态（无对应记录时安静忽略）。 */
export function markUndoStatus(sid: string, token: string, status: ChangeStatus): boolean {
  try {
    const conn = db();
    const row = conn.query("SELECT id FROM changesets WHERE sid=? AND token=?").get(sid, token) as { id?: string } | null;
    if (!row?.id) return false;
    conn.query("UPDATE changesets SET status=?, version=version+1 WHERE id=?").run(status, row.id);
    diffCacheClear(`chg:${row.id}:`);
    return true;
  } catch {
    return false;
  }
}

function decodeLegacyField(raw: Dict, key: string, flag: string, sidKey: string): { ok: boolean; buf: Buffer | null } {
  if (!(key in raw)) return { ok: true, buf: null };
  const v = raw[key];
  if (v === null || v === undefined) return { ok: true, buf: null };
  if (v && typeof v === "object" && typeof (v as Dict)["$blob"] === "string") {
    const hash = String((v as Dict)["$blob"]);
    try {
      const b = readFileSync(resolve(String(DATA_DIR), "undo", "blobs", sidKey, hash));
      return { ok: true, buf: b };
    } catch {
      return { ok: false, buf: null };
    }
  }
  if (raw[flag]) {
    try {
      return { ok: true, buf: Buffer.from(String(v), "base64") };
    } catch {
      return { ok: false, buf: null };
    }
  }
  return { ok: true, buf: null };
}
function decodeLegacyOps(rawOps: unknown, sidKey: string): StoreUndoOp[] | null {
  if (!Array.isArray(rawOps)) return null;
  const out: StoreUndoOp[] = [];
  for (const x of rawOps) {
    if (!x || typeof x !== "object") return null;
    const r = x as Dict;
    const kind = String(r["kind"] ?? "");
    if (kind === "restore") {
      const d = decodeLegacyField(r, "data", "_b64", sidKey);
      if (!d.ok) return null;
      const a = decodeLegacyField(r, "after", "_after_b64", sidKey);
      if (!a.ok) return null;
      const op: StoreUndoOp = {
        kind: "restore", path: String(r["path"] ?? ""), existed: Boolean(r["existed"]),
        data: d.buf ?? Buffer.alloc(0), after: a.buf ?? undefined,
        after_partial: Boolean(r["after_partial"]),
      };
      // 旧条目可能没有写后快照：缺失时保持 undefined（否则会被误判成 delete）
      if ("after_existed" in r) op.after_existed = Boolean(r["after_existed"]);
      out.push(op);
    } else if (kind === "move_back") {
      out.push({ kind: "move_back", src: String(r["src"] ?? ""), dst: String(r["dst"] ?? "") });
    } else if (kind === "mkdir" || kind === "rmdir" || kind === "restore_dir") {
      out.push({ kind, path: String(r["path"] ?? "") });
    } else {
      return null;
    }
  }
  return out;
}
/** 幂等导入旧 `data/undo/<sid>.json`（不读取旧 blobs 之外的数据；损坏条目跳过）。 */
export function importLegacyUndo(sid: string): number {
  const key = String(sid ?? "").trim();
  if (!key) return 0;
  const sidKey = sha1(key).slice(0, 16);
  const file = resolve(String(DATA_DIR), "undo", `${sidKey}.json`);
  if (!existsSync(file)) return 0;
  let parsed: Dict;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as Dict;
  } catch {
    return 0;
  }
  if (Number(parsed["version"]) !== 1) return 0;
  const tokens = parsed["tokens"];
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return 0;
  let n = 0;
  const conn = db();
  for (const [token, rawEntry] of Object.entries(tokens as Dict)) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const seen = conn.query("SELECT id FROM changesets WHERE token=?").get(token) as { id?: string } | null;
    if (seen?.id) continue;
    const entry = rawEntry as Dict;
    const ops = decodeLegacyOps(entry["ops"], sidKey);
    if (!ops || !ops.length) continue;
    const status: ChangeStatus = entry["undone"] ? "rejected" : "pending";
    const ts = Number(entry["ts"]) > 0 ? Number(entry["ts"]) : undefined;
    const id = insertChangeSet(key, token, ops, String(entry["label"] ?? ""), "", status, ts,
      { source: "legacy" });
    if (id) n += 1;
  }
  return n;
}
function ensureLegacy(sid: string): void {
  if (!changeStoreV2Enabled()) return;
  if (legacyDone.has(sid)) return;
  legacyDone.add(sid);
  try { importLegacyUndo(sid); } catch { /* ignore */ }
}

function mapFile(r: Dict, publicView = true): ChangeFileRow {
  const meta = parseMeta(r["meta"]);
  return {
    id: String(r["id"] ?? ""), change_id: String(r["change_id"] ?? ""), seq: Number(r["seq"] ?? 0),
    rel_path: String(r["rel_path"] ?? ""), old_path: r["old_path"] == null ? null : String(r["old_path"]),
    op: String(r["op"] ?? "modify") as ChangeOpKind,
    before_ref: r["before_ref"] == null ? null : String(r["before_ref"]),
    after_ref: r["after_ref"] == null ? null : String(r["after_ref"]),
    adds: Number(r["adds"] ?? 0), dels: Number(r["dels"] ?? 0),
    binary: Boolean(Number(r["binary"] ?? 0)), encoding: String(r["encoding"] ?? ""),
    eol: String(r["eol"] ?? ""), truncated: Boolean(Number(r["truncated"] ?? 0)),
    conflict: String(r["conflict"] ?? ""), meta: publicView ? publicMeta(meta) : meta,
  };
}
function loadFiles(changeId: string, publicView = true): ChangeFileRow[] {
  const rows = db().query("SELECT * FROM changefiles WHERE change_id=? ORDER BY seq").all(changeId) as Dict[];
  return rows.map((r) => mapFile(r, publicView));
}
export interface ListChangesOptions {
  status?: string;
  limit?: number;
  cursor?: string;
}
/** 列出某会话的 ChangeSet（最新在前）；首次访问该会话时幂等导入旧 undo JSON。 */
export function listChanges(sid: string, opts: ListChangesOptions = {}): {
  changes: ChangeSetRow[];
  next_cursor: string;
  total: number;
} {
  const key = String(sid ?? "").trim();
  if (!key) return { changes: [], next_cursor: "", total: 0 };
  ensureLegacy(key);
  const conn = db();
  const limit = Math.max(1, Math.min(200, Math.trunc(Number(opts.limit) || 50)));
  const where: string[] = ["sid=?"];
  const params: Array<string | number> = [key];
  if (opts.status) {
    where.push("status=?");
    params.push(String(opts.status));
  }
  const totalRow = conn.query(`SELECT COUNT(*) AS n FROM changesets WHERE ${where.join(" AND ")}`).get(...params) as {
    n?: number;
  } | null;
  const total = Number(totalRow?.n ?? 0);
  let cursorCond = "";
  if (opts.cursor) {
    const n = Number(opts.cursor);
    if (Number.isFinite(n) && n > 0) {
      cursorCond = " AND rowid < ?";
      params.push(Math.trunc(n));
    }
  }
  params.push(limit);
  const rows = conn.query(`SELECT rowid AS _rn, * FROM changesets WHERE ${where.join(" AND ")}${cursorCond}
    ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params) as Dict[];
  const changes: ChangeSetRow[] = rows.map((r) => ({
    id: String(r["id"] ?? ""), sid: String(r["sid"] ?? ""),
    token: null,
    turn: r["turn"] == null ? null : Number(r["turn"]),
    tool_call_id: String(r["tool_call_id"] ?? ""), actor: String(r["actor"] ?? "agent"),
    tool: String(r["tool"] ?? ""), label: String(r["label"] ?? ""),
    created_at: Number(r["created_at"] ?? 0), status: String(r["status"] ?? "pending") as ChangeStatus,
    version: Number(r["version"] ?? 1), meta: publicMeta(parseMeta(r["meta"])),
    files: loadFiles(String(r["id"] ?? "")),
  }));
  const next = rows.length >= limit ? String(rows[rows.length - 1]["_rn"] ?? "") : "";
  return { changes, next_cursor: next, total };
}
export function getChange(sid: string, changeId: string): ChangeSetRow | null {
  const key = String(sid ?? "").trim();
  const id = String(changeId ?? "").trim();
  if (!key || !id) return null;
  ensureLegacy(key);
  const conn = db();
  const r = conn.query("SELECT * FROM changesets WHERE id=? AND sid=?").get(id, key) as Dict | null;
  if (!r) return null;
  return {
    id: String(r["id"]), sid: String(r["sid"]), token: null,
    turn: r["turn"] == null ? null : Number(r["turn"]),
    tool_call_id: String(r["tool_call_id"] ?? ""), actor: String(r["actor"] ?? "agent"),
    tool: String(r["tool"] ?? ""), label: String(r["label"] ?? ""),
    created_at: Number(r["created_at"] ?? 0), status: String(r["status"] ?? "pending") as ChangeStatus,
    version: Number(r["version"] ?? 1), meta: publicMeta(parseMeta(r["meta"])),
    files: loadFiles(id),
  };
}
export function getChangeFileInternal(sid: string, changeId: string, fileId: string): {
  change: ChangeSetRow;
  file: ChangeFileRow;
} | null {
  const change = getChange(sid, changeId);
  if (!change) return null;
  const raw = db().query("SELECT * FROM changefiles WHERE id=? AND change_id=?").get(fileId, changeId) as Dict | null;
  if (!raw) return null;
  const file = mapFile(raw, false);
  return { change, file };
}
export function languageForChangeFile(relPath: string): string {
  return languageOf(relPath);
}

/** 保留策略：每会话保留最近 N 条（默认 500，pending 永不裁剪），裁剪后 GC 无引用 blob。 */
export function pruneSessionChanges(sid: string, maxRowsIn?: number): { removed: number; blobsRemoved: number } {
  const key = String(sid ?? "").trim();
  if (!key) return { removed: 0, blobsRemoved: 0 };
  const envMax = Number(process.env.GM_CHANGE_MAX_ROWS);
  const maxRows = Math.max(1, Math.trunc(maxRowsIn ?? (Number.isFinite(envMax) && envMax > 0 ? envMax : 500)));
  const conn = db();
  const rows = conn.query(`SELECT id FROM changesets WHERE sid=? AND status != 'pending'
    ORDER BY created_at DESC, rowid DESC`).all(key) as Array<{ id?: string }>;
  if (rows.length <= maxRows) return { removed: 0, blobsRemoved: 0 };
  const drop = rows.slice(maxRows).map((r) => String(r.id ?? "")).filter(Boolean);
  if (!drop.length) return { removed: 0, blobsRemoved: 0 };
  const tx = conn.transaction(() => {
    const del = conn.prepare("DELETE FROM changesets WHERE id=? AND sid=?");
    for (const id of drop) {
      conn.query("DELETE FROM hunk_dispositions WHERE change_id=?").run(id);
      del.run(id, key);
      diffCacheClear(`chg:${id}:`);
    }
  });
  tx();
  return { removed: drop.length, blobsRemoved: gcBlobs() };
}
/** 删除某会话的 ChangeSet（会话清理用）；不触碰旧 undo 数据。 */
export function deleteSessionChanges(sid: string): { removed: number; blobsRemoved: number } {
  const key = String(sid ?? "").trim();
  if (!key) return { removed: 0, blobsRemoved: 0 };
  const conn = db();
  const ids = conn.query("SELECT id FROM changesets WHERE sid=?").all(key) as Array<{ id?: string }>;
  if (!ids.length) return { removed: 0, blobsRemoved: 0 };
  const tx = conn.transaction(() => {
    for (const r of ids) {
      const id = String(r.id ?? "");
      if (!id) continue;
      conn.query("DELETE FROM hunk_dispositions WHERE change_id=?").run(id);
      conn.query("DELETE FROM changefiles WHERE change_id=?").run(id);
      diffCacheClear(`chg:${id}:`);
    }
    conn.query("DELETE FROM changesets WHERE sid=?").run(key);
  });
  tx();
  return { removed: ids.length, blobsRemoved: gcBlobs() };
}
/** 清理未被任何 changefiles 引用的内容寻址 blob；返回删除个数。 */
export function gcBlobs(): number {
  const conn = db();
  const rows = conn.query("SELECT before_ref, after_ref FROM changefiles").all() as Array<{
    before_ref?: string | null;
    after_ref?: string | null;
  }>;
  const keep = new Set<string>();
  for (const r of rows) {
    if (r.before_ref) keep.add(String(r.before_ref));
    if (r.after_ref) keep.add(String(r.after_ref));
  }
  const root = changesBlobDir();
  let removed = 0;
  if (!existsSync(root)) return 0;
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return 0;
  }
  for (const d of dirs) {
    const dir = resolve(root, d);
    let files: string[];
    try {
      if (!statSync(dir).isDirectory()) continue;
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (keep.has(f)) continue;
      try {
        rmSync(resolve(dir, f), { force: true });
        removed += 1;
      } catch { /* ignore */ }
    }
  }
  return removed;
}
/* ---------------- Phase 2B：审阅处置 / 版本 / 幂等操作 ---------------- */
export interface HunkDispositionRow {
  change_id: string;
  file_id: string;
  hunk_index: number;
  action: "accept" | "reject";
  hunk_key: string;
  at: number;
}
function mapDisposition(r: Dict): HunkDispositionRow {
  return {
    change_id: String(r["change_id"] ?? ""), file_id: String(r["file_id"] ?? ""),
    hunk_index: Number(r["hunk_index"] ?? 0),
    action: String(r["action"] ?? "") === "reject" ? "reject" : "accept",
    hunk_key: String(r["hunk_key"] ?? ""), at: Number(r["at"] ?? 0),
  };
}
/** 列出某个变更文件（或整个变更）的 hunk 处置记录。 */
export function listHunkDispositions(changeId: string, fileId = ""): HunkDispositionRow[] {
  const cid = String(changeId ?? "").trim();
  if (!cid) return [];
  try {
    const conn = db();
    const rows = (fileId
      ? conn.query("SELECT * FROM hunk_dispositions WHERE change_id=? AND file_id=? ORDER BY hunk_index").all(cid, fileId)
      : conn.query("SELECT * FROM hunk_dispositions WHERE change_id=? ORDER BY file_id, hunk_index").all(cid)) as Dict[];
    return rows.map(mapDisposition);
  } catch {
    return [];
  }
}
/** 记录 hunk 处置（幂等 upsert；同 hunk_key 旧索引行会被清掉，避免索引漂移残留）。 */
export function upsertHunkDispositions(changeId: string, fileId: string,
  items: Array<{ hunk_index: number; hunk_key: string; action: "accept" | "reject" }>): HunkDispositionRow[] {
  const cid = String(changeId ?? "").trim();
  const fid = String(fileId ?? "").trim();
  if (!cid || !fid || !items.length) return listHunkDispositions(cid, fid);
  const conn = db();
  const now = Date.now() / 1000;
  const tx = conn.transaction(() => {
    for (const it of items) {
      const key = String(it.hunk_key ?? "");
      if (key) conn.query("DELETE FROM hunk_dispositions WHERE change_id=? AND file_id=? AND hunk_key=? AND hunk_index<>?")
        .run(cid, fid, key, it.hunk_index);
      conn.query(`INSERT INTO hunk_dispositions(change_id, file_id, hunk_index, action, at, hunk_key)
        VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(change_id, file_id, hunk_index) DO UPDATE SET action=excluded.action, at=excluded.at, hunk_key=excluded.hunk_key`)
        .run(cid, fid, it.hunk_index, it.action === "reject" ? "reject" : "accept", now, key);
    }
  });
  tx();
  return listHunkDispositions(cid, fid);
}
/** 变更版本 +1 并清掉该变更的 diff 缓存；返回新版本（不存在返回 null）。 */
export function bumpChangeVersion(changeId: string): number | null {
  const cid = String(changeId ?? "").trim();
  if (!cid) return null;
  try {
    const conn = db();
    const row = conn.query("SELECT version FROM changesets WHERE id=?").get(cid) as { version?: number } | null;
    if (!row) return null;
    conn.query("UPDATE changesets SET version=version+1 WHERE id=?").run(cid);
    diffCacheClear(`chg:${cid}:`);
    const next = conn.query("SELECT version FROM changesets WHERE id=?").get(cid) as { version?: number } | null;
    return Number(next?.version ?? 0);
  } catch {
    return null;
  }
}
/** 按 (sid, changeId) 更新状态并递增版本；返回 {status, version}。 */
export function markChangeStatus(sid: string, changeId: string, status: ChangeStatus): {
  status: ChangeStatus; version: number;
} | null {
  const key = String(sid ?? "").trim();
  const cid = String(changeId ?? "").trim();
  if (!key || !cid) return null;
  try {
    const conn = db();
    const row = conn.query("SELECT id FROM changesets WHERE id=? AND sid=?").get(cid, key) as { id?: string } | null;
    if (!row?.id) return null;
    conn.query("UPDATE changesets SET status=?, version=version+1 WHERE id=?").run(status, cid);
    diffCacheClear(`chg:${cid}:`);
    const next = conn.query("SELECT status, version FROM changesets WHERE id=?").get(cid) as {
      status?: string; version?: number;
    } | null;
    return { status: String(next?.status ?? status) as ChangeStatus, version: Number(next?.version ?? 0) };
  } catch {
    return null;
  }
}
/** 取变更关联的 undo token（内部用，不暴露到公开列表）。 */
export function getChangeToken(sid: string, changeId: string): string | null {
  try {
    const row = db().query("SELECT token FROM changesets WHERE id=? AND sid=?").get(changeId, sid) as {
      token?: string | null;
    } | null;
    return row?.token ? String(row.token) : null;
  } catch {
    return null;
  }
}
/** 按 undo token 找变更（新读接口/审阅接口兼容旧 token 入口）。 */
export function findChangeByToken(sid: string, token: string): { change: ChangeSetRow; token: string } | null {
  const key = String(sid ?? "").trim();
  const tok = String(token ?? "").trim();
  if (!key || !tok) return null;
  ensureLegacy(key);
  try {
    const row = db().query("SELECT id, token FROM changesets WHERE sid=? AND token=?").get(key, tok) as {
      id?: string; token?: string | null;
    } | null;
    if (!row?.id) return null;
    const change = getChange(key, String(row.id));
    if (!change) return null;
    return { change, token: String(row.token ?? tok) };
  } catch {
    return null;
  }
}
/** 内部视图：取文件的绝对路径 meta（_abs_path 不对外暴露）。 */
export function getChangeFilesInternal(sid: string, changeId: string): ChangeFileRow[] {
  const key = String(sid ?? "").trim();
  const cid = String(changeId ?? "").trim();
  if (!key || !cid) return [];
  try {
    const conn = db();
    const owned = conn.query("SELECT id FROM changesets WHERE id=? AND sid=?").get(cid, key) as { id?: string } | null;
    if (!owned?.id) return [];
    const rows = conn.query("SELECT * FROM changefiles WHERE change_id=? ORDER BY seq").all(cid) as Dict[];
    return rows.map((r) => mapFile(r, false));
  } catch {
    return [];
  }
}
/** 幂等操作记录（审阅动作重复提交直接回放结果）。 */
export function getReviewOp(opId: string): { sid: string; kind: string; result: Dict } | null {
  const id = String(opId ?? "").trim();
  if (!id) return null;
  try {
    const row = db().query("SELECT sid, kind, result FROM review_ops WHERE op_id=?").get(id) as {
      sid?: string; kind?: string; result?: string;
    } | null;
    if (!row) return null;
    return { sid: String(row.sid ?? ""), kind: String(row.kind ?? ""), result: parseMeta(row.result) };
  } catch {
    return null;
  }
}
export function putReviewOp(opId: string, sid: string, kind: string, result: Dict): void {
  const id = String(opId ?? "").trim();
  if (!id) return;
  try {
    db().query("INSERT OR REPLACE INTO review_ops(op_id, sid, kind, result, at) VALUES(?, ?, ?, ?, ?)")
      .run(id, String(sid ?? ""), String(kind ?? ""), JSON.stringify(result ?? {}), Date.now() / 1000);
  } catch { /* ignore */ }
}
/** 确认过期条目的处置（移出队列）：pending → expired；已终态不覆盖。 */
export function ackExpiredChanges(sid: string, targets: { changeIds?: string[]; tokens?: string[] }):
  { done: number; changes: Array<{ change_id: string; status: ChangeStatus; version: number }> } {
  const key = String(sid ?? "").trim();
  if (!key) return { done: 0, changes: [] };
  ensureLegacy(key);
  const conn = db();
  const ids = new Set<string>();
  for (const id of targets.changeIds ?? []) if (id) ids.add(String(id));
  for (const tok of targets.tokens ?? []) {
    if (!tok) continue;
    const r = conn.query("SELECT id FROM changesets WHERE sid=? AND token=?").get(key, String(tok)) as { id?: string } | null;
    if (r?.id) ids.add(String(r.id));
  }
  const out: Array<{ change_id: string; status: ChangeStatus; version: number }> = [];
  for (const id of ids) {
    const row = conn.query("SELECT status FROM changesets WHERE id=? AND sid=?").get(id, key) as {
      status?: string;
    } | null;
    if (!row) continue;
    const st = String(row.status ?? "pending");
    if (st === "accepted" || st === "rejected" || st === "expired") {
      const cur = conn.query("SELECT status, version FROM changesets WHERE id=?").get(id) as {
        status?: string; version?: number;
      } | null;
      out.push({
        change_id: id, status: String(cur?.status ?? st) as ChangeStatus, version: Number(cur?.version ?? 0),
      });
      continue;
    }
    const next = markChangeStatus(key, id, "expired");
    if (next) out.push({ change_id: id, status: next.status, version: next.version });
  }
  return { done: out.filter((x) => x.status === "expired").length, changes: out };
}

/** 测试/维护：清空变更表与 blob（仅在测试使用；生产不要调用）。 */
export function resetChangeStoreForTests(): void {
  try {
    const conn = db();
    for (const table of ["hunk_dispositions", "review_ops", "changefiles", "changesets", "change_meta"]) {
      conn.query(`DELETE FROM ${table}`).run();
    }
    readyConn = null;
    db();
    legacyDone.clear();
    diffCacheClear();
    const root = changesBlobDir();
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  } catch { /* ignore */ }
}
