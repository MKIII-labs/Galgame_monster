/**
 * append-only 会话事件流：读取路径。
 * 本阶段只做「读 + 重建」，写入留给落到 TS 的聊天链路。
 */
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { SESSIONS_ROOT, cloneContainers } from "@gm/shared";
import { isDict } from "@gm/shared/util";
import { logStorageFailure } from "./logger.ts";
const SID_RE = /[^A-Za-z0-9_-]/g;
const MAX_BYTES = 64 * 1024 * 1024;
const LAST_CAP = 64;
export function safeSid(sid: unknown): string {
  return String(sid ?? "").trim().replace(SID_RE, "_").slice(0, 80);
}
export function eventPathOf(sid: string): string {
  return resolve(SESSIONS_ROOT, safeSid(sid), "events.jsonl");
}
function tailTs(path: string): number {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return 0;
  }
  if (size <= 0) return 0;
  const back = Math.min(size, 65536);
  const buf = Buffer.alloc(back);
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    readSync(fd, buf, 0, back, size - back);
  } catch {
    return 0;
  } finally {
    if (fd !== null) closeSync(fd);
  }
  const lines = buf.toString("utf8").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as { ts?: unknown };
      const ts = Number(obj.ts ?? 0);
      if (Number.isFinite(ts)) return ts;
    } catch {
      /* 崩溃留下的半行：继续往前找 */
    }
  }
  return 0;
}
/** 事件流最后一条的时间戳；没有事件文件返回 0。 */
export function latestTs(sid: string): number {
  const path = eventPathOf(sid);
  const rotated = path.replace(/\.jsonl$/, ".1.jsonl");
  for (const p of [path, rotated]) {
    const ts = tailTs(p);
    if (ts) return ts;
  }
  return 0;
}
interface Event {
  type?: string;
  [k: string]: unknown;
}
function apply(evt: Event, s: Record<string, unknown>, messages: Array<Record<string, unknown>>): void {
  const typ = evt["type"];
  const asInt = (v: unknown, fallback = 0): number => {
    const n = Number.parseInt(String(v ?? ""), 10);
    return Number.isFinite(n) ? n : fallback;
  };
  switch (typ) {
    case "session/baseline": {
      const snap = (evt["session"] ?? {}) as Record<string, unknown>;
      for (const k of Object.keys(s)) delete s[k];
      for (const [k, v] of Object.entries(snap)) if (k !== "messages") s[k] = v;
      messages.length = 0;
      for (const m of (snap["messages"] as Array<Record<string, unknown>>) ?? []) {
        messages.push(structuredClone(m));
      }
      break;
    }
    case "session/created": case "session/meta": {
      const fields = (typ === "session/created" ? evt["session"] : evt["fields"]) as
        | Record<string, unknown>
        | undefined;
      if (fields) Object.assign(s, fields);
      break;
    }
    case "message/append": {
      const idx = asInt(evt["index"]);
      while (messages.length <= idx) messages.push({});
      messages[idx] = (evt["message"] ?? {}) as Record<string, unknown>;
      break;
    }
    case "message/append_content": {
      const idx = asInt(evt["index"]);
      if (idx >= 0 && idx < messages.length) {
        const m = messages[idx];
        m["content"] = String(m["content"] ?? "") + String(evt["text"] ?? "");
      }
      break;
    }
    case "message/append_tools": {
      const idx = asInt(evt["index"]);
      if (idx >= 0 && idx < messages.length) {
        const m = messages[idx];
        const cur = (m["tools"] as unknown[]) ?? [];
        m["tools"] = cur.concat((evt["tools"] as unknown[]) ?? []);
      }
      break;
    }
    case "message/append_blocks": {
      const idx = asInt(evt["index"]);
      if (idx >= 0 && idx < messages.length) {
        const m = messages[idx];
        const cur = (m["blocks"] as unknown[]) ?? [];
        m["blocks"] = cur.concat((evt["blocks"] as unknown[]) ?? []);
      }
      break;
    }
    case "message/append_block_text": {
      const idx = asInt(evt["index"]);
      const bi = asInt(evt["bi"]);
      if (idx >= 0 && idx < messages.length) {
        const blocks = (messages[idx]["blocks"] as Array<Record<string, unknown>>) ?? [];
        if (bi >= 0 && bi < blocks.length) {
          const b = blocks[bi];
          b["text"] = String(b["text"] ?? "") + String(evt["text"] ?? "");
        }
      }
      break;
    }
    case "message/patch": {
      const idx = asInt(evt["index"]);
      if (idx >= 0 && idx < messages.length) {
        Object.assign(messages[idx], (evt["fields"] as Record<string, unknown>) ?? {});
      }
      break;
    }
    case "message/replace": {
      const idx = asInt(evt["index"]);
      if (idx >= 0 && idx < messages.length) {
        messages[idx] = (evt["message"] ?? {}) as Record<string, unknown>;
      }
      break;
    }
    case "message/truncate": {
      const keep = Math.max(0, asInt(evt["keep"]));
      messages.splice(keep);
      break;
    }
    default: break;
  }
}
/** 从事件流重建会话快照；没有事件文件返回 null。 */
export function rebuild(sid: string): Record<string, unknown> | null {
  const path = eventPathOf(sid);
  const rotated = path.replace(/\.jsonl$/, ".1.jsonl");
  const files = [rotated, path].filter((p) => existsSync(p));
  if (!files.length) return null;
  const s: Record<string, unknown> = {};
  const messages: Array<Record<string, unknown>> = [];
  for (const p of files) {
    let text: string;
    try {
      text = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      let evt: unknown;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      if (evt && typeof evt === "object" && !Array.isArray(evt)) apply(evt as Event, s, messages);
    }
  }
  s["messages"] = messages;
  // 旧 / 种子会话事件日志可能没有 session/created / baseline：用文件名 sid 兜底，
  // 否则 loadOne 看到重建结果无 id 会放弃重建、继续沿用陈旧缓存。
  if (!s["id"]) s["id"] = safeSid(sid);
  return s;
}
/** 按 session_events 的规则在内存里重放一组事件（事件压缩的自检用）。 */
export function replayEvents(events: unknown[]): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  const messages: Array<Record<string, unknown>> = [];
  for (const evt of events ?? []) {
    if (evt && typeof evt === "object" && !Array.isArray(evt)) apply(evt as Event, s, messages);
  }
  s["messages"] = messages;
  return s;
}
// ============================================================
// 写入：diff + append（对齐 session_events.py 的 record / diff）
// ============================================================
type Dict = Record<string, unknown>;
/** 每个会话「上一次落库时的快照」（LRU 上限 64） */
const LAST = new Map<string, Dict>();
/** 事件序号：微秒时间戳（< 2^53，可与 Python 的纳秒序号共存并保持单调） */
const SEQ = new Map<string, number>();
let seqCounter = 0;
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (isDict(a) || isDict(b)) {
    if (!isDict(a) || !isDict(b)) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => k in b && jsonEqual(a[k], b[k]));
  }
  return false;
}
function sameField(oldObj: Dict, newObj: Dict, key: string): boolean {
  return jsonEqual(oldObj[key] ?? null, newObj[key] ?? null);
}
function nextSeq(sid: string): number {
  const base = Date.now() * 1000 + (seqCounter++ % 1000);
  const last = SEQ.get(sid) ?? 0;
  const n = base > last ? base : last + 1;
  SEQ.set(sid, n);
  return n;
}
function setLast(sid: string, snap: Dict): void {
  LAST.delete(sid);
  LAST.set(sid, snap);
  while (LAST.size > LAST_CAP) {
    const first = LAST.keys().next();
    if (first.done) break;
    LAST.delete(first.value);
  }
}
/** 登记当前内存快照：进程启动加载后调用，第一次落库才能算出正确增量。 */
export function seedLast(s: unknown): void {
  if (!isDict(s) || !s["id"]) return;
  setLast(String(s["id"]), cloneContainers(s) as Dict);
}
export function dropLast(sid: unknown): void {
  const key = String(sid ?? "").trim();
  if (!key) return;
  LAST.delete(key);
  SEQ.delete(key);
}
function blocksEvents(i: number, oldBlocks: unknown, newBlocks: unknown): Array<[string, Dict]> | null {
  const ob = (oldBlocks as unknown[]) ?? [];
  const nb = (newBlocks as unknown[]) ?? [];
  const n = Math.min(ob.length, nb.length);
  const prefixSame = [...Array(n).keys()].every((k) => jsonEqual(ob[k], nb[k]));
  if (prefixSame) {
    if (nb.length > ob.length) {
      return [["message/append_blocks", { index: i, blocks: nb.slice(ob.length) }]];
    }
    return nb.length === ob.length ? [] : null;
  }
  if (nb.length === ob.length && n >= 1 && [...Array(n - 1).keys()].every((k) => jsonEqual(ob[k], nb[k]))) {
    const a = ob[n - 1];
    const b = nb[n - 1];
    if (isDict(a) && isDict(b) && Object.keys(a).length === Object.keys(b).length
        && Object.keys(a).every((k) => k in b) && a["kind"] === b["kind"]) {
      const at = String(a["text"] ?? "");
      const bt = String(b["text"] ?? "");
      if (bt.startsWith(at) && bt.length > at.length) {
        return [["message/append_block_text", { index: i, bi: n - 1, text: bt.slice(at.length) }]];
      }
    }
  }
  return null;
}
function msgEvents(i: number, oldMsg: Dict, newMsg: Dict): Array<[string, Dict]> {
  const out: Array<[string, Dict]> = [];
  const oc = String(oldMsg["content"] ?? "");
  const nc = String(newMsg["content"] ?? "");
  if (nc.startsWith(oc) && nc.length > oc.length) {
    out.push(["message/append_content", { index: i, text: nc.slice(oc.length) }]);
  } else if (oc !== nc) {
    out.push(["message/replace", { index: i, message: newMsg }]);
    return out;
  }
  const ot = (oldMsg["tools"] as unknown[]) ?? [];
  const nt = (newMsg["tools"] as unknown[]) ?? [];
  if (nt.length > ot.length && ot.every((v, k) => jsonEqual(v, nt[k]))) {
    out.push(["message/append_tools", { index: i, tools: nt.slice(ot.length) }]);
  } else if (!jsonEqual(ot, nt)) {
    out.push(["message/patch", { index: i, fields: { tools: nt } }]);
  }
  // 消息上的其它字段全部参与 diff（旧白名单会漏掉 images/docs/refs/quotes/versions/traj_turn 等）
  const fields: Dict = {};
  const skip = new Set(["content", "tools", "blocks"]);
  const keys = new Set([...Object.keys(oldMsg), ...Object.keys(newMsg)]);
  for (const k of keys) {
    if (skip.has(k)) continue;
    if (!sameField(oldMsg, newMsg, k)) fields[k] = k in newMsg ? newMsg[k] : null;
  }
  if (Object.keys(fields).length) out.push(["message/patch", { index: i, fields }]);
  if (!jsonEqual(oldMsg["blocks"] ?? null, newMsg["blocks"] ?? null)) {
    const evs = blocksEvents(i, oldMsg["blocks"], newMsg["blocks"]);
    if (evs === null) out.push(["message/replace", { index: i, message: newMsg }]);
    else out.push(...evs);
  }
  return out;
}
/** 算出把 old 会话变成 new 需要的事件列表（old 为 null 表示新建）。 */
export function diff(oldSess: Dict | null, newSess: Dict): Array<[string, Dict]> {
  if (!isDict(newSess) || !newSess["id"]) return [];
  const evs: Array<[string, Dict]> = [];
  const old = isDict(oldSess) ? oldSess : null;
  let oldMsgs: unknown[];
  if (!old) {
    evs.push(["session/created", {
      session: {
        id: newSess["id"] ?? null, title: newSess["title"] ?? null, created_at: newSess["created_at"] ?? null,
        updated_at: newSess["updated_at"] ?? null,
      },
    }]);
    oldMsgs = [];
  } else {
    const fields: Dict = {};
    const keys = new Set([...Object.keys(old), ...Object.keys(newSess)]);
    for (const k of keys) {
      if (k === "messages") continue;
      if (!sameField(old, newSess, k)) fields[k] = newSess[k] ?? null;
    }
    if (Object.keys(fields).length) evs.push(["session/meta", { fields }]);
    oldMsgs = (old["messages"] as unknown[]) ?? [];
  }
  const newMsgs = (newSess["messages"] as unknown[]) ?? [];
  if (newMsgs.length < oldMsgs.length) {
    evs.push(["message/truncate", { keep: newMsgs.length }]);
  }
  newMsgs.forEach((m, i) => {
    if (i >= oldMsgs.length) {
      evs.push(["message/append", { index: i, message: m }]);
    } else if (!jsonEqual(oldMsgs[i], m)) {
      evs.push(...msgEvents(i, oldMsgs[i] as Dict, m as Dict));
    }
  });
  return evs;
}
function rotate(path: string, sid = ""): void {
  try {
    if (statSync(path).size < MAX_BYTES) return;
  } catch {
    return;
  }
  try {
    renameSync(path, path.replace(/\.jsonl$/, ".1.jsonl"));
  } catch (err) {
    logStorageFailure("events_rotate", err, sid ? { sid } : {});
  }
}
function appendEvents(sid: string, evs: Array<[string, Dict]>, ts: number): void {
  const path = eventPathOf(sid);
  mkdirSync(dirname(path), { recursive: true });
  const lines = evs.map(([type, data]) => {
    const item: Dict = { ts, seq: nextSeq(sid), type, ...data };
    return JSON.stringify(item) + "\n";
  }).join("");
  rotate(path, sid);
  appendFileSync(path, lines, "utf8");
}
/** 无条件追加一条完整基线（迁移 / 缓存丢失后对账用）；返回事件 ts。 */
function appendBaseline(s: Dict): number {
  if (!isDict(s) || !s["id"]) return 0;
  const sid = String(s["id"]);
  const snap = cloneContainers(s) as Dict;
  const ts = Date.now() / 1000;
  try {
    const path = eventPathOf(sid);
    mkdirSync(dirname(path), { recursive: true });
    rotate(path, sid);
    appendFileSync(path, JSON.stringify({ ts, seq: nextSeq(sid), type: "session/baseline", session: snap }) + "\n", "utf8");
    setLast(sid, snap);
    return ts;
  } catch (err) {
    logStorageFailure("events_baseline", err, { sid });
    return 0;
  }
}
/** 把一次落库的变化追加到事件日志；返回最后一条事件的 ts（没写返回 0）。 */
export function record(s: unknown): number {
  let sid = "";
  try {
    if (!isDict(s) || !s["id"]) return 0;
    sid = String(s["id"]);
    const old = LAST.get(sid);
    const snap = cloneContainers(s) as Dict;
    if (!old) {
      // LRU 淘汰或重启后首次写入：追加一条完整基线，不能因为磁盘已有旧事件就静默跳过
      return appendBaseline(snap);
    }
    // diff 已经逐字段 / 逐消息比较（全量深比较）；不再先额外做一遍 jsonEqual 判等，
    // 大会话一次落库省掉一整次几十 MB 的重复扫描。
    const evs = diff(old, snap);
    if (!evs.length) return 0;
    setLast(sid, snap);
    const now = Date.now() / 1000;
    appendEvents(sid, evs, now);
    return now;
  } catch (err) {
    logStorageFailure("events", err, sid ? { sid } : {});
    return 0;
  }
}
/**
 * 末尾快照快速落库（流式检查点用）：调用方保证除 `messages[tailIndex]` 外会话未变化。
 * 只对比并增量追加最后一条消息，不整份深拷贝会话、不扫描前面的历史消息；
 * LAST 缺失 / 下标不连续时返回 null，由调用方回退到 record()。
 */
