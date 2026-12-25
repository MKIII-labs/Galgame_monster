/**
 * ReviewService（Phase 2B）：服务端审阅会话。
 *
 * - hunk 级 accept / reject 持久化（hunk_dispositions，内容指纹匹配，索引漂移不丢）；
 * - 文件/整批 settle（accept 丢弃快照；reject 回滚，优先复用旧 undoStore，缺失时按 ChangeStore 快照回退）；
 * - 幂等（op_id 回放）、版本乐观锁（version）、磁盘乐观锁（expected_sha）、结构化错误码；
 * - 过期条目用 ack-expired 明确移出队列（不叫 accept）；
 * - 旧 /api/agent/undo|accept、/api/sandbox/revert_hunks 行为不变，状态通过 store 联动。
 */
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { cleanSandbox } from "../agent.ts";
import { isSecretPath, secretAllowed } from "../agent/approval.ts";
import { revertHunks, writeText } from "../agent/fsApi.ts";
import { resolvePath } from "../agent/sandbox.ts";
import {
  acceptToken, checkUndoToken, ensureUndoLoaded, listUndoItems, registerUndo, undoToken,
} from "../agent/undoStore.ts";
import { snap } from "../agent/writeTools.ts";
import { build as buildDiffView } from "../diffview.ts";
import { decodeDiffBuffer, MAX_DIFF_BYTES } from "../diffContent.ts";
import { findSession, loadSessions } from "../sessions.ts";
import {
  hunkFingerprint, type DiffDocument, type DiffHunkDoc,
} from "./diffService.ts";
import {
  ackExpiredChanges, bumpChangeVersion, changeStoreV2Enabled, findChangeByToken, getBlob,
  getChange, getChangeFileInternal, getChangeFilesInternal, getChangeToken, getReviewOp,
  listHunkDispositions, markChangeStatus, putReviewOp, upsertHunkDispositions,
  type ChangeFileRow, type ChangeSetRow, type HunkDispositionRow,
} from "./store.ts";

type Dict = Record<string, unknown>;
const HUNK_MAX_LINES = 40000;

