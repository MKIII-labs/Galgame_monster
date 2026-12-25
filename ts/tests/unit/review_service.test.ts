/**
 * Phase 2B ReviewService 回归：
 * hunk accept/reject 持久化、版本/磁盘乐观锁、幂等回放、整批预检、回退恢复、ack-expired。
 */
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ENV_DATA = mkdtempSync(join(tmpdir(), "gm-review-service-"));
process.env.GM_DATA_DIR = ENV_DATA;
delete process.env.GM_REVIEW_STORE_V2;
delete process.env.GM_DIFF_VIEWER_V2;
delete process.env.GM_CHANGE_STORE_V2;
const review = await import("../../apps/server/src/domain/changes/reviewService.ts");
const store = await import("../../apps/server/src/domain/changes/store.ts");
const undo = await import("../../apps/server/src/domain/agent/undoStore.ts");
const db = await import("../../apps/server/src/domain/db.ts");
const sessions = await import("../../apps/server/src/domain/sessions.ts");
const { buildDocumentFromBuffers } = await import("../../apps/server/src/domain/changes/diffService.ts");
const { DATA_DIR } = await import("../../packages/shared/src/paths.ts");

type UndoOp = import("../../apps/server/src/domain/agent/undoStore.ts").UndoOp;
const roots: string[] = [];
const sids: string[] = [];
const sessionOrder: string[] = [];

