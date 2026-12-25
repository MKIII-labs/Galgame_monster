/**
 * 撤销 / 重做登记。
 *
 * - 内存 _UNDO 是权威结构；`data/undo/<sid sha1>.json` 只做跨进程持久化；
 * - 单文件 >4MB 的快照写到 `data/undo/blobs/<sid sha1>/<内容 sha1>`（内容寻址），
 *   JSON 里只留哈希；单会话内联条目总量 >8MB 才停止落盘（不影响内存撤销）；
 * - 条目撤销后不删除，只标 undone，便于 redo。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { loadConfig } from "../config.ts";
import { build as buildDiff } from "../diffview.ts";
import { logStorageFailure } from "../logger.ts";
import { isDir as isDirSync } from "@gm/shared/util";
import { resolvePath } from "./sandbox.ts";
import { changeStoreV2Enabled, markUndoStatus, recordUndoChange } from "../changes/store.ts";
export type UndoOp = | {
    kind: "restore"; path: string; existed: boolean; data: Buffer;
    after?: Buffer; after_existed?: boolean;
    /** 写后快照超过 SNAP_AFTER_MAX、只存了前 1MB：此时禁止 redo（否则会把文件截断）。 */
    after_partial?: boolean;
    /** 反序列化时 blob 丢失：绝不能拿空 Buffer 覆盖磁盘（由 undoToken 拒绝）。 */
    data_missing?: boolean;
    after_missing?: boolean;
  }
  | { kind: "restore_dir"; path: string; existed: true }
  | { kind: "rmdir"; path: string }
  | { kind: "mkdir"; path: string }
  | { kind: "move_back"; src: string; dst: string };
