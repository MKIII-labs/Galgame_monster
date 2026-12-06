/** 会话附件目录：对齐 app/uploads.py 的 _upload_dir / _referenced_files / drop_upload_files。 */
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, extname, join, resolve, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { attId } from "./attachments.ts";
import { loadSessions } from "./sessions.ts";

type Dict = Record<string, unknown>;

const UPLOAD_DIR = resolve(DATA_DIR, "uploads");

/** 对齐 uploads._MIME_BY_EXT：附件回传时给对 Content-Type。 */
const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".markdown": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function mimeByExt(ext: string): string {
  return MIME_BY_EXT[ext.toLowerCase()] ?? "application/octet-stream";
}

/** 只允许当前会话目录下的单层文件名；拒绝目录穿越与符号链接逃逸。 */
export function uploadPath(sid: unknown, name: unknown): string | null {
  const raw = String(name ?? "");
  if (!raw || raw === "." || raw === ".." || raw.includes("\x00")
    || raw.includes("/") || raw.includes("\\")) {
    return null;
  }
  const nm = basename(raw);
  const p = resolve(join(resolve(uploadDir(sid)), nm));
  const base = resolve(UPLOAD_DIR);
  if (p !== base && !p.startsWith(base + sep)) return null;
  try {
    const real = realpathSync(p);
    const realBase = realpathSync(base);
    if (real !== realBase && !real.startsWith(realBase + sep)) return null;
  } catch {
    return null;
  }
  try {
    return statSync(p).isFile() ? p : null;
  } catch {
    return null;
  }
}

/** 与 uploads._safe_sid 一致：允许点号、去掉首尾点，空则 "_"。 */
export function uploadSafeSid(sid: unknown): string {
  const s = String(sid ?? "").replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+|\.+$/g, "");
  return s || "_";
}

export function uploadDir(sid: unknown): string {
  return join(UPLOAD_DIR, uploadSafeSid(sid));
}

const UPLOAD_EXT: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg",
  "image/gif": ".gif", "image/webp": ".webp", "image/bmp": ".bmp",
};

function safeExt(name: unknown): string {
  const e = extname(String(name ?? "")).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(e) ? e : "";
}

export interface SavedUpload {
  id: string;
  name: string;
  mime: string;
  size: number;
}

/** 把 base64 内容存到 data/uploads/<会话>/，返回 {id,name,mime,size}；失败返回 null。 */
export function saveUpload(
  sid: unknown,
  mime: unknown,
  b64: unknown,
  name = "",
): SavedUpload | null {
  let raw: Buffer;
  try {
    raw = Buffer.from(String(b64 ?? ""), "base64");
  } catch {
    return null;
  }
  if (!raw.length) return null;
  const m = String(mime ?? "");
  let ext = UPLOAD_EXT[m.toLowerCase()] || safeExt(name);
  if (!ext) ext = m.startsWith("image/") ? ".png" : ".bin";
  const fname = randomBytes(16).toString("hex") + ext;
  const dir = uploadDir(sid);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fname), raw);
  } catch {
    return null;
  }
  return {
    id: attId(fname),
    name: fname,
    mime: m || "application/octet-stream",
    size: raw.length,
  };
}

function msgImages(m: unknown): Dict[] {
  if (!m || typeof m !== "object" || Array.isArray(m)) return [];
  const row = m as Dict;
  const ims = row["images"];
  if (Array.isArray(ims) && ims.length) {
    return ims.filter((x): x is Dict => !!x && typeof x === "object" && !Array.isArray(x));
  }
  const im = row["image"];
  return im && typeof im === "object" && !Array.isArray(im) ? [im as Dict] : [];
}

/** 一条消息引用到的落盘文件名。 */
export function referencedFiles(m: unknown): string[] {
  const names: string[] = [];
  for (const im of msgImages(m)) {
    const sel = im["file"] || im["name"];
    const nm = basename(String(sel ?? ""));
    if (nm) names.push(nm);
  }
  const row = m && typeof m === "object" && !Array.isArray(m) ? (m as Dict) : {};
  const docs = row["docs"];
  if (Array.isArray(docs) && docs.length) {
    for (const d of docs) {
      if (!d || typeof d !== "object" || Array.isArray(d)) continue;
      const nm = basename(String((d as Dict)["file"] || (d as Dict)["name"] || ""));
      if (nm) names.push(nm);
    }
  } else {
    const doc = row["doc"];
    if (doc && typeof doc === "object" && !Array.isArray(doc)) {
      const nm = basename(String((doc as Dict)["file"] || (doc as Dict)["name"] || ""));
      if (nm) names.push(nm);
    }
  }
  return names;
}

