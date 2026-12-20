/**
 * 事件日志清理：把已被快照覆盖的历史事件压成一条基线（对齐 app/session_event_prune.py）。
 *
 * 默认只读预览；apply 时先备份到 data/event_prune_backup/<时间戳>/，
 * 写回前在内存里重放新事件流校验能重建出会话，校验不过就跳过。
 */
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { SESSIONS_ROOT, STORE_DIR } from "@gm/shared";
import { eventPathOf, replayEvents } from "./events.ts";
import { pyDumps } from "./llm/providers.ts";
import { isDict, isDir, isFile } from "@gm/shared/util";
type Dict = Record<string, unknown>;
const MIN_BYTES = 64 * 1024;
const MIN_SAVING = 32 * 1024;
const BASELINE_TYPE = "session/baseline";
function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}
function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
/** TS 的会话聚合不带 saved_at：退回到物化缓存里的保存时间。 */
function maxStoreSavedAt(): number {
  let best = 0;
  try {
    for (const name of readdirSync(STORE_DIR)) {
      if (!name.endsWith(".json")) continue;
      try {
        const obj = JSON.parse(readFileSync(join(STORE_DIR, name), "utf8")) as unknown;
        if (isDict(obj)) best = Math.max(best, num(obj["saved_at"]));
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return best;
}
/** {sid: [快照, 基线时间]}；时间为 -1 表示内存聚合里的权威快照（无需保留历史 tail）。 */
function loadSnapshots(data: Dict): Map<string, [Dict, number]> {
  const out = new Map<string, [Dict, number]>();
  // 内存聚合（loadSessions(false) 返回的活对象）是当前权威状态，优先使用；
  // 以前会被 saved_at 更新的物化缓存覆盖，而 cache:false 检查点改动不更新缓存时间，
  // 导致快照与 baseTs 不一致、tail 把已包含的事件再重放一遍。
  for (const s of (Array.isArray(data["sessions"]) ? data["sessions"] : []) as unknown[]) {
    if (isDict(s) && s["id"]) out.set(String(s["id"]), [s, -1]);
  }
  let names: string[] = [];
  try {
    names = readdirSync(STORE_DIR);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let snap: unknown;
    try {
      snap = JSON.parse(readFileSync(join(STORE_DIR, name), "utf8"));
    } catch {
      continue;
    }
    if (!isDict(snap) || !snap["id"]) continue;
    const sid = String(snap["id"]);
    if (out.has(sid)) continue;          // 聚合里已有该会话，不再用缓存覆盖
    out.set(sid, [snap, num(snap["saved_at"])]);
  }
  return out;
}
function readEvents(path: string): Dict[] {
  const out: Dict[] = [];
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as unknown;
      if (isDict(obj)) out.push(obj);
    } catch {
      /* 崩溃留下的半行：与 rebuild 一致，跳过 */
    }
  }
  return out;
}
function tailTs(events: Dict[]): number {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ts = num(events[i]["ts"]);
    if (ts) return ts;
  }
  return 0;
}
function verify(newEvents: Dict[], snap: Dict, tail: Dict[]): boolean {
  let got: Dict;
  try {
    got = replayEvents(newEvents);
  } catch {
    return false;
  }
  if (!got["id"]) return false;
  const want = ((snap["messages"] as unknown[]) ?? []).map((m) => (isDict(m) ? m["content"] : null));
  const have = ((got["messages"] as unknown[]) ?? []).map((m) => (isDict(m) ? m["content"] : null));
  if (!tail.length) return JSON.stringify(have) === JSON.stringify(want);
  if (have.length < want.length) return false;
  for (let i = 0; i < want.length; i += 1) {
    const old = String(want[i] ?? "");
    const cur = String(have[i] ?? "");
    if (cur !== old && !cur.startsWith(old)) return false;
  }
  return true;
}
function inspectSession(sid: string, snap: Dict, baseTs: number,): Dict | null {
  const path = eventPathOf(sid);
  const rotated = path.replace(/\.jsonl$/, ".1.jsonl");
  const files = [rotated, path].filter(isFile);
  if (!files.length) return null;
  const before = files.reduce((sum, p) => sum + sizeOf(p), 0);
  if (before < MIN_BYTES) return null;
  const events = files.flatMap(readEvents);
  if (!events.length) return null;
  // 聚合里的活快照已包含全部变更：只写基线、不再保留 tail（避免事件被重复应用）；
  // 仅缓存兜底快照才按时间保留其后的事件。
  const tail = baseTs < 0 ? [] : events.filter((e) => num(e["ts"]) > baseTs);
  const newEvents = [{ ts: 0, seq: 0, type: BASELINE_TYPE, session: snap }, ...tail];
  if (!verify(newEvents, snap, tail)) {
    return {
      sid, title: String(snap["title"] ?? ""), before, after: before, files,
      tail: tail.length, events: events.length, action: "skip", reason: "自检未通过",
    };
  }
  const blob = newEvents.map((e) => pyDumps(e) + "\n").join("");
  const after = Buffer.byteLength(blob, "utf8");
  if (before - after < MIN_SAVING) return null;
  return {
    sid, title: String(snap["title"] ?? ""), before, after, files,
    tail: tail.length, events: events.length, action: "rewrite", reason: "", _blob: blob,
  };
}
/** 扫描全部会话，返回 [待清理, 跳过, 统计]。不改文件。 */
export function plan(data: Dict): [Dict[], Dict[], Dict] {
  const snaps = loadSnapshots(data);
  const rows: Dict[] = [];
  for (const [sid, [snap, baseTs]] of snaps) {
    const row = inspectSession(sid, snap, baseTs);
    if (row) rows.push(row);
  }
  rows.sort((a, b) => Number(b["before"]) - Number(a["before"]));
  const skipped = rows.filter((r) => r["action"] === "skip");
  const todo = rows.filter((r) => r["action"] === "rewrite");
  const sum = (key: string, arr: Dict[]): number => arr.reduce((s, r) => s + Number(r[key] ?? 0), 0);
  return [todo, skipped, {
    sessions: snaps.size, candidates: todo.length, skipped: skipped.length, before: sum("before", todo),
    after: sum("after", todo), events: sum("events", todo), tail: sum("tail", todo),
  }];
}
/** 找出「已不在会话聚合里」的事件目录（历史删除留下的残留）。 */
export function scanOrphans(data: Dict): [Dict[], Dict[]] {
  const snaps = loadSnapshots(data);
  const aggAt = num(data["saved_at"]) || maxStoreSavedAt();
  const todo: Dict[] = [];
  const keep: Dict[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(SESSIONS_ROOT);
  } catch {
    return [todo, keep];
  }
  for (const name of names) {
    const dir = join(SESSIONS_ROOT, name);
    if (!isDir(dir) || snaps.has(name)) continue;
    const path = join(dir, "events.jsonl");
    const rotated = join(dir, "events.1.jsonl");
    const files = [rotated, path].filter(isFile);
    if (!files.length) continue;
    const before = files.reduce((s, p) => s + sizeOf(p), 0);
    const latest = Math.max(...files.map((p) => tailTs(readEvents(p))));
    const row = { sid: name, dir, before, latest, files };
    if (latest > aggAt) keep.push(row);
    else todo.push(row);
  }
  todo.sort((a, b) => Number(b["before"]) - Number(a["before"]));
  return [todo, keep];
}
/** 把残留事件目录整体移到备份目录（同盘移动，不复制大文件）。 */
export function applyOrphan(row: Dict, backupDir: string): boolean {
  mkdirSync(backupDir, { recursive: true });
  const dst = resolve(backupDir, String(row["sid"]));
  if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
  renameSync(String(row["dir"]), dst);
  return true;
}
/** 写回单个会话：先备份，再原子替换 events.jsonl，最后删掉滚动文件。 */
export function applyRow(row: Dict, backupDir: string): boolean {
  const blob = row["_blob"];
  if (typeof blob !== "string") return false;
  const sid = String(row["sid"]);
  const path = eventPathOf(sid);
  mkdirSync(backupDir, { recursive: true });
  for (const src of (row["files"] as string[]) ?? []) {
    copyFileSync(src, join(backupDir, sid + "-" + basename(src)));
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, blob, "utf8");
  renameSync(tmp, path);
  for (const p of (row["files"] as string[]) ?? []) {
    if (resolve(p) === resolve(path)) continue;
    try {
      unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
  return true;
}
interface EventBackupRow {
  sid: string;
  path: string;
  bytes: number;
}
/** 扫描各会话目录下的 events.1.jsonl（轮转后的旧事件）；这些文件不再参与启动重建。 */
export function scanEventBackups(root: string = SESSIONS_ROOT): EventBackupRow[] {
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const rows: EventBackupRow[] = [];
  for (const name of names) {
    const p = resolve(root, name, "events.1.jsonl");
    try {
      const st = statSync(p);
      if (!st.isFile()) continue;
      rows.push({ sid: name, path: p, bytes: st.size });
    } catch {
      /* 没有旧备份 */
    }
  }
  return rows;
}
/** 主事件文件是否以完整基线开头：只有这时 rebuild 才不再依赖轮转出去的 events.1.jsonl。 */
function mainHasBaseline(dir: string): boolean {
  try {
    const main = resolve(dir, "events.jsonl");
    if (!isFile(main)) return false;
    const text = readFileSync(main, "utf8");
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const evt = JSON.parse(line) as unknown;
      return isDict(evt) && evt["type"] === BASELINE_TYPE;
    }
    return false;
  } catch {
    return false;
  }
}
/** 把旧事件备份移到 backupDir；返回 [移动份数, 字节数]。
   只有主事件文件已以基线开头时才移动旧轮转文件，否则 rebuild 会丢掉历史前缀。 */
export function moveEventBackups(rows: EventBackupRow[], backupDir: string): [number, number] {
  let moved = 0;
  let bytes = 0;
  for (const row of rows) {
    try {
      if (!mainHasBaseline(dirname(row.path))) continue;
      mkdirSync(backupDir, { recursive: true });
      renameSync(row.path, join(backupDir, `${row.sid}.events.1.jsonl`));
      moved += 1;
      bytes += row.bytes;
    } catch {
      /* 单份失败不影响其余 */
    }
  }
  return [moved, bytes];
}