export function recordTail(s: unknown, tailIndex: number): number | null {
  let sid = "";
  try {
    if (!isDict(s) || !s["id"] || !Number.isInteger(tailIndex) || tailIndex < 0) return null;
    sid = String(s["id"]);
    const old = LAST.get(sid);
    if (!old) return null;
    const oldMsgs = old["messages"];
    const newMsgs = s["messages"];
    if (!Array.isArray(oldMsgs) || !Array.isArray(newMsgs)) return null;
    if (tailIndex !== newMsgs.length - 1 || !isDict(newMsgs[tailIndex])) return null;
    const snapMsg = newMsgs[tailIndex] as Dict;
    let evs: Array<[string, Dict]>;
    let append = false;
    if (tailIndex === oldMsgs.length) {
      const prev = oldMsgs[oldMsgs.length - 1];
      if (isDict(prev) && prev["_progress"]) return null;
      append = true;
      evs = [["message/append", { index: tailIndex, message: snapMsg }]];
    } else if (tailIndex === oldMsgs.length - 1) {
      const prev = oldMsgs[tailIndex];
      if (!isDict(prev) || !prev["_progress"]) return null;
      evs = msgEvents(tailIndex, prev, snapMsg);
      if (!evs.length) return 0;
    } else {
      return null;
    }
    const now = Date.now() / 1000;
    appendEvents(sid, evs, now);
    // LAST 只替换 / 追加末尾这条消息，其它历史消息原样复用
    const tailCopy = cloneContainers(snapMsg) as Dict;
    if (append) oldMsgs.push(tailCopy);
    else oldMsgs[tailIndex] = tailCopy;
    return now;
  } catch (err) {
    logStorageFailure("events", err, sid ? { sid } : {});
    return 0;
  }
}
export function recordAll(rows: unknown[]): void {
  for (const s of rows ?? []) record(s);
}
/**
 * 末尾后缀快速落库（对话收尾用）：调用方保证 `messages[0..baseIndex)` 未变化，
 * 只有 baseIndex 起的末尾消息与部分会话级字段变化。
 * 复用 diff 规则生成事件，但不扫描 / 不克隆前面的历史消息；LAST 缺失或下标不合法返回 null（回退 record）。
 */