export interface UndoItem {
  sid: string;
  ops: UndoOp[];
  label: string;
  ts: number;
  undone: boolean;
}
const UNDO = new Map<string, UndoItem>();
const LOADED = new Set<string>();
export const MAX_UNDO = 60;
/** 每会话保留多少条往期撤销快照；0 = 不限（对齐 Python undo_limit）。 */
export function undoLimit(): number {
  try {
    const raw = loadConfig()["agent_max_undo"];
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
  } catch {
    /* 配置读不到时用默认值 */
  }
  return MAX_UNDO;
}
/** 写后快照单文件上限（tools_files.recover_file 的一致性检查用）。 */
export const SNAP_AFTER_MAX = 1024 * 1024;
const UNDO_DIR = resolve(DATA_DIR, "undo");
// 内联 base64 的上限：超过就转存 blob，避免 NOTES.md 这类大文件被整条跳过。
const MAX_FILE = 4 * 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const VERSION = 1;
let treeInvalidator: (() => void) | null = null;
/** 由 fsApi 注册目录树失效函数（避免模块循环依赖）。 */
export function bindTreeInvalidator(fn: () => void): void {
  treeInvalidator = fn;
}
function sidKeyOf(sid: string): string {
  return createHash("sha1").update(String(sid ?? ""), "utf8").digest("hex").slice(0, 16);
}
function pathOf(sid: string): string {
  return resolve(UNDO_DIR, sidKeyOf(sid) + ".json");
}
// 超过 MAX_FILE 的写前快照走内容寻址落盘：JSON 里只留哈希，
// 不再整条丢弃（NOTES.md 这类大文件的撤销因此能跨重启保留）。
function blobPath(sidKey: string, hash: string): string {
  return resolve(UNDO_DIR, "blobs", sidKey, hash);
}
function putBlob(sidKey: string, buf: Buffer): string {
  const hash = createHash("sha1").update(buf).digest("hex");
  const path = blobPath(sidKey, hash);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, buf);
  }
  return hash;
}
function getBlob(sidKey: string, hash: string): Buffer | null {
  try {
    return readFileSync(blobPath(sidKey, hash));
  } catch {
    return null;
  }
}
function isBlobRef(v: unknown): v is { $blob: string } {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v)
    && typeof (v as Record<string, unknown>)["$blob"] === "string";
}
export function encOp(op: UndoOp, sidKey = ""): Record<string, unknown> | null {
  if (op.kind === "restore" && (op.data_missing || op.after_missing)) return null;
  const d: Record<string, unknown> = { ...op };
  for (const [key, flag] of [["data", "_b64"], ["after", "_after_b64"]] as const) {
    const val = d[key];
    if (!Buffer.isBuffer(val)) continue;
    if (val.length > MAX_FILE) {
      if (!sidKey) return null;
      d[key] = { $blob: putBlob(sidKey, val), $size: val.length };
    } else {
      d[key] = val.toString("base64");
    }
    d[flag] = true;
  }
  return d;
}
export function decOp(op: Record<string, unknown>, sidKey = ""): UndoOp {
  const d: Record<string, unknown> = { ...op };
  for (const [key, flag] of [["data", "_b64"], ["after", "_after_b64"]] as const) {
    if (!d[flag]) continue;
    const val = d[key];
    if (isBlobRef(val)) {
      const blob = getBlob(sidKey, val.$blob);
      if (blob === null) {
        d[key] = Buffer.alloc(0);
        d[key === "data" ? "data_missing" : "after_missing"] = true;
      } else {
        d[key] = blob;
      }
    } else {
      try {
        d[key] = Buffer.from(String(val ?? ""), "base64");
      } catch {
        d[key] = Buffer.alloc(0);
      }
    }
    delete d[flag];
  }
  return d as unknown as UndoOp;
}
/** 只保留本会话仍被引用的 blob；未被任何条目引用的文件删掉。 */
function pruneBlobs(sidKey: string, keep: Set<string>): void {
  const dir = resolve(UNDO_DIR, "blobs", sidKey);
  try {
    for (const name of readdirSync(dir)) {
      if (!keep.has(name)) rmSync(resolve(dir, name), { force: true });
    }
  } catch {
    /* 目录不存在 / 读取失败都不影响撤销 */
  }
}
function persist(sid: string): void {
  if (!sid) return;
  const sidKey = sidKeyOf(sid);
  try {
    mkdirSync(UNDO_DIR, { recursive: true });
    const out: Record<string, unknown> = {};
    const blobs = new Set<string>();
    let total = 0;
    for (const [token, item] of UNDO) {
      if (item.sid !== sid) continue;
      const ops: unknown[] = [];
      const entryBlobs: string[] = [];
      let ok = true;
      for (const op of item.ops) {
        const enc = encOp(op, sidKey);
        if (enc === null) {
          ok = false;
          break;
        }
        for (const key of ["data", "after"]) {
          const v = enc[key];
          if (isBlobRef(v)) entryBlobs.push(v.$blob);
        }
        ops.push(enc);
      }
      if (!ok) continue;
      const entry = {
        label: item.label || "", ts: item.ts || 0, undone: Boolean(item.undone), ops,
      };
      const entryLen = JSON.stringify(entry).length;
      if (total + entryLen > MAX_TOTAL) break;
      total += entryLen;
      out[token] = entry;
      for (const b of entryBlobs) blobs.add(b);
    }
    const path = pathOf(sid);
    const tmp = path + ".tmp";
    writeFileSync(tmp, JSON.stringify({ version: VERSION, tokens: out }), "utf8");
    renameSync(tmp, path);
    pruneBlobs(sidKey, blobs);
  } catch (e) {
    // 持久化失败不影响内存撤销，但必须让上层能看见
    logStorageFailure("undo", e, { sid });
  }
}
/** 第一次碰到某个会话时，把磁盘上的撤销栈并回内存。 */
export function ensureUndoLoaded(sid: unknown): void {
  const key = String(sid ?? "");
  if (!key || LOADED.has(key)) return;
  let data: Record<string, unknown> = {};
  try {
    const path = pathOf(key);
    if (existsSync(path)) data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (e) {
    console.log(`[撤销] 会话 ${key} 的撤销栈加载失败，下次访问重试：${(e as Error).message}`);
    return;
  }
  LOADED.add(key);
  if (Number(data["version"] ?? 0) !== VERSION) return;
  const sidKey = sidKeyOf(key);
  const tokens = (data["tokens"] ?? {}) as Record<string, Record<string, unknown>>;
  for (const [token, item] of Object.entries(tokens)) {
    if (UNDO.has(token)) continue;
    UNDO.set(token, {
      sid: key, label: String(item["label"] ?? ""), ts: Number(item["ts"] ?? 0) || 0, undone: Boolean(item["undone"]),
      ops: ((item["ops"] as unknown[]) ?? []).map((o) => decOp(o as Record<string, unknown>, sidKey),),
    });
  }
}
function captureAfter(ops: UndoOp[]): void {
  for (const op of ops) {
    if (op.kind !== "restore" || !op.path) continue;
    try {
      if (existsSync(op.path) && statSync(op.path).isFile()) {
        const data = readFileSync(op.path);
        op.after = data.subarray(0, SNAP_AFTER_MAX);
        op.after_existed = true;
        // 大文件只留了前 1MB：redo 时不能再整份写回，否则文件会被截断
        op.after_partial = data.length > SNAP_AFTER_MAX;
      } else {
        op.after = Buffer.alloc(0);
        op.after_existed = false;
      }
    } catch {
      op.after = Buffer.alloc(0);
      op.after_existed = false;
    }
  }
}
// ---------------- 整轮检查点（回滚本轮） ----------------
const MAX_TURNS = 5;
interface TurnItem {
  tokens: string[];
  ts: number;
  id: string;
}
const TURNS = new Map<string, TurnItem>();
/** 每轮对话开始时调用：清空该会话本轮已登记的 token。 */
export function turnBegin(sid: unknown): void {
  const key = String(sid ?? "");
  if (!key) return;
  TURNS.set(key, {
    tokens: [], ts: Date.now() / 1000, id: "t" + Math.trunc(Date.now()),
  });
  if (TURNS.size > MAX_TURNS) {
    let oldest = "";
    let oldestTs = Infinity;
    for (const [k, v] of TURNS) {
      if (k !== key && v.ts < oldestTs) {
        oldest = k;
        oldestTs = v.ts;
      }
    }
    if (oldest) TURNS.delete(oldest);
  }
}
/** 把一次写操作的 undo token 记到本轮（供「回滚本轮」反向重放）。 */
function turnNote(sid: unknown, token: string | null): void {
  const key = String(sid ?? "");
  if (!key || !token) return;
  TURNS.get(key)?.tokens.push(token);
}
function turnTokens(sid: unknown): string[] {
  return [...(TURNS.get(String(sid ?? ""))?.tokens ?? [])];
}
function trimUndo(sid: string): void {
  // 本轮登记的 token 永不淘汰（前端「变更审阅」的 baseToken 依赖它们）
  const limit = undoLimit();
  if (limit <= 0) return; // 0 = 不限
  const protectedSet = new Set(TURNS.get(sid)?.tokens ?? []);
  const mine = [...UNDO.entries()].filter(([, v]) => v.sid === sid);
  while (mine.length > limit) {
    const idx = mine.findIndex(([t]) => !protectedSet.has(t));
    if (idx < 0) break;
    UNDO.delete(mine[idx][0]);
    mine.splice(idx, 1);
  }
}
/** 把一次写操作的撤销信息登记进内存，返回 token。 */
export function registerUndo(sid: string, ops: UndoOp[] | null, label: string, _root = "",
  meta: Record<string, unknown> = {},): string | null {
  if (!ops || !ops.length) return null;
  ensureUndoLoaded(sid);
  captureAfter(ops);
  const token = "a_" + randomBytes(5).toString("hex").slice(0, 10);
  UNDO.set(token, { sid, ops, label, ts: Date.now() / 1000, undone: false });
  turnNote(sid, token);
  trimUndo(sid);
  persist(sid);
  // Phase 1 双写：新 ChangeStore 旁路记录（失败不影响旧 undo；GM_CHANGE_STORE_V2=0 关闭）
  if (changeStoreV2Enabled()) {
    try {
      recordUndoChange(sid, token, ops, label, _root, meta);
    } catch {
      /* 变更账本旁路 */
    }
  }
  return token;
}
function pathInRoot(root: string, p: string): string | null {
  const r = String(root ?? "").trim();
  if (!r || !p) return null;
  try {
    return resolvePath(r, p, false, false);
  } catch {
    return null;
  }
}
/** 校验 token 内所有 op 路径都在当前沙箱内（API 层必须传 root）。 */
function validateOpsForRoot(ops: UndoOp[], root: string): boolean {
  if (!root) return true;
  for (const op of ops) {
    if (op.kind === "restore" || op.kind === "restore_dir" || op.kind === "rmdir" || op.kind === "mkdir") {
      if (!op.path || !pathInRoot(root, op.path)) return false;
    } else if (op.kind === "move_back") {
      if (!op.src || !op.dst || !pathInRoot(root, op.src) || !pathInRoot(root, op.dst)) return false;
    }
  }
  return true;
}
/** 预检某次撤销是否可执行（供审阅服务整批预检）；可执行返回空串，否则返回原因。 */
export function checkUndoToken(token: string, expectedSid = "", root = ""): string {
  const item = UNDO.get(token);
  if (!item) return "快照不存在或已过期";
  if (item.undone) return "这一步已经撤销过了";
  if (expectedSid && item.sid !== expectedSid) return "快照不属于当前会话";
  if (!validateOpsForRoot(item.ops, root)) return "快照路径不在当前沙箱内";
  for (const op of item.ops) {
    if (op.kind === "restore" && op.existed && op.data_missing) return "原始快照内容缺失";
  }
  return "";
}
/** 取某次写操作前的原始字节（供 diff / AI 审阅做二进制与编码检测）；拿不到返回 null。 */
export function undoOldBytes(token: unknown, absPath: string, expectedSid = ""): Buffer | null {
  const item = UNDO.get(String(token ?? ""));
  if (!item) return null;
  if (expectedSid && item.sid !== expectedSid) return null;
  const target = resolve(absPath).toLowerCase();
  for (const op of item.ops) {
    if (op.kind !== "restore" || !op.path) continue;
    if (resolve(op.path).toLowerCase() !== target) continue;
    if (op.data_missing) return null;
    return op.data ?? Buffer.alloc(0);
  }
  return null;
}
/** 取某次写操作前的文件内容（兼容旧的文本预览调用）；拿不到返回 null。 */
export function undoOldContent(token: unknown, absPath: string, expectedSid = ""): string | null {
  const data = undoOldBytes(token, absPath, expectedSid);
  if (data === null) return null;
  for (const enc of ["utf-8", "gbk"]) {
    try {
      const label = enc as unknown as ConstructorParameters<typeof TextDecoder>[0];
      return new TextDecoder(label, { fatal: true }).decode(data);
    } catch {
      continue;
    }
  }
  return data.toString("utf8");
}
function atTarget(op: UndoOp): boolean {
  if (op.kind !== "restore" || !op.path) return false;
  if (!op.existed) return !existsSync(op.path);
  try {
    return readFileSync(op.path).equals(op.data ?? Buffer.alloc(0));
  } catch {
    return false;
  }
}
/** 撤回一次写操作：按相反顺序还原文件；已撤销/越权/快照损坏返回 false。 */
export function undoToken(token: string, expectedSid = "", root = ""): boolean {
  const item = UNDO.get(token);
  if (!item || item.undone) return false;
  if (expectedSid && item.sid !== expectedSid) return false;
  if (!validateOpsForRoot(item.ops, root)) return false;
  // 原始快照 blob 丢失时绝不拿空 Buffer 覆盖文件
  for (const op of item.ops) {
    if (op.kind === "restore" && op.existed && op.data_missing) return false;
  }
  item.undone = true;
  const safePath = (p: string): string => (root ? (pathInRoot(root, p) ?? p) : p);
  for (const op of [...item.ops].reverse()) {
    try {
      if (op.kind === "restore") {
        const target = safePath(op.path);
        if (atTarget(op)) continue;
        if (op.existed) {
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, op.data ?? Buffer.alloc(0));
        } else if (existsSync(target)) {
          rmSync(target, { force: true });
        }
      } else if (op.kind === "restore_dir") {
        mkdirSync(safePath(op.path), { recursive: true });
      } else if (op.kind === "rmdir") {
        const target = safePath(op.path);
        try {
          // rmSync 删目录需 recursive；这里只允许删空目录，用 rmdirSync 才不会误删内容
          if (statSync(target).isDirectory() && readdirEmpty(target)) rmdirSync(target);
        } catch {
          /* ignore */
        }
      } else if (op.kind === "mkdir") {
        mkdirSync(safePath(op.path), { recursive: true });
      } else if (op.kind === "move_back") {
        const src = safePath(op.src);
        const dst = safePath(op.dst);
        if (existsSync(dst) && !existsSync(src)) {
          mkdirSync(dirname(src), { recursive: true });
          renameSync(dst, src);
        }
      }
    } catch {
      /* 单个文件失败不影响其它 */
    }
  }
  treeInvalidator?.();
  persist(item.sid);
  markUndoStatus(item.sid, token, "rejected");
  return true;
}
function readdirEmpty(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}
/** 结构化步骤（供前端时间线），按时间正序。 */
export function listSteps(sid: unknown): Array<Record<string, unknown>> {
  const key = String(sid ?? "");
  ensureUndoLoaded(key);
  const items = [...UNDO.entries()].filter(([, v]) => key && v.sid === key)
    .sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0));
  return items.map(([token, item]) => ({
    token, label: item.label || "", ts: item.ts || 0, undone: Boolean(item.undone),
    files: item.ops.map((op) => ("path" in op ? op.path : "")).filter(Boolean),
  }));
}
interface UndoEntry extends UndoItem {
  token: string;
}
/** 会话的撤销条目（按时间正序，含 ops 快照）；供 recover_file / list_steps 使用。 */
export function listUndoItems(sid: unknown): UndoEntry[] {
  const key = String(sid ?? "");
  ensureUndoLoaded(key);
  return [...UNDO.entries()].filter(([, v]) => key && v.sid === key)
    .sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0)).map(([token, item]) => ({ ...item, token }));
}
export function resetUndo(): void {
  UNDO.clear();
  LOADED.clear();
  TURNS.clear();
}
// ---------------- 批量撤销 / 重做 / 接纳 ----------------
/** 重做一次已撤销的写操作（需要写后快照）；返回是否真的改了文件。 */
export function redoToken(token: string, expectedSid = "", root = ""): boolean {
  const item = UNDO.get(token);
  if (!item || !item.undone) return false;
  if (expectedSid && item.sid !== expectedSid) return false;
  if (!validateOpsForRoot(item.ops, root)) return false;
  let touched = false;
  for (const op of item.ops) {
    if (op.kind !== "restore" || !op.path || !("after" in op) || op.after_partial || op.after_missing) continue;
    try {
      const target = root ? (pathInRoot(root, op.path) ?? op.path) : op.path;
      if (op.after_existed) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, op.after ?? Buffer.alloc(0));
      } else if (existsSync(target)) {
        rmSync(target, { force: true });
      }
      touched = true;
    } catch {
      /* ignore */
    }
  }
  if (!touched) return false;
  item.undone = false;
  treeInvalidator?.();
  persist(item.sid);
  markUndoStatus(item.sid, token, "pending");
  return true;
}
/** 解释为什么重做失败（用于 API 返回明确错误，不泄露其他会话的 token 是否存在）。 */
export function redoBlockedReason(token: string, expectedSid = ""): string {
  const item = UNDO.get(token);
  if (!item || (expectedSid && item.sid !== expectedSid)) return "重做失败：快照不存在或已过期";
  if (!item.undone) return "这一步还没有撤销，无需重做";
  const restores = item.ops.filter((op): op is Extract<UndoOp, { kind: "restore" }> => op.kind === "restore");
  if (!restores.length) return "删除 / 移动 / 建目录类操作没有写后快照，无法重做";
  if (restores.some((op) => op.after_missing)) return "写后快照内容缺失，无法安全重做";
  if (restores.every((op) => !("after" in op))) return "缺少写后快照，无法重做";
  if (restores.every((op) => op.after_partial || !("after" in op))) {
    return "文件较大，写后快照只保留了前 1MB，无法安全重做";
  }
  return "";
}
/** 接纳一次写操作：丢弃撤销快照，之后不能再撤回。 */
export function acceptToken(token: string, expectedSid = ""): boolean {
  const item = UNDO.get(token);
  if (!item) return false;
  if (expectedSid && item.sid !== expectedSid) return false;
  UNDO.delete(token);
  const sid = item.sid;
  if (sid) {
    const turn = TURNS.get(sid);
    if (turn) {
      const i = turn.tokens.indexOf(token);
      if (i >= 0) turn.tokens.splice(i, 1);
    }
    persist(sid);
    markUndoStatus(sid, token, "accepted");
  }
  return true;
}
/** 批量接纳；返回到真正接纳的条数。 */
export function acceptTokens(tokens: unknown[]): number {
  let done = 0;
  for (const t of tokens ?? []) {
    if (acceptToken(String(t))) done += 1;
  }
  return done;
}
export interface BatchSettleResult { ok: boolean; done: number; failed: string[]; error: string; }
/** 批量撤销（先整批校验再落盘）：任意 token 过期 / 已处理 / 越权则整批不改，返回失败清单。 */
export function undoTokensChecked(tokens: unknown[], expectedSid = "", root = ""): BatchSettleResult {
  const list = (tokens ?? []).map((t) => String(t));
  const failed: string[] = [];
  for (const t of list) {
    const item = UNDO.get(t);
    if (!item || item.undone || (expectedSid && item.sid !== expectedSid)) failed.push(t);
  }
  if (failed.length) return { ok: false, done: 0, failed, error: "部分快照已过期或已处理，整批未撤销" };
  let done = 0;
  for (const t of [...list].reverse()) {
    if (undoToken(t, expectedSid, root)) done += 1;
  }
  if (!done) return { ok: false, done: 0, failed: list, error: "没有可撤销的改动" };
  return { ok: true, done, failed: [], error: "" };
}
/** 批量接纳（先整批校验）：任一快照不存在/越权则整批不接纳。 */
export function acceptTokensChecked(tokens: unknown[], expectedSid = ""): BatchSettleResult {
  const list = (tokens ?? []).map((t) => String(t));
  const failed = list.filter((t) => {
    const item = UNDO.get(t);
    return !item || Boolean(expectedSid && item.sid !== expectedSid);
  });
  if (failed.length) return { ok: false, done: 0, failed, error: "部分快照已过期，整批未接纳" };
  let done = 0;
  for (const t of list) {
    if (acceptToken(t, expectedSid)) done += 1;
  }
  if (!done) return { ok: false, done: 0, failed: list, error: "没有可接纳的改动" };
  return { ok: true, done, failed: [], error: "" };
}
/** 按相反顺序撤销本轮所有写操作，返回 [成功, 失败]。 */
export function turnUndo(sid: unknown, root = ""): [number, number] {
  const key = String(sid ?? "");
  const turn = TURNS.get(key);
  const tokens = turn ? [...turn.tokens] : [];
  if (turn) turn.tokens = [];
  let ok = 0;
  let fail = 0;
  for (const t of [...tokens].reverse()) {
    if (undoToken(t, key, root)) ok += 1;
    else fail += 1;
  }
  return [ok, fail];
}
// ---------------- 回滚预览（不落盘） ----------------
type Dict = Record<string, unknown>;
const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
/** 读当前磁盘状态：file / missing / dir / error；超过 8MB 返回 file + null。 */
function readDiskState(p: string): ["file" | "missing" | "dir" | "error", Buffer | null] {
  try {
    if (isDirSync(p)) return ["dir", null];
    if (!existsSync(p)) return ["missing", null];
    if (statSync(p).size > PREVIEW_MAX_BYTES) return ["file", null];
    return ["file", readFileSync(p)];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return ["missing", null];
    return ["error", null];
  }
}
/** bytes → 文本（尽量 UTF-8 / GBK）；二进制或过大返回 null。 */
function previewText(data: Buffer | null): string | null {
  if (data === null || data.length > 4 * 1024 * 1024) return null;
  if (data.subarray(0, 4096).includes(0)) return null;
  for (const enc of ["utf-8", "gbk"] as const) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(data);
    } catch {
      continue;
    }
  }
  return null;
}
/** 回滚会带来的增删行数；非文本 / 读不到时返回 [0, 0]。 */
function previewStat(oldB: Buffer | null, newB: Buffer | null): [number, number] {
  try {
    const a = oldB === null ? "" : previewText(oldB);
    const b = newB === null ? "" : previewText(newB);
    if (a === null || b === null) return [0, 0];
    const d = buildDiff(a, b, 3, true);
    return [Math.trunc(d.adds) || 0, Math.trunc(d.dels) || 0];
  } catch {
    return [0, 0];
  }
}
/** 展示路径：沙箱内给相对路径，沙箱外给绝对路径。 */
function previewDisplay(p: string, root: string): string {
  if (!p) return "";
  let out = p;
  if (root) {
    try {
      const base = resolve(root).replace(/[\\/]+$/, "");
      const full = resolve(p);
      if (full.toLowerCase().startsWith((base + sep).toLowerCase())) out = relative(base, full);
    } catch {
      out = p;
    }
  }
  return out.replace(/\\/g, "/");
}
/** 一条 undo op 实际会动到的文件：[path, action, kind]。 */
function previewPaths(op: UndoOp): Array<[string, string, string]> {
  if (op.kind === "restore") {
    if (!op.path) return [];
    return [[op.path, op.existed ? "modify" : "delete", "file"]];
  }
  if (op.kind === "move_back") {
    const out: Array<[string, string, string]> = [];
    if (op.dst) out.push([op.dst, "delete", "file"]);
    if (op.src) out.push([op.src, "create", "file"]);
    return out;
  }
  if (op.kind === "mkdir" || op.kind === "restore_dir") return op.path ? [[op.path, "create", "dir"]] : [];
  if (op.kind === "rmdir") return op.path ? [[op.path, "delete", "dir"]] : [];
  return [];
}
/** 单个 restore 快照的预览：目标状态 vs 当前磁盘。 */
function previewRestore(op: Extract<UndoOp, { kind: "restore" }>, root: string, token: string,): Dict | null {
  const path = op.path || "";
  if (!path) return null;
  const targetExists = Boolean(op.existed);
  const target = targetExists ? (op.data ?? null) : null;
  const afterKnown = "after" in op;
  const afterPartial = Boolean(op.after_partial);
  const afterExists = afterKnown ? Boolean(op.after_existed) : true;
  const after = afterExists ? (op.after ?? null) : null;
  const [state, current] = readDiskState(path);
  if (state === "dir") return null;
  const curExists = state === "file";
  const info: Dict = {
    path: previewDisplay(path, root), kind: "file", conflict: false, skipped: false, reason: "", token, adds: 0, dels: 0,
    redoable: Boolean(afterKnown && !afterPartial && !op.after_missing),
  };
  if (targetExists && op.data_missing) {
    info["action"] = "modify";
    info["conflict"] = true;
    info["reason"] = "原始快照内容缺失，无法安全回滚";
    return info;
  }
  if (targetExists && curExists) {
    if (target !== null && current !== null && current.equals(target)) {
      info["action"] = "modify";
      info["skipped"] = true;
      info["reason"] = "内容相同，无需还原";
      return info;
    }
    info["action"] = "modify";
    const [adds, dels] = previewStat(target, current);
    info["adds"] = adds;
    info["dels"] = dels;
  } else if (targetExists && !curExists) {
    info["action"] = "create";
    const [adds] = previewStat(null, target);
    info["adds"] = adds;
    if (state === "error") {
      info["conflict"] = true;
      info["reason"] = "无法读取当前文件";
    } else if (afterKnown && afterExists) {
      info["conflict"] = true;
      info["reason"] = "文件已被删除";
    }
  } else if (!targetExists && curExists) {
    info["action"] = "delete";
    const [, dels] = previewStat(current, null);
    info["dels"] = dels;
    if (afterKnown && afterExists && !afterPartial && after !== null && current !== null && !current.equals(after)) {
      info["conflict"] = true;
      info["reason"] = "你手动改过这个文件，删除会丢掉这些改动";
    }
  } else {
    info["action"] = "modify";
    info["skipped"] = true;
    info["reason"] = "文件已不存在";
    return info;
  }
  if (curExists && afterKnown && afterExists && after !== null) {
    if (afterPartial) {
      // 写后快照只存了前 1MB（大文件）：不做内容对比，也别误报「你手动改过」；同时明确不可重做
      info["reason"] = info["reason"] || "文件较大，写后快照只保留前 1MB（未做内容对比，且不可重做）";
    } else if (op.after_missing) {
      info["conflict"] = true;
      info["reason"] = info["reason"] || "写后快照内容缺失，重做不可用";
    } else if (current !== null && !current.equals(after)) {
      info["conflict"] = true;
      info["reason"] = info["reason"] || "你手动改过这个文件，回退会覆盖";
    } else if (current === null) {
      info["reason"] = "文件较大，未做内容对比";
    }
  } else if (curExists && afterKnown && !afterExists) {
    info["conflict"] = true;
    info["reason"] = "文件已存在，但快照里没有它";
  }
  return info;
}
/** 回滚前预览：这次回滚会修改 / 删除 / 新建哪些文件（不落盘）。 */
export function previewUndo(sid: unknown, tokens: unknown[] | null = null, scope = "", root = "",): Dict {
  const key = String(sid ?? "");
  ensureUndoLoaded(key);
  let picked: string[] = Array.isArray(tokens) ? tokens.map((t) => String(t)) : [];
  if (String(scope) === "turn") picked = turnTokens(key);
  const files: Dict[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let conflicts = 0;
  let addsTotal = 0;
  let delsTotal = 0;
  for (const token of [...picked].reverse()) {
    const item = UNDO.get(token);
    if (!item || item.undone || item.sid !== key) {
      skipped += 1;
      continue;
    }
    for (const op of [...item.ops].reverse()) {
      if (root && !validateOpsForRoot([op], root)) {
        for (const [p] of previewPaths(op)) {
          const k = resolve(p).toLowerCase();
          if (seen.has(k)) continue;
          seen.add(k);
          files.push({
            path: previewDisplay(p, root), action: "modify", kind: "file", conflict: true, skipped: false,
            reason: "快照路径不在当前沙箱内", token, adds: 0, dels: 0, redoable: false,
          });
          conflicts += 1;
        }
        continue;
      }
      if (op.kind === "restore" && op.path) {
        const k = resolve(op.path).toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        const info = previewRestore(op, root, token);
        if (info === null) continue;
        files.push(info);
        if (info["conflict"]) conflicts += 1;
        if (info["skipped"]) skipped += 1;
        else {
          addsTotal += Number(info["adds"] ?? 0) || 0;
          delsTotal += Number(info["dels"] ?? 0) || 0;
        }
        continue;
      }
      for (const [p, action0, kind] of previewPaths(op)) {
        const k = resolve(p).toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        let action = action0;
        if (kind === "file" && action === "modify" && !existsSync(p)) action = "create";
        else if (kind === "file" && action === "delete" && !existsSync(p)) continue;
        files.push({
          path: previewDisplay(p, root), action, kind, conflict: false, skipped: false, reason: "",
        });
      }
    }
  }
  return {
    ok: true, files, skipped, total: picked.length, conflicts, adds: addsTotal, dels: delsTotal,
  };
}