/** 把某条消息已留存的图片读回内存（base64），用于重发 / 继续时重新附图。limit <= 0 表示不限制。 */
export function readMessageImages(
  sid: unknown,
  msg: unknown,
  limit = 0,
): Array<{ mime: string; data: string }> {
  const out: Array<{ mime: string; data: string }> = [];
  const cap = limit > 0 ? Math.max(1, Math.trunc(limit)) : Number.POSITIVE_INFINITY;
  for (const im of msgImages(msg)) {
    const name = basename(String(im["file"] || im["name"] || ""));
    if (!name) continue;
    const p = uploadPath(sid, name);
    if (!p) continue;
    let raw: Buffer;
    try {
      raw = readFileSync(p);
    } catch {
      continue;
    }
    if (!raw.length) continue;
    out.push({
      mime: String(im["mime"] || "") || mimeByExt(extname(name)),
      data: raw.toString("base64"),
    });
    if (out.length >= cap) break;
  }
  return out;
}

/** 删除这些消息引用的附件文件（撤回 / 清空会话用）。 */
export function dropUploadFiles(sid: unknown, msgs: unknown): void {
  const dir = uploadDir(sid);
  for (const m of (msgs as unknown[]) ?? []) {
    for (const name of referencedFiles(m)) {
      try {
        unlinkSync(join(dir, name));
      } catch {
        /* ignore */
      }
    }
  }
}

export function deleteSessionUploads(sid: unknown): void {
  const dir = uploadDir(sid);
  if (!existsSync(dir)) return;
  rmSync(dir, { recursive: true, force: true });
}

const QUARANTINE_DIR = ".orphan";

function isDirPath(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function recentEnough(p: string, minAge: number): boolean {
  if (minAge <= 0) return false;
  try {
    return Date.now() / 1000 - statSync(p).mtimeMs / 1000 < minAge;
  } catch {
    return true;
  }
}

function quarantineDir(dirPath: string): boolean {
  try {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`
      + `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const batch = join(UPLOAD_DIR, QUARANTINE_DIR, stamp);
    mkdirSync(batch, { recursive: true });
    let dst = join(batch, basename(dirPath));
    if (existsSync(dst)) {
      dst += "-" + randomBytes(3).toString("hex");
    }
    renameSync(dirPath, dst);
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动时清理孤儿附件（对齐 Python `uploads.sweep_uploads`）：
 * 会话已删除的目录移入 `.orphan/<时间戳>/`，仍在的会话删掉未被引用的文件。
 *
 * 安全开关：GM_NO_SWEEP、会话列表为空、只加载到 1 个空会话、多数目录不属于
 * 当前会话列表时一律跳过，避免会话存储不完整时误删附件。
 */
export function sweepUploads(minAge = 600): Dict {
  if (process.env["GM_NO_SWEEP"]) return { skipped: "env" };
  if (!existsSync(UPLOAD_DIR)) return { skipped: "no-dir" };
  const data = loadSessions(false) as unknown as { sessions: Dict[] };
  const rows = (data.sessions ?? []).filter(
    (s): s is Dict => !!s && typeof s === "object" && !Array.isArray(s),
  );
  if (!rows.length) return { skipped: "empty" };
  const alive = new Map<string, Set<string>>();
  for (const s of rows) {
    const key = basename(uploadDir(s["id"]));
    const keep = new Set<string>();
    const msgs = Array.isArray(s["messages"]) ? (s["messages"] as unknown[]) : [];
    for (const m of msgs) {
      for (const n of referencedFiles(m)) keep.add(n);
    }
    alive.set(key, keep);
  }
  let dirs: string[] = [];
  try {
    dirs = readdirSync(UPLOAD_DIR)
      .filter((n) => !n.startsWith(".") && isDirPath(join(UPLOAD_DIR, n)));
  } catch {
    return { skipped: "list-failed" };
  }
  const firstMsgs = Array.isArray(rows[0]?.["messages"])
    ? (rows[0]["messages"] as unknown[]) : [];
  if (rows.length === 1 && !firstMsgs.length && dirs.length) {
    return { skipped: "incomplete" };
  }
  const unknown = dirs.filter((n) => !alive.has(n));
  if (unknown.length >= 3 && unknown.length > alive.size) {
    return { skipped: "incomplete" };
  }
  let removed = 0;
  let quarantined = 0;
  for (const name of dirs) {
    const dirPath = join(UPLOAD_DIR, name);
    if (!alive.has(name)) {
      if (recentEnough(dirPath, minAge)) continue;
      if (quarantineDir(dirPath)) quarantined += 1;
      continue;
    }
    const keep = alive.get(name) ?? new Set<string>();
    let files: string[] = [];
    try {
      files = readdirSync(dirPath);
    } catch {
      continue;
    }
    for (const f of files) {
      if (keep.has(f)) continue;
      const fp = join(dirPath, f);
      if (recentEnough(fp, minAge)) continue;
      try {
        unlinkSync(fp);
        removed += 1;
      } catch {
        /* ignore */
      }
    }
  }
  if (removed || quarantined) {
    console.log(`[附件清理] 删除 ${removed} 个未引用文件，隔离 ${quarantined} 个孤儿目录`);
  }
  return { removed, quarantined };
}