export class ReviewError extends Error {
  status: number;
  code: string;
  extra: Dict;
  constructor(status: number, code: string, message: string, extra: Dict = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** 灰度/回滚开关（默认开启；设为 "0" 关闭）。 */
export function reviewFlags(): { changeStoreV2: boolean; diffViewerV2: boolean; reviewStoreV2: boolean } {
  const on = (k: string): boolean => String(process.env[k] ?? "").trim() !== "0";
  return {
    changeStoreV2: changeStoreV2Enabled(),
    diffViewerV2: on("GM_DIFF_VIEWER_V2"),
    reviewStoreV2: on("GM_REVIEW_STORE_V2"),
  };
}

export function sandboxOfSession(sid: string): string {
  try {
    const s = findSession(loadSessions(false), sid) as Dict | null;
    return cleanSandbox(s?.["sandbox"]);
  } catch {
    return "";
  }
}

function sha1Hex(buf: Buffer | string): string {
  return createHash("sha1").update(typeof buf === "string" ? Buffer.from(buf, "utf8") : buf).digest("hex");
}
function safeRead(p: string): Buffer | null {
  try {
    if (!p || !existsSync(p)) return null;
    return readFileSync(p);
  } catch {
    return null;
  }
}
function displayRel(p: unknown): string {
  return String(p ?? "").replace(/\\/g, "/");
}

/** 文件在沙箱内的绝对路径；越界 / 无沙箱返回 null。 */
export function fileAbsPath(sandbox: string, file: ChangeFileRow): string | null {
  if (!sandbox) return null;
  const candidates: string[] = [];
  const absMeta = typeof file.meta["_abs_path"] === "string" ? file.meta["_abs_path"] : "";
  if (absMeta) candidates.push(absMeta);
  if (file.rel_path) candidates.push(file.rel_path);
  if (file.old_path) candidates.push(file.old_path);
  for (const c of candidates) {
    try {
      const r = resolvePath(sandbox, c, false, false);
      if (r) return r;
    } catch { /* 试下一个 */ }
  }
  return null;
}

export interface EffectiveBuffers {
  before: Buffer | null;
  after: Buffer | null;
  missingBefore: boolean;
  missingAfter: boolean;
  disk: Buffer | null;
  diskPath: string;
}
/** 取审阅用的有效新旧内容：live=true 时以当前磁盘作为 after（已拒绝的段自然消失）。 */
export function effectiveBuffers(sandbox: string, file: ChangeFileRow, live: boolean): EffectiveBuffers {
  const before = file.before_ref ? getBlob(file.before_ref) : null;
  const storedAfter = file.after_ref ? getBlob(file.after_ref) : null;
  const diskPath = fileAbsPath(sandbox, file) ?? "";
  const disk = diskPath ? safeRead(diskPath) : null;
  if (live) {
    return {
      before, after: disk, missingBefore: Boolean(file.before_ref) && before === null,
      missingAfter: false, disk, diskPath,
    };
  }
  return {
    before, after: storedAfter,
    missingBefore: Boolean(file.before_ref) && before === null,
    missingAfter: Boolean(file.after_ref) && storedAfter === null,
    disk, diskPath,
  };
}
export function diskShaOf(buf: Buffer | null): string {
  return buf === null ? "" : sha1Hex(buf);
}
function normOpts(o: { context?: unknown; ignoreWhitespace?: unknown; ignoreEol?: unknown }): {
  context: number; ignoreWhitespace: boolean; ignoreEol: boolean;
} {
  const n = Number(o.context);
  const ctx = Number.isFinite(n) ? Math.max(0, Math.min(500, Math.trunc(n))) : 3;
  return { context: ctx, ignoreWhitespace: o.ignoreWhitespace === true, ignoreEol: o.ignoreEol === true };
}
function buildHunks(oldText: string, newText: string, opts: {
  context: number; ignoreWhitespace: boolean; ignoreEol: boolean;
}): DiffHunkDoc[] {
  const d = buildDiffView(oldText, newText, opts.context, false, {
    ignoreWhitespace: opts.ignoreWhitespace, maxLines: HUNK_MAX_LINES,
  });
  return d.hunks as DiffHunkDoc[];
}
function decodeForReview(before: Buffer | null, after: Buffer | null): { oldText: string; newText: string } {
  const ob = before ?? Buffer.alloc(0);
  const nb = after ?? Buffer.alloc(0);
  if (ob.length > MAX_DIFF_BYTES || nb.length > MAX_DIFF_BYTES) {
    throw new ReviewError(413, "TOO_LARGE", "文件过大，暂不支持文本审阅操作");
  }
  const oldRes = decodeDiffBuffer(ob);
  const newRes = decodeDiffBuffer(nb);
  if (!oldRes.ok || !newRes.ok) {
    const why = (!oldRes.ok ? oldRes.error : newRes.error) || "二进制文件不支持文本审阅";
    throw new ReviewError(415, "BINARY", why);
  }
  return { oldText: oldRes.text, newText: newRes.text };
}
function assertNotSecret(sandbox: string, file: ChangeFileRow): void {
  const rel = displayRel(file.rel_path);
  const old = displayRel(file.old_path);
  const hit = isSecretPath(rel) || (old ? isSecretPath(old) : "");
  if (hit && !secretAllowed(sandbox, [rel])) {
    throw new ReviewError(403, "SECRET_DENIED", "该文件属于密钥 / 凭据类文件，禁止在 diff 中展示或撤销");
  }
}
function assertChangeUsable(change: ChangeSetRow, expectedVersion?: unknown): void {
  if (change.status === "expired") {
    throw new ReviewError(410, "EXPIRED", "该变更快照已过期，不能再审阅或撤销", {
      change_id: change.id, change_status: change.status, version: change.version,
    });
  }
  if (expectedVersion !== undefined && expectedVersion !== null && String(expectedVersion) !== "") {
    const want = Number(expectedVersion);
    if (Number.isFinite(want) && change.version !== want) {
      throw new ReviewError(409, "VERSION_CONFLICT", "变更已被其他操作更新，请刷新审阅视图后重试", {
        change_id: change.id, version: change.version, change_status: change.status,
      });
    }
  }
}
function matchDiskSha(expected: unknown, disk: Buffer | null, text: string): boolean {
  const want = String(expected ?? "").trim();
  if (!want) return true;
  if (disk !== null && want === sha1Hex(disk)) return true;
  if (want === sha1Hex(text)) return true;
  return disk === null && want === "";
}

/** 给 DiffDocument 的 hunk 标上 index 与持久化处置（accept 可跨刷新保留）。 */
export function applyDispositions(doc: DiffDocument, changeId: string, fileId: string): {
  dispositions: HunkDispositionRow[]; accepted: number; pending: number;
} {
  const rows = listHunkDispositions(changeId, fileId);
  doc.hunks.forEach((h, i) => {
    h.index = i;
    const fp = hunkFingerprint(h);
    const hit = rows.find((r) => r.hunk_key && r.hunk_key === fp)
      || rows.find((r) => !r.hunk_key && r.hunk_index === i);
    if (hit) h.disposition = hit.action;
  });
  const accepted = doc.hunks.filter((h) => h.disposition === "accept").length;
  return { dispositions: rows, accepted, pending: doc.hunks.length - accepted };
}

export interface HunkActionArgs {
  sid: string;
  changeId: string;
  fileId: string;
  hunks: number[];
  action: "accept" | "reject";
  expectedSha?: string;
  expectedVersion?: number;
  opId?: string;
  context?: number;
  ignoreWhitespace?: boolean;
  ignoreEol?: boolean;
}
export function handleHunkAction(args: HunkActionArgs): Dict {
  const sid = String(args.sid ?? "").trim();
  const changeId = String(args.changeId ?? "").trim();
  const fileId = String(args.fileId ?? "").trim();
  const action = args.action === "reject" ? "reject" : (args.action === "accept" ? "accept" : "");
  if (!sid || !changeId || !fileId || !action) {
    throw new ReviewError(400, "BAD_REQUEST", "缺少 session_id / change_id / file_id 或 action 非法");
  }
  const rawHunks = Array.isArray(args.hunks) ? args.hunks : [];
  const indices = [...new Set(rawHunks.map((x) => Number(x)).filter((n) => Number.isFinite(n)).map((n) => Math.trunc(n)))];
  if (!indices.length) throw new ReviewError(400, "BAD_REQUEST", "没有选择要处理的改动段");
  const kind = "hunk:" + action;
  const opId = String(args.opId ?? "").trim();
  if (opId) {
    const prev = getReviewOp(opId);
    if (prev && prev.sid === sid && prev.kind === kind) return { ...prev.result, replayed: true };
  }
  const found = getChangeFileInternal(sid, changeId, fileId);
  if (!found) throw new ReviewError(404, "CHANGE_NOT_FOUND", "找不到这个变更文件，或不属于当前会话");
  const { change, file } = found;
  if (change.status === "accepted" || change.status === "rejected") {
    throw new ReviewError(409, "SETTLED", "该变更已处理，不能再修改改动段", {
      change_id: change.id, change_status: change.status, version: change.version,
    });
  }
  assertChangeUsable(change, args.expectedVersion);
  const sandbox = sandboxOfSession(sid);
  if (!sandbox) throw new ReviewError(400, "NO_SANDBOX", "会话未设置沙箱，无法审阅改动");
  assertNotSecret(sandbox, file);
  const opts = normOpts(args);
  const bufs = effectiveBuffers(sandbox, file, true);
  if (bufs.missingBefore) {
    throw new ReviewError(409, "SNAPSHOT_MISSING", "原始快照内容缺失，无法审阅（不会用空内容代替）");
  }
  if (!bufs.diskPath) throw new ReviewError(400, "PATH_OUTSIDE", "文件路径不在当前沙箱内");
  const { oldText, newText } = decodeForReview(bufs.before, bufs.after);
  const hunks = buildHunks(oldText, newText, opts);
  for (const hi of indices) {
    if (hi < 0 || hi >= hunks.length) {
      throw new ReviewError(400, "HUNK_INVALID", `改动段序号越界（当前共 ${hunks.length} 段），请刷新审阅视图后重试`, {
        hunk_count: hunks.length,
      });
    }
  }
  const picked = indices.map((hi) => ({ hunk_index: hi, hunk_key: hunkFingerprint(hunks[hi]), action: action as "accept" | "reject" }));
  if (action === "accept") {
    const rows = upsertHunkDispositions(change.id, file.id, picked);
    const version = bumpChangeVersion(change.id) ?? change.version;
    const result: Dict = {
      ok: true, action: "accept", change_id: change.id, file_id: file.id,
      accepted: indices, dispositions: rows, version, change_status: change.status, disk_sha: diskShaOf(bufs.disk),
    };
    if (opId) putReviewOp(opId, sid, kind, result);
    return result;
  }
  // reject：校验磁盘乐观锁 → 回滚选中段 → 写盘并登记新 undo/ChangeSet → 记录处置
  if (!matchDiskSha(args.expectedSha, bufs.disk, newText)) {
    throw new ReviewError(409, "DISK_CONFLICT", "文件在审阅期间被改动过，请刷新 diff 后重试", {
      disk_sha: diskShaOf(bufs.disk), change_id: change.id,
    });
  }
  const [merged, why] = revertHunks(oldText, newText, indices, opts.context);
  if (why) throw new ReviewError(409, "HUNK_CONFLICT", why, { change_id: change.id });
  let ntoken: string | null = null;
  let changed = 0;
  if (merged !== newText) {
    try {
      const undoOp = snap(bufs.diskPath);
      writeText(sandbox, bufs.diskPath, merged);
      ntoken = registerUndo(sid, [undoOp], "审阅拒绝改动段：" + displayRel(file.rel_path), sandbox, {
        review_action: "reject_hunk", parent_change: change.id, parent_file: file.id,
        _actor: "review", _tool: "reject_hunk",
      });
      changed = indices.length;
    } catch (e) {
      throw new ReviewError(400, "WRITE_FAILED", "写回文件失败：" + ((e as Error).message || String(e)));
    }
  }
  const rows = upsertHunkDispositions(change.id, file.id, picked);
  const version = bumpChangeVersion(change.id) ?? change.version;
  const diskNow = safeRead(bufs.diskPath);
  const result: Dict = {
    ok: true, action: "reject", changed, token: ntoken,
    new_sha: sha1Hex(Buffer.from(merged, "utf8")), disk_sha: diskShaOf(diskNow),
    change_id: change.id, file_id: file.id, version, change_status: change.status,
    dispositions: rows,
  };
  if (opId) putReviewOp(opId, sid, kind, result);
  return result;
}

/* ---------------- 整文件 / 整批 settle ---------------- */
function buildFallbackPlan(sandbox: string, change: ChangeSetRow): Array<() => void> | null {
  const files = getChangeFilesInternal(change.sid, change.id);
  if (!files.length) return null;
  const plan: Array<() => void> = [];
  for (const f of files) {
    const abs = fileAbsPath(sandbox, f);
    if (!abs) return null;
    if (f.op === "modify" || f.op === "delete") {
      const before = f.before_ref ? getBlob(f.before_ref) : null;
      if (before === null) return null;
      plan.push(() => {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, before);
      });
    } else if (f.op === "add") {
      plan.push(() => { if (existsSync(abs)) rmSync(abs, { force: true }); });
    } else if (f.op === "rename") {
      const srcMeta = typeof f.meta["_rename_src"] === "string" ? f.meta["_rename_src"] : "";
      let srcAbs = "";
      try { if (srcMeta) srcAbs = resolvePath(sandbox, srcMeta, false, false); } catch { srcAbs = ""; }
      if (!srcAbs) return null;
      plan.push(() => {
        if (existsSync(abs) && !existsSync(srcAbs)) {
          mkdirSync(dirname(srcAbs), { recursive: true });
          renameSync(abs, srcAbs);
        }
      });
    } else if (f.op === "mkdir") {
      plan.push(() => {
        try { if (existsSync(abs) && readdirSync(abs).length === 0) rmSync(abs, { recursive: true, force: true }); } catch { /* ignore */ }
      });
    } else {
      return null;
    }
  }
  return plan;
}
export interface SettleArgs {
  sid: string;
  action: "accept" | "reject";
  changeIds?: string[];
  tokens?: string[];
  expectedVersions?: Record<string, number>;
  expectedSha?: string;
  opId?: string;
}
interface SettleTarget {
  changeId: string;
  token: string | null;
  change: ChangeSetRow;
  already: boolean;
  mode: "undo" | "fallback" | "none";
  plan: Array<() => void> | null;
}
export function settleChanges(args: SettleArgs): Dict {
  const sid = String(args.sid ?? "").trim();
  const action = args.action === "accept" ? "accept" : (args.action === "reject" ? "reject" : "");
  if (!sid || !action) throw new ReviewError(400, "BAD_REQUEST", "缺少 session_id 或 action 非法");
  const kind = "settle:" + action;
  const opId = String(args.opId ?? "").trim();
  if (opId) {
    const prev = getReviewOp(opId);
    if (prev && prev.sid === sid && prev.kind === kind) return { ...prev.result, replayed: true };
  }
  ensureUndoLoaded(sid);
  const ids = new Set<string>();
  for (const x of Array.isArray(args.changeIds) ? args.changeIds : []) if (x) ids.add(String(x));
  const tokensIn = (Array.isArray(args.tokens) ? args.tokens : []).map((t) => String(t)).filter(Boolean);
  for (const tok of tokensIn) {
    const hit = findChangeByToken(sid, tok);
    if (!hit) {
      throw new ReviewError(404, "CHANGE_NOT_FOUND", "找不到这次改动对应的变更记录（可能未启用变更账本）", { token: tok });
    }
    ids.add(hit.change.id);
  }
  if (!ids.size) throw new ReviewError(400, "BAD_REQUEST", "缺少 change_id 或 token");
  const sandbox = sandboxOfSession(sid);
  if (!sandbox) throw new ReviewError(400, "NO_SANDBOX", "会话未设置沙箱，无法处理改动");

  const targets: SettleTarget[] = [];
  for (const id of ids) {
    const change = getChange(sid, id);
    if (!change) throw new ReviewError(404, "CHANGE_NOT_FOUND", "找不到这个变更，或不属于当前会话", { change_id: id });
    if (change.status === "expired") {
      throw new ReviewError(410, "EXPIRED", "该变更快照已过期，只能移出审阅队列（ack-expired）", {
        change_id: id, change_status: change.status, version: change.version,
      });
    }
    const want = args.expectedVersions ? Number(args.expectedVersions[id]) : NaN;
    if (args.expectedVersions && Number.isFinite(want)) assertChangeUsable(change, want);
    const token = getChangeToken(sid, id);
    const settledSame = action === "accept" ? change.status === "accepted" : change.status === "rejected";
    const settledOther = action === "accept" ? change.status === "rejected" : change.status === "accepted";
    if (settledOther) {
      throw new ReviewError(409, "SETTLED", "该变更已处理，不能再" + (action === "accept" ? "接受" : "拒绝"), {
        change_id: id, change_status: change.status, version: change.version,
      });
    }
    targets.push({
      changeId: id, token, change, already: settledSame, mode: "none", plan: null,
    });
  }
  // 拒绝前：密钥检查 + 磁盘乐观锁（单目标）+ 旧 undo/回退方案预检（整批任一不可用则整批不改）
  const items = new Map(listUndoItems(sid).map((x) => [String(x.token), x]));
  const failed: string[] = [];
  for (const t of targets) {
    if (t.already) continue;
    if (action === "reject") {
      const files = getChangeFilesInternal(sid, t.changeId);
      for (const f of files) assertNotSecret(sandbox, f);
      if (args.expectedSha !== undefined && args.expectedSha !== null && targets.length === 1) {
        const primary = files[0];
        if (primary) {
          const abs = fileAbsPath(sandbox, primary);
          const disk = abs ? safeRead(abs) : null;
          const bufs = effectiveBuffers(sandbox, primary, true);
          let text = "";
          try { text = decodeForReview(bufs.before, bufs.after).newText; } catch { text = ""; }
          if (!matchDiskSha(args.expectedSha, disk, text)) {
            throw new ReviewError(409, "DISK_CONFLICT", "文件在审阅期间被改动过，请刷新 diff 后重试", {
              disk_sha: diskShaOf(disk), change_id: t.changeId,
            });
          }
        }
      }
      const item = t.token ? items.get(t.token) : null;
      let usable = false;
      if (item) usable = checkUndoToken(String(t.token), sid, sandbox) === "";
      if (usable) {
        t.mode = "undo";
      } else {
        const plan = buildFallbackPlan(sandbox, t.change);
        if (plan) {
          t.mode = "fallback";
          t.plan = plan;
        } else {
          failed.push(String(t.token ?? t.changeId));
        }
      }
    } else {
      t.mode = t.token && items.has(t.token) ? "undo" : "fallback";
    }
  }
  if (failed.length) {
    const single = targets.length === 1;
    throw new ReviewError(409, "PRECHECK_FAILED",
      single ? "快照不存在、已处理或无法安全回滚" : "部分快照已过期或已处理，整批未撤销",
      { failed, done: 0 });
  }
  // 执行：拒绝按输入逆序，避免同一文件多次写回的次序错乱
  const execOrder = action === "reject" ? [...targets].reverse() : [...targets];
  const doneTokens: string[] = [];
  const doneIds: string[] = [];
  for (const t of execOrder) {
    if (t.already) {
      doneIds.push(t.changeId);
      continue;
    }
    if (action === "accept") {
      let ok = false;
      if (t.token && t.mode === "undo") ok = acceptToken(String(t.token), sid);
      if (!ok) markChangeStatus(sid, t.changeId, "accepted");
      doneIds.push(t.changeId);
      if (t.token) doneTokens.push(String(t.token));
      continue;
    }
    let ok = false;
    if (t.mode === "undo" && t.token) ok = undoToken(String(t.token), sid, sandbox);
    if (!ok && t.plan) {
      try {
        t.plan.forEach((fn) => fn());
        markChangeStatus(sid, t.changeId, "rejected");
        ok = true;
      } catch { ok = false; }
    }
    if (!ok) throw new ReviewError(409, "PRECHECK_FAILED", "回滚失败：快照不可用，整批未完整执行", {
      failed: [String(t.token ?? t.changeId)], done: doneIds.length,
    });
    doneIds.push(t.changeId);
    if (t.token) doneTokens.push(String(t.token));
  }
  const changes = doneIds.map((id) => {
    const cur = getChange(sid, id);
    return { change_id: id, status: cur?.status ?? "", version: cur?.version ?? 0 };
  });
  const result: Dict = {
    ok: true, action, done: doneIds.length, failed: [], changes, tokens: doneTokens,
  };
  if (opId) putReviewOp(opId, sid, kind, result);
  return result;
}

export function ackExpired(sid: string, args: { changeIds?: string[]; tokens?: string[]; opId?: string }): Dict {
  const key = String(sid ?? "").trim();
  if (!key) throw new ReviewError(400, "BAD_REQUEST", "缺少 session_id");
  const opId = String(args.opId ?? "").trim();
  if (opId) {
    const prev = getReviewOp(opId);
    if (prev && prev.sid === key && prev.kind === "ack-expired") return { ...prev.result, replayed: true };
  }
  const res = ackExpiredChanges(key, args);
  const result: Dict = { ok: true, done: res.done, changes: res.changes };
  if (opId) putReviewOp(opId, key, "ack-expired", result);
  return result;
}

/** 旧 /api/sandbox/revert_hunks 成功后补记处置（best-effort，不改旧响应）。 */
export function recordLegacyReject(sid: string, token: string, rel: string, indices: number[], context = 3): void {
  try {
    const hit = findChangeByToken(sid, token);
    if (!hit) return;
    const sandbox = sandboxOfSession(sid);
    if (!sandbox) return;
    const files = getChangeFilesInternal(sid, hit.change.id);
    const targetRel = displayRel(rel);
    const file = files.find((f) => displayRel(f.rel_path) === targetRel)
      || files.find((f) => displayRel(f.rel_path).endsWith("/" + targetRel));
    if (!file) return;
    const bufs = effectiveBuffers(sandbox, file, false);
    if (bufs.missingBefore || bufs.missingAfter) return;
    const { oldText, newText } = decodeForReview(bufs.before, bufs.after);
    const hunks = buildHunks(oldText, newText, { context, ignoreWhitespace: false, ignoreEol: false });
    const picked = indices.filter((hi) => hi >= 0 && hi < hunks.length)
      .map((hi) => ({ hunk_index: hi, hunk_key: hunkFingerprint(hunks[hi]), action: "reject" as const }));
    if (!picked.length) return;
    upsertHunkDispositions(hit.change.id, file.id, picked);
    bumpChangeVersion(hit.change.id);
  } catch { /* best-effort */ }
}