function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "gm-review-root-"));
  roots.push(d);
  return d;
}
function newSid(root: string, tag: string): string {
  const sid = `rev_${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  sids.push(sid);
  sessionOrder.push(sid);
  mkdirSync(resolve(String(DATA_DIR), "sessions"), { recursive: true });
  mkdirSync(resolve(String(DATA_DIR), "session_store"), { recursive: true });
  writeFileSync(resolve(String(DATA_DIR), "sessions", "index.json"), JSON.stringify({
    current: sid, order: sessionOrder, deleted: [], saved_at: 1,
  }), "utf8");
  writeFileSync(resolve(String(DATA_DIR), "session_store", `${sid}.json`), JSON.stringify({
    saved_at: 1,
    session: { id: sid, title: tag, updated_at: 1, messages: [], sandbox: root, agent_enabled: true, approval_mode: "full" },
  }), "utf8");
  sessions.resetCache();
  return sid;
}
function expectReviewError(fn: () => unknown, status: number, code: string): void {
  try {
    fn();
    throw new Error("预期抛出 ReviewError 但没有");
  } catch (e) {
    expect(e).toBeInstanceOf(review.ReviewError);
    const re = e as InstanceType<typeof review.ReviewError>;
    expect(re.status).toBe(status);
    expect(re.code).toBe(code);
  }
}
function makeTwoHunkFiles(root: string, name = "a.txt"): { target: string; oldText: string; newText: string } {
  const oldLines = Array.from({ length: 14 }, (_, i) => `line-${i + 1}`);
  const newLines = [...oldLines];
  newLines[1] = "LINE-TWO-CHANGED";
  newLines[11] = "LINE-TWELVE-CHANGED";
  const target = join(root, name);
  const oldText = oldLines.join("\n") + "\n";
  const newText = newLines.join("\n") + "\n";
  writeFileSync(target, newText, "utf8");
  return { target, oldText, newText };
}
function registerModify(sid: string, root: string, target: string, oldText: string, label = "edit_file"): string {
  const op: UndoOp = { kind: "restore", path: target, existed: true, data: Buffer.from(oldText, "utf8") };
  return undo.registerUndo(sid, [op], label, root)!;
}

afterAll(() => {
  try { undo.resetUndo(); } catch { /* ignore */ }
  try { store.resetChangeStoreForTests(); } catch { /* ignore */ }
  try { db.closeCurrent(); } catch { /* ignore */ }
  for (const d of roots) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
  try { rmSync(ENV_DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
});

test("review: hunk accept 持久化 / 幂等回放 / 版本与序号校验", () => {
  const root = tempRoot();
  const sid = newSid(root, "hunk-acc");
  const { target, oldText, newText } = makeTwoHunkFiles(root);
  registerModify(sid, root, target, oldText);
  const ch = store.listChanges(sid).changes[0];
  const file = ch.files[0];
  expect(ch.version).toBe(1);

  const r1 = review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [0], action: "accept", opId: "op-acc-1",
  });
  expect(r1["ok"]).toBe(true);
  expect(r1["action"]).toBe("accept");
  expect(r1["accepted"]).toEqual([0]);
  expect(r1["version"]).toBe(2);
  expect((r1["dispositions"] as unknown[]).length).toBe(1);
  expect(r1["replayed"]).toBeUndefined();

  // 幂等回放：不重复 bump 版本
  const r2 = review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [0], action: "accept", opId: "op-acc-1",
  });
  expect(r2["replayed"]).toBe(true);
  expect(r2["version"]).toBe(2);

  // 版本冲突
  expectReviewError(() => review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [1], action: "accept", expectedVersion: 1,
  }), 409, "VERSION_CONFLICT");
  // 越界序号
  expectReviewError(() => review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [9], action: "accept",
  }), 400, "HUNK_INVALID");
  // 空选择
  expectReviewError(() => review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [], action: "accept",
  }), 400, "BAD_REQUEST");
  // 未知变更 / 跨会话
  expectReviewError(() => review.handleHunkAction({
    sid, changeId: "chg_nope", fileId: file.id, hunks: [0], action: "accept",
  }), 404, "CHANGE_NOT_FOUND");

  // 处置在文档视角可见（按内容指纹匹配）
  const doc = buildDocumentFromBuffers(Buffer.from(oldText), Buffer.from(newText), { path: "a.txt" });
  expect(doc.hunks.length).toBe(2);
  const info = review.applyDispositions(doc, ch.id, file.id);
  expect(info.accepted).toBe(1);
  expect(info.pending).toBe(1);
  expect(doc.hunks[0].index).toBe(0);
  expect(doc.hunks[0].disposition).toBe("accept");
  expect(doc.hunks[1].disposition).toBeUndefined();
});

test("review: hunk reject 写盘 / 新 ChangeSet / 磁盘乐观锁 / 剩余段接纳", () => {
  const root = tempRoot();
  const sid = newSid(root, "hunk-rej");
  const { target, oldText, newText } = makeTwoHunkFiles(root, "b.txt");
  const token = registerModify(sid, root, target, oldText);
  const ch = store.listChanges(sid).changes[0];
  const file = ch.files[0];
  const newBuf = Buffer.from(newText, "utf8");

  // 磁盘 sha 不符 → 409
  expectReviewError(() => review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [0], action: "reject", expectedSha: "0".repeat(40),
  }), 409, "DISK_CONFLICT");
  expect(readFileSync(target, "utf8")).toBe(newText);

  const r = review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [0], action: "reject",
    expectedSha: review.diskShaOf(newBuf), opId: "op-rej-1",
  });
  expect(r["ok"]).toBe(true);
  expect(r["changed"]).toBe(1);
  expect(r["version"]).toBe(2);
  expect(typeof r["token"]).toBe("string");
  const disk = readFileSync(target, "utf8");
  expect(disk).toContain("line-2");
  expect(disk).not.toContain("LINE-TWO-CHANGED");
  expect(disk).toContain("LINE-TWELVE-CHANGED");

  // 原变更仍 pending；拒绝操作产生新 ChangeSet（带 review_action 元信息）
  const after = store.listChanges(sid);
  expect(after.total).toBe(2);
  const orig = store.getChange(sid, ch.id)!;
  expect(orig.status).toBe("pending");
  const derived = after.changes.find((c) => c.id !== ch.id)!;
  expect(derived.meta["review_action"]).toBe("reject_hunk");
  expect(derived.meta["parent_change"]).toBe(ch.id);
  expect(derived.files[0].op).toBe("modify");
  expect(token).toBeTruthy();

  // 剩余 diff（live）只剩第二段；旧指纹（第一段）的处置不影响第二段
  const bufs = review.effectiveBuffers(review.sandboxOfSession(sid), file, true);
  const doc = buildDocumentFromBuffers(bufs.before, bufs.after, { path: "b.txt" });
  expect(doc.hunks.length).toBe(1);
  review.applyDispositions(doc, ch.id, file.id);
  expect(doc.hunks[0].disposition).toBeUndefined();
  const acc = review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [0], action: "accept",
    expectedVersion: 2, expectedSha: review.diskShaOf(Buffer.from(disk, "utf8")),
  });
  expect(acc["version"]).toBe(3);
  const doc2 = buildDocumentFromBuffers(bufs.before, bufs.after, { path: "b.txt" });
  review.applyDispositions(doc2, ch.id, file.id);
  expect(doc2.hunks[0].disposition).toBe("accept");
  // 用旧磁盘 sha 再拒绝 → 仍然冲突
  expectReviewError(() => review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [0], action: "reject",
    expectedSha: review.diskShaOf(newBuf),
  }), 409, "DISK_CONFLICT");
});

test("review: settle accept/reject / 已处理冲突 / 幂等", () => {
  const root = tempRoot();
  const sid = newSid(root, "settle");
  const a = join(root, "one.txt");
  writeFileSync(a, "one-new\n", "utf8");
  const t1 = undo.registerUndo(sid, [{
    kind: "restore", path: a, existed: true, data: Buffer.from("one-old\n"),
  }], "edit one", root)!;
  const b = join(root, "two.txt");
  writeFileSync(b, "two-new\n", "utf8");
  const t2 = undo.registerUndo(sid, [{
    kind: "restore", path: b, existed: true, data: Buffer.from("two-old\n"),
  }], "edit two", root)!;
  const list = store.listChanges(sid).changes;
  const c1 = list.find((c) => c.label === "edit one")!;
  const c2 = list.find((c) => c.label === "edit two")!;

  // 版本冲突
  expectReviewError(() => review.settleChanges({
    sid, action: "accept", changeIds: [c1.id], expectedVersions: { [c1.id]: 99 },
  }), 409, "VERSION_CONFLICT");

  const acc = review.settleChanges({ sid, action: "accept", changeIds: [c1.id], opId: "settle-op-1" });
  expect(acc["ok"]).toBe(true);
  expect(acc["done"]).toBe(1);
  expect(store.getChange(sid, c1.id)?.status).toBe("accepted");
  expect(readFileSync(a, "utf8")).toBe("one-new\n");
  // 幂等回放
  const replay = review.settleChanges({ sid, action: "accept", changeIds: [c1.id], opId: "settle-op-1" });
  expect(replay["replayed"]).toBe(true);
  // 再次 accept（不同 opId）：已是同动作，视为已完成
  const again = review.settleChanges({ sid, action: "accept", changeIds: [c1.id] });
  expect(again["ok"]).toBe(true);
  // 已接受后再拒绝 → 409 SETTLED
  expectReviewError(() => review.settleChanges({
    sid, action: "reject", changeIds: [c1.id],
  }), 409, "SETTLED");

  // reject 回滚磁盘 + 状态
  const rej = review.settleChanges({ sid, action: "reject", tokens: [t2] });
  expect(rej["ok"]).toBe(true);
  expect(readFileSync(b, "utf8")).toBe("two-old\n");
  expect(store.getChange(sid, c2.id)?.status).toBe("rejected");
  // 旧 token 已被消费
  expect(undo.undoToken(t2, sid, root)).toBe(false);
  expect(t1).toBeTruthy();
});

test("review: 整批预检失败整批不改（版本冲突 / 未知 token）", () => {
  const root = tempRoot();
  const sid = newSid(root, "batch");
  const a = join(root, "ba.txt");
  writeFileSync(a, "ba-new\n", "utf8");
  const ta = undo.registerUndo(sid, [{
    kind: "restore", path: a, existed: true, data: Buffer.from("ba-old\n"),
  }], "edit ba", root)!;
  const b = join(root, "bb.txt");
  writeFileSync(b, "bb-new\n", "utf8");
  const tb = undo.registerUndo(sid, [{
    kind: "restore", path: b, existed: true, data: Buffer.from("bb-old\n"),
  }], "edit bb", root)!;
  const changes = store.listChanges(sid).changes;
  const ca = changes.find((c) => c.label === "edit ba")!;
  const cb = changes.find((c) => c.label === "edit bb")!;

  expectReviewError(() => review.settleChanges({
    sid, action: "reject", tokens: [ta, tb],
    expectedVersions: { [ca.id]: 1, [cb.id]: 99 },
  }), 409, "VERSION_CONFLICT");
  expect(readFileSync(a, "utf8")).toBe("ba-new\n");
  expect(readFileSync(b, "utf8")).toBe("bb-new\n");
  expect(store.getChange(sid, ca.id)?.status).toBe("pending");

  expectReviewError(() => review.settleChanges({
    sid, action: "reject", tokens: [ta, "a_deadbeef00"],
  }), 404, "CHANGE_NOT_FOUND");
  expect(readFileSync(a, "utf8")).toBe("ba-new\n");
  expect(store.getChange(sid, ca.id)?.status).toBe("pending");
});

test("review: 旧 undo 不可用时按 ChangeStore 快照回退恢复", () => {
  const root = tempRoot();
  const sid = newSid(root, "fallback");
  const a = join(root, "fb.txt");
  writeFileSync(a, "fb-new\n", "utf8");
  const token = undo.registerUndo(sid, [{
    kind: "restore", path: a, existed: true, data: Buffer.from("fb-old\n"),
  }], "edit fb", root)!;
  // 清空旧 undo（内存 + 磁盘 JSON）模拟旧快照丢失
  undo.resetUndo();
  const key = createHash("sha1").update(sid, "utf8").digest("hex").slice(0, 16);
  try { rmSync(resolve(String(DATA_DIR), "undo", `${key}.json`), { force: true }); } catch { /* ignore */ }
  undo.resetUndo();
  expect(undo.listUndoItems(sid).length).toBe(0);

  const res = review.settleChanges({ sid, action: "reject", tokens: [token] });
  expect(res["ok"]).toBe(true);
  expect(readFileSync(a, "utf8")).toBe("fb-old\n");
  const ch = store.listChanges(sid).changes[0];
  expect(ch.status).toBe("rejected");
});

test("review: ack-expired 移出队列 / 过期后 410 / flags 开关", () => {
  const root = tempRoot();
  const sid = newSid(root, "expired");
  const a = join(root, "ex.txt");
  writeFileSync(a, "ex-new\n", "utf8");
  const token = undo.registerUndo(sid, [{
    kind: "restore", path: a, existed: true, data: Buffer.from("ex-old\n"),
  }], "edit ex", root)!;
  const ch = store.listChanges(sid).changes[0];
  const file = ch.files[0];

  const ack = review.ackExpired(sid, { changeIds: [ch.id], opId: "ack-1" });
  expect(ack["ok"]).toBe(true);
  expect(store.getChange(sid, ch.id)?.status).toBe("expired");
  expect(review.ackExpired(sid, { changeIds: [ch.id], opId: "ack-1" })["replayed"]).toBe(true);
  // 过期后审阅动作 410，文件保持不变
  expectReviewError(() => review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [0], action: "accept",
  }), 410, "EXPIRED");
  expectReviewError(() => review.settleChanges({ sid, action: "accept", tokens: [token] }), 410, "EXPIRED");
  expectReviewError(() => review.settleChanges({ sid, action: "reject", changeIds: [ch.id] }), 410, "EXPIRED");
  expect(readFileSync(a, "utf8")).toBe("ex-new\n");

  // flags 环境开关（默认开，设 0 关闭）
  expect(review.reviewFlags()).toEqual({ changeStoreV2: true, diffViewerV2: true, reviewStoreV2: true });
  process.env.GM_REVIEW_STORE_V2 = "0";
  process.env.GM_DIFF_VIEWER_V2 = "0";
  try {
    expect(review.reviewFlags().reviewStoreV2).toBe(false);
    expect(review.reviewFlags().diffViewerV2).toBe(false);
  } finally {
    delete process.env.GM_REVIEW_STORE_V2;
    delete process.env.GM_DIFF_VIEWER_V2;
  }
});

test("review: 密钥文件审阅动作拒绝（403 SECRET_DENIED）", () => {
  const root = tempRoot();
  const sid = newSid(root, "secret");
  const envPath = join(root, ".env");
  writeFileSync(envPath, "SECRET=2\n", "utf8");
  undo.registerUndo(sid, [{
    kind: "restore", path: envPath, existed: true, data: Buffer.from("SECRET=1\n"),
  }], "edit env", root);
  const ch = store.listChanges(sid).changes[0];
  const file = ch.files[0];
  expectReviewError(() => review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [0], action: "accept",
  }), 403, "SECRET_DENIED");
  expectReviewError(() => review.handleHunkAction({
    sid, changeId: ch.id, fileId: file.id, hunks: [0], action: "reject",
  }), 403, "SECRET_DENIED");
  expectReviewError(() => review.settleChanges({ sid, action: "reject", changeIds: [ch.id] }), 403, "SECRET_DENIED");
  expect(readFileSync(envPath, "utf8")).toBe("SECRET=2\n");
});

test("review: 旧逐段撤销补记处置（recordLegacyReject）", () => {
  const root = tempRoot();
  const sid = newSid(root, "legacy");
  const { target, oldText } = makeTwoHunkFiles(root, "lg.txt");
  const token = registerModify(sid, root, target, oldText);
  const ch = store.listChanges(sid).changes[0];
  const file = ch.files[0];
  const v0 = ch.version;
  review.recordLegacyReject(sid, token, "lg.txt", [0], 3);
  const rows = store.listHunkDispositions(ch.id, file.id);
  expect(rows.length).toBe(1);
  expect(rows[0].action).toBe("reject");
  expect(store.getChange(sid, ch.id)?.version).toBe(v0 + 1);
  // 处置指纹与存储快照差异匹配
  const bufs = review.effectiveBuffers(review.sandboxOfSession(sid), file, false);
  const doc = buildDocumentFromBuffers(bufs.before, bufs.after, { path: "lg.txt" });
  review.applyDispositions(doc, ch.id, file.id);
  expect(doc.hunks.length).toBe(2);
  expect(doc.hunks[0].disposition).toBe("reject");
  expect(existsSync(target)).toBe(true);
});