export function recordSuffix(s: unknown, baseIndex: number): number | null {
  let sid = "";
  try {
    if (!isDict(s) || !s["id"] || !Number.isInteger(baseIndex) || baseIndex < 0) return null;
    sid = String(s["id"]);
    const old = LAST.get(sid);
    if (!old) return null;
    const oldMsgs = old["messages"];
    const newMsgs = s["messages"];
    if (!Array.isArray(oldMsgs) || !Array.isArray(newMsgs)) return null;
    if (baseIndex > oldMsgs.length || baseIndex > newMsgs.length) return null;
    const evs: Array<[string, Dict]> = [];
    const fields: Dict = {};
    const keys = new Set([...Object.keys(old), ...Object.keys(s)]);
    for (const k of keys) {
      if (k === "messages") continue;
      if (!sameField(old, s as Dict, k)) fields[k] = (s as Dict)[k] ?? null;
    }
    if (Object.keys(fields).length) evs.push(["session/meta", { fields }]);
    if (newMsgs.length < oldMsgs.length) evs.push(["message/truncate", { keep: newMsgs.length }]);
    for (let i = baseIndex; i < newMsgs.length; i += 1) {
      if (i >= oldMsgs.length) {
        evs.push(["message/append", { index: i, message: newMsgs[i] }]);
      } else if (!jsonEqual(oldMsgs[i], newMsgs[i])) {
        evs.push(...msgEvents(i, oldMsgs[i] as Dict, newMsgs[i] as Dict));
      }
    }
    if (!evs.length) return 0;
    const now = Date.now() / 1000;
    appendEvents(sid, evs, now);
    // LAST 局部更新：只克隆变化的会话级字段与末尾消息，历史消息副本继续复用
    for (const k of Object.keys(fields)) {
      if (k in s) old[k] = cloneContainers((s as Dict)[k]);
      else delete old[k];
    }
    if (oldMsgs.length > newMsgs.length) oldMsgs.length = newMsgs.length;
    for (let i = baseIndex; i < newMsgs.length; i += 1) {
      oldMsgs[i] = cloneContainers(newMsgs[i]);
    }
    setLast(sid, old);
    return now;
  } catch (err) {
    logStorageFailure("events", err, sid ? { sid } : {});
    return 0;
  }
}
