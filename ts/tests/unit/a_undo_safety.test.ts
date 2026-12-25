/**
 * Phase 0 撤销/快照安全回归：缺失 blob 不覆盖文件、token 归属/沙箱校验、after_partial 明确语义、blob 清理。
 */
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ENV_DATA = mkdtempSync(join(tmpdir(), "gm-undo-safety-"));
process.env.GM_DATA_DIR = ENV_DATA;
const undo = await import("../../apps/server/src/domain/agent/undoStore.ts");
const { DATA_DIR } = await import("../../packages/shared/src/paths.ts");

const roots: string[] = [];
const sids: string[] = [];
function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "gm-undo-root-"));
  roots.push(d);
  return d;
}
function newSid(tag: string): string {
  const sid = `safety_${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  sids.push(sid);
  return sid;
}
function sidKey(sid: string): string {
  return createHash("sha1").update(sid, "utf8").digest("hex").slice(0, 16);
}
function blobFor(sid: string, buf: Buffer): string {
  const hash = createHash("sha1").update(buf).digest("hex");
  return resolve(String(DATA_DIR), "undo", "blobs", sidKey(sid), hash);
}
function cleanupSid(sid: string): void {
  try { rmSync(resolve(String(DATA_DIR), "undo", sidKey(sid) + ".json"), { force: true }); } catch { /* ignore */ }
  try { rmSync(resolve(String(DATA_DIR), "undo", "blobs", sidKey(sid)), { recursive: true, force: true }); } catch { /* ignore */ }
}

afterAll(() => {
  undo.resetUndo();
  for (const sid of sids) cleanupSid(sid);
  for (const d of roots) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
  try { rmSync(ENV_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
});

test("undo: 缺失 blob 时拒绝覆盖文件，preview 标记冲突", () => {
  const sid = newSid("missing");
  const root = tempRoot();
  const target = join(root, "big.txt");
  writeFileSync(target, "new-content", "utf8");
  const big = Buffer.alloc(5 * 1024 * 1024, 7);
  const token = undo.registerUndo(sid, [{
    kind: "restore", path: target, existed: true, data: big,
  }], "写大文件")!;
  expect(token).toBeTruthy();
  const bp = blobFor(sid, big);
  expect(existsSync(bp)).toBe(true);

  undo.resetUndo();
  unlinkSync(bp);
  undo.ensureUndoLoaded(sid);
  const items = undo.listUndoItems(sid);
  expect(items.length).toBe(1);
  const op = items[0].ops[0] as { data_missing?: boolean };
  expect(op.data_missing).toBe(true);

  expect(undo.undoToken(token, sid, root)).toBe(false);
  expect(readFileSync(target, "utf8")).toBe("new-content");
  const pv = undo.previewUndo(sid, [token], "", root);
  expect(pv["conflicts"]).toBeGreaterThan(0);
  expect(JSON.stringify(pv)).toContain("原始快照内容缺失");
});

test("undo: token 归属会话与沙箱校验；redo 同样受限", () => {
  const sidA = newSid("ownA");
  const sidB = newSid("ownB");
  const rootA = tempRoot();
  const rootB = tempRoot();
  const target = join(rootA, "a.txt");
  // 模拟写完后的状态：op 里是写前 "old"，磁盘上是写后 "new"
  writeFileSync(target, "new", "utf8");
  const token = undo.registerUndo(sidA, [{
    kind: "restore", path: target, existed: true, data: Buffer.from("old"),
  }], "改 a.txt")!;

  expect(undo.undoToken(token, sidB, rootA)).toBe(false);
  expect(readFileSync(target, "utf8")).toBe("new");
  expect(undo.undoToken(token, sidA, rootB)).toBe(false);
  expect(readFileSync(target, "utf8")).toBe("new");
  expect(undo.undoOldBytes(token, target, sidB)).toBeNull();
  expect(String(undo.undoOldBytes(token, target, sidA))).toBe("old");

  expect(undo.undoToken(token, sidA, rootA)).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("old");
  expect(undo.undoToken(token, sidA, rootA)).toBe(false);

  expect(undo.redoToken(token, sidB, rootA)).toBe(false);
  expect(readFileSync(target, "utf8")).toBe("old");
  expect(undo.redoToken(token, sidA, rootA)).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("new");

  const created = join(rootA, "created.txt");
  const token2 = undo.registerUndo(sidA, [{
    kind: "restore", path: created, existed: false, data: Buffer.alloc(0),
  }], "新建")!;
  expect(undo.acceptToken(token2, sidB)).toBe(false);
  expect(undo.listUndoItems(sidA).some((x) => x.token === token2)).toBe(true);
  expect(undo.acceptToken(token2, sidA)).toBe(true);
});

test("undo: after_partial 明确不可重做且不误报手动修改", () => {
  const sid = newSid("partial");
  const root = tempRoot();
  const target = join(root, "large.txt");
  writeFileSync(target, "x".repeat(1200 * 1024), "utf8");
  const token = undo.registerUndo(sid, [{
    kind: "restore", path: target, existed: true, data: Buffer.from("old"),
  }], "改大文件")!;

  const pv = undo.previewUndo(sid, [token], "", root);
  const row = (pv["files"] as Array<Record<string, unknown>>)[0];
  expect(row["redoable"]).toBe(false);
  expect(row["conflict"]).toBe(false);
  expect(String(row["reason"])).toContain("不可重做");

  expect(undo.undoToken(token, sid, root)).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("old");
  expect(undo.redoBlockedReason(token, sid)).toContain("无法安全重做");
  expect(undo.redoToken(token, sid, root)).toBe(false);
});

test("undo: 持久化清理不删除仍被引用的 blob", () => {
  const sid = newSid("prune");
  const root = tempRoot();
  const a = join(root, "a.bin");
  const b = join(root, "b.bin");
  const bigA = Buffer.alloc(5 * 1024 * 1024, 1);
  const bigB = Buffer.alloc(5 * 1024 * 1024, 2);
  const tA = undo.registerUndo(sid, [{ kind: "restore", path: a, existed: false, data: bigA }], "A")!;
  const tB = undo.registerUndo(sid, [{ kind: "restore", path: b, existed: false, data: bigB }], "B")!;
  expect(existsSync(blobFor(sid, bigA))).toBe(true);
  expect(existsSync(blobFor(sid, bigB))).toBe(true);
  // 接纳 A → 重写 JSON 并清理未引用 blob；B 的 blob 必须保留
  expect(undo.acceptToken(tA, sid)).toBe(true);
  expect(existsSync(blobFor(sid, bigA))).toBe(false);
  expect(existsSync(blobFor(sid, bigB))).toBe(true);

  undo.resetUndo();
  undo.ensureUndoLoaded(sid);
  const items = undo.listUndoItems(sid);
  expect(items.length).toBe(1);
  expect(items[0].token).toBe(tB);
  const op = items[0].ops[0] as { data: Buffer; data_missing?: boolean };
  expect(op.data_missing).toBeUndefined();
  expect(op.data.length).toBe(bigB.length);
  expect(op.data[123]).toBe(2);
});
