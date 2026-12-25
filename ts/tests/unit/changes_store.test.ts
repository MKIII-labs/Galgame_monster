/**
 * Phase 1A ChangeStore/SnapshotStore 回归：
 * 双写一致性、状态联动、旧数据幂等导入、重启读取、缺失 blob fail-closed、GC/裁剪、会话隔离、回滚开关。
 */
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ENV_DATA = mkdtempSync(join(tmpdir(), "gm-changes-store-"));
process.env.GM_DATA_DIR = ENV_DATA;
delete process.env.GM_CHANGE_STORE_V2;
const store = await import("../../apps/server/src/domain/changes/store.ts");
const undo = await import("../../apps/server/src/domain/agent/undoStore.ts");
const db = await import("../../apps/server/src/domain/db.ts");
const { DATA_DIR } = await import("../../packages/shared/src/paths.ts");

const roots: string[] = [];
const sids: string[] = [];
function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "gm-chg-root-"));
  roots.push(d);
  return d;
}
function newSid(tag: string): string {
  const sid = `chg_${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  sids.push(sid);
  return sid;
}
function sidKey(sid: string): string {
  return createHash("sha1").update(sid, "utf8").digest("hex").slice(0, 16);
}
function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}
function blobFile(hash: string): string {
  return resolve(store.changesBlobDir(), hash.slice(0, 2), hash);
}
function addFileOp(path: string) {
  return { kind: "restore" as const, path, existed: false, data: Buffer.alloc(0) };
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

test("store: 双写一致性 + 状态联动（undo/redo/accept）", () => {
  const sid = newSid("dw");
  const root = tempRoot();
  mkdirSync(join(root, "src"), { recursive: true });
  const target = join(root, "src", "a.ts");
  writeFileSync(target, "line1\nLINE2\n", "utf8");
  const oldBuf = Buffer.from("line1\nline2\n");
  const token = undo.registerUndo(sid, [{
    kind: "restore", path: target, existed: true, data: oldBuf,
  }], "edit_file", root)!;
  expect(token).toBeTruthy();

  const listed = store.listChanges(sid);
  expect(listed.total).toBe(1);
  const ch = listed.changes[0];
  expect(ch.status).toBe("pending");
  expect(ch.token).toBeNull();
  expect(ch.label).toBe("edit_file");
  expect(ch.files.length).toBe(1);
  const f = ch.files[0];
  expect(f.rel_path).toBe("src/a.ts");
  expect(f.op).toBe("modify");
  expect(f.adds).toBe(1);
  expect(f.dels).toBe(1);
  expect(f.binary).toBe(false);
  expect(store.languageForChangeFile(f.rel_path)).toBe("typescript");
  expect(f.meta["_abs_path"]).toBeUndefined();
  expect(JSON.stringify(ch)).not.toContain("_abs_path");
  expect(JSON.stringify(ch)).not.toContain("undo_token");
  expect(store.getBlob(f.before_ref)?.toString("utf8")).toBe("line1\nline2\n");
  expect(store.getBlob(f.after_ref)?.toString("utf8")).toBe("line1\nLINE2\n");

  // 内部视图保留 meta._abs_path
  const internal = store.getChangeFileInternal(sid, ch.id, f.id);
  expect(internal?.file.meta["_abs_path"]).toBe(target);

  // undo → rejected
  expect(undo.undoToken(token, sid, root)).toBe(true);
  let got = store.getChange(sid, ch.id)!;
  expect(got.status).toBe("rejected");
  expect(got.version).toBe(2);
  // redo → pending
  expect(undo.redoToken(token, sid, root)).toBe(true);
  got = store.getChange(sid, ch.id)!;
  expect(got.status).toBe("pending");
  expect(got.version).toBe(3);
  // accept → accepted
  expect(undo.acceptToken(token, sid)).toBe(true);
  got = store.getChange(sid, ch.id)!;
  expect(got.status).toBe("accepted");
  expect(got.version).toBe(4);
});

test("store: 多 op（add/delete/rename/mkdir/rmdir）记录与路径归一", () => {
  const sid = newSid("ops");
  const root = tempRoot();
  const addPath = join(root, "add.txt");
  writeFileSync(addPath, "hello\n", "utf8");
  const delPath = join(root, "del.txt"); // 磁盘上已删除
  const srcPath = join(root, "old.txt");
  const dstPath = join(root, "moved.txt");
  writeFileSync(dstPath, "mv\n", "utf8");
  const mkdirPath = join(root, "newdir");
  const rmdirPath = join(root, "olddir");
  mkdirSync(mkdirPath, { recursive: true });
  mkdirSync(rmdirPath, { recursive: true });
  const token = undo.registerUndo(sid, [
    { kind: "restore", path: addPath, existed: false, data: Buffer.alloc(0) },
    { kind: "restore", path: delPath, existed: true, data: Buffer.from("bye\n") },
    { kind: "move_back", src: srcPath, dst: dstPath },
    { kind: "mkdir", path: mkdirPath },
    { kind: "rmdir", path: rmdirPath },
  ], "batch", root)!;
  expect(token).toBeTruthy();
  const ch = store.listChanges(sid).changes[0];
  expect(ch.files.length).toBe(5);
  expect(ch.files.map((f) => f.seq)).toEqual([0, 1, 2, 3, 4]);
  const byPath = new Map(ch.files.map((f) => [f.rel_path, f]));

  const add = byPath.get("add.txt")!;
  expect(add.op).toBe("add");
  expect(add.before_ref).toBeNull();
  expect(store.getBlob(add.after_ref)?.toString("utf8")).toBe("hello\n");
  expect(add.adds).toBeGreaterThanOrEqual(1);

  const del = byPath.get("del.txt")!;
  expect(del.op).toBe("delete");
  expect(del.after_ref).toBeNull();
  expect(store.getBlob(del.before_ref)?.toString("utf8")).toBe("bye\n");
  expect(del.dels).toBeGreaterThanOrEqual(1);

  const mv = byPath.get("moved.txt")!;
  expect(mv.op).toBe("rename");
  expect(mv.old_path).toBe("old.txt");
  expect(mv.before_ref).toBeTruthy();
  expect(mv.after_ref).toBe(mv.before_ref);
  expect(store.getBlob(mv.after_ref)?.toString("utf8")).toBe("mv\n");

  expect(byPath.get("newdir")?.op).toBe("mkdir");
  expect(byPath.get("olddir")?.op).toBe("rmdir");
  const mvInternal = store.getChangeFileInternal(sid, ch.id, mv.id)!;
  expect(mvInternal.file.meta["_rename_src"]).toBe(srcPath);
});

test("store: 旧 undo JSON 幂等导入（内联 base64 / $blob / 缺 blob 跳过 / 无 after）", () => {
  const sid = newSid("legacy");
  const root = tempRoot();
  const key = sidKey(sid);
  const undoDir = resolve(String(DATA_DIR), "undo");
  const blobDir = resolve(undoDir, "blobs", key);
  mkdirSync(blobDir, { recursive: true });
  const bigBuf = Buffer.from("big-content\n");
  const bigHash = createHash("sha1").update(bigBuf).digest("hex");
  writeFileSync(resolve(blobDir, bigHash), bigBuf);
  const p = join(root, "a.txt");
  const data = Buffer.from("old\n").toString("base64");
  const after = Buffer.from("new\n").toString("base64");
  const legacy = {
    version: 1,
    tokens: {
      t_ok: {
        label: "写 a", ts: 100, undone: false,
        ops: [{ kind: "restore", path: p, existed: true, data, _b64: true, after, _after_b64: true, after_existed: true }],
      },
      t_noafter: {
        label: "旧条目无写后", ts: 101, undone: false,
        ops: [{ kind: "restore", path: join(root, "b.txt"), existed: true, data, _b64: true }],
      },
      t_blob: {
        label: "大文件", ts: 102, undone: false,
        ops: [{ kind: "restore", path: join(root, "c.txt"), existed: true, data: { $blob: bigHash, $size: bigBuf.length }, _b64: true }],
      },
      t_missing: {
        label: "缺 blob", ts: 103, undone: false,
        ops: [{ kind: "restore", path: join(root, "d.txt"), existed: true, data: { $blob: "f".repeat(40) }, _b64: true }],
      },
      t_undone: {
        label: "已撤销", ts: 104, undone: true,
        ops: [{ kind: "restore", path: join(root, "e.txt"), existed: true, data, _b64: true, after: "", _after_b64: true, after_existed: false }],
      },
    },
  };
  writeFileSync(resolve(undoDir, `${key}.json`), JSON.stringify(legacy), "utf8");

  const listed = store.listChanges(sid);
  expect(listed.total).toBe(4); // t_missing 被跳过
  const all = store.listChanges(sid, { limit: 100 }).changes;
  const labels = all.map((c) => c.label).sort();
  expect(labels).toEqual(["写 a", "大文件", "已撤销", "旧条目无写后"]);

  const ok = all.find((c) => c.label === "写 a")!;
  expect(ok.status).toBe("pending");
  expect(store.getBlob(ok.files[0].before_ref)?.toString("utf8")).toBe("old\n");
  expect(store.getBlob(ok.files[0].after_ref)?.toString("utf8")).toBe("new\n");
  expect(ok.files[0].op).toBe("modify");
  expect(ok.created_at).toBeCloseTo(100, 3);

  const noAfter = all.find((c) => c.label === "旧条目无写后")!;
  expect(noAfter.files[0].op).toBe("modify");
  expect(noAfter.files[0].after_ref).toBeNull();
  expect(noAfter.files[0].meta["after_unknown"]).toBe(true);

  const big = all.find((c) => c.label === "大文件")!;
  expect(store.getBlob(big.files[0].before_ref)?.toString("utf8")).toBe("big-content\n");
  expect(big.files[0].truncated).toBe(false);

  const undone = all.find((c) => c.label === "已撤销")!;
  expect(undone.status).toBe("rejected");
  expect(undone.files[0].op).toBe("delete");

  // 幂等：重复导入不新增
  expect(store.importLegacyUndo(sid)).toBe(0);
  expect(store.listChanges(sid).total).toBe(4);
});

test("store: GM_CHANGE_STORE_V2=0 关闭双写与旧数据导入", () => {
  const sid = newSid("flag");
  const root = tempRoot();
  const target = join(root, "a.txt");
  writeFileSync(target, "new", "utf8");
  // 同时准备一条旧 undo 记录，验证开关期间不导入
  const key = sidKey(sid);
  const undoDir = resolve(String(DATA_DIR), "undo");
  mkdirSync(undoDir, { recursive: true });
  writeFileSync(resolve(undoDir, `${key}.json`), JSON.stringify({
    version: 1,
    tokens: {
      t_flag_legacy: {
        label: "旧记录", ts: 50, undone: false,
        ops: [{ kind: "restore", path: target, existed: true, data: Buffer.from("old").toString("base64"), _b64: true }],
      },
    },
  }), "utf8");

  process.env.GM_CHANGE_STORE_V2 = "0";
  try {
    expect(store.changeStoreV2Enabled()).toBe(false);
    const token = undo.registerUndo(sid, [{
      kind: "restore", path: target, existed: true, data: Buffer.from("old"),
    }], "edit", root)!;
    expect(token).toBeTruthy();
    // 双写关闭 + 旧数据不导入
    expect(store.listChanges(sid).total).toBe(0);
    // 旧 undo 仍可正常工作
    expect(undo.undoToken(token, sid, root)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("old");
  } finally {
    delete process.env.GM_CHANGE_STORE_V2;
  }
  // 重新打开开关后，该会话的旧记录可被导入（旧 undo 里此时有 旧记录 + 本次 edit 两条）
  expect(store.changeStoreV2Enabled()).toBe(true);
  const after = store.listChanges(sid);
  expect(after.total).toBe(2);
  expect(after.changes.some((c) => c.label === "旧记录")).toBe(true);
  expect(after.changes.some((c) => c.label === "edit")).toBe(true);
});

test("store: 缺失 blob 时 getBlob 返回 null（不冒充空内容）", () => {
  const sid = newSid("miss");
  const root = tempRoot();
  const target = join(root, "a.txt");
  writeFileSync(target, "after\n", "utf8");
  const before = Buffer.from("before\n");
  undo.registerUndo(sid, [{
    kind: "restore", path: target, existed: true, data: before,
  }], "edit", root);
  const ch = store.listChanges(sid).changes[0];
  const f = ch.files[0];
  const hash = sha256(before);
  expect(f.before_ref).toBe(hash);
  expect(existsSync(blobFile(hash))).toBe(true);
  unlinkSync(blobFile(hash));
  expect(store.getBlob(hash)).toBeNull();
  expect(store.getBlob("not-a-hash")).toBeNull();
  // 记录仍在，由读接口 fail-closed
  const internal = store.getChangeFileInternal(sid, ch.id, f.id);
  expect(internal?.file.before_ref).toBe(hash);
});

test("store: 裁剪只动非 pending，且 GC 未引用 blob", () => {
  const sid = newSid("prune");
  const root = tempRoot();
  const acceptedTokens: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const p = join(root, `a${i}.txt`);
    writeFileSync(p, `accepted-${i}-${Date.now()}-${sid}\n`, "utf8");
    const tok = undo.registerUndo(sid, [addFileOp(p)], `add-${i}`, root)!;
    expect(tok).toBeTruthy();
    expect(undo.acceptToken(tok, sid)).toBe(true);
    acceptedTokens.push(tok);
  }
  const pendingTokens: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const p = join(root, `p${i}.txt`);
    writeFileSync(p, `pending-${i}-${Date.now()}-${sid}\n`, "utf8");
    pendingTokens.push(undo.registerUndo(sid, [addFileOp(p)], `pending-${i}`, root)!);
  }
  const res = store.pruneSessionChanges(sid, 2);
  expect(res.removed).toBe(3);
  expect(res.blobsRemoved).toBeGreaterThanOrEqual(3);

  expect(store.listChanges(sid, { status: "pending" }).total).toBe(2);
  expect(store.listChanges(sid, { status: "accepted" }).total).toBe(2);
  expect(store.listChanges(sid).total).toBe(4);
  // 被裁掉的 pending/accept 快照仍可通过旧 undo 使用
  for (const t of pendingTokens) {
    expect(undo.listUndoItems(sid).some((x) => x.token === t)).toBe(true);
  }
});

test("store: 会话隔离 + 删除会话变更并 GC", () => {
  const sidA = newSid("isoA");
  const sidB = newSid("isoB");
  const root = tempRoot();
  const pA = join(root, "a.txt");
  writeFileSync(pA, `isoA-${Date.now()}\n`, "utf8");
  undo.registerUndo(sidA, [addFileOp(pA)], "A1", root);
  const pA2 = join(root, "a2.txt");
  writeFileSync(pA2, `isoA2-${Date.now()}\n`, "utf8");
  undo.registerUndo(sidA, [addFileOp(pA2)], "A2", root);
  const pB = join(root, "b.txt");
  writeFileSync(pB, `isoB-${Date.now()}\n`, "utf8");
  undo.registerUndo(sidB, [addFileOp(pB)], "B1", root);

  const chA = store.listChanges(sidA).changes[0];
  expect(store.getChange(sidB, chA.id)).toBeNull();
  expect(store.listChanges(sidA).total).toBe(2);
  expect(store.listChanges(sidB).total).toBe(1);

  const del = store.deleteSessionChanges(sidA);
  expect(del.removed).toBe(2);
  expect(store.listChanges(sidA).total).toBe(0);
  expect(store.listChanges(sidB).total).toBe(1);
  const chB = store.listChanges(sidB).changes[0];
  expect(store.getBlob(chB.files[0].after_ref)?.length).toBeGreaterThan(0);
});

test("store: GC 清理无引用 blob 文件", () => {
  const orphanDir = resolve(store.changesBlobDir(), "zz");
  mkdirSync(orphanDir, { recursive: true });
  const orphan = resolve(orphanDir, "orphan-file");
  writeFileSync(orphan, "x");
  const removed = store.gcBlobs();
  expect(removed).toBeGreaterThanOrEqual(1);
  expect(existsSync(orphan)).toBe(false);
});

test("store: 分页 cursor 不重不漏 + 重启后仍可读取", () => {
  const sid = newSid("page");
  const root = tempRoot();
  for (let i = 0; i < 5; i += 1) {
    const p = join(root, `f${i}.txt`);
    writeFileSync(p, `page-${i}-${Date.now()}\n`, "utf8");
    undo.registerUndo(sid, [addFileOp(p)], `page-${i}`, root);
  }
  const seen: string[] = [];
  let cursor = "";
  for (let guard = 0; guard < 10; guard += 1) {
    const page = store.listChanges(sid, { limit: 2, cursor });
    const ids = page.changes.map((c) => c.id);
    seen.push(...ids);
    if (!page.next_cursor) break;
    cursor = page.next_cursor;
  }
  expect(seen.length).toBe(5);
  expect(new Set(seen).size).toBe(5);
  expect(store.listChanges(sid).total).toBe(5);

  // 模拟进程重启：关闭连接后重新打开仍能读取
  const beforeRestart = store.listChanges(sid);
  db.closeCurrent();
  const afterRestart = store.listChanges(sid);
  expect(afterRestart.total).toBe(beforeRestart.total);
  expect(afterRestart.changes[0].files[0].rel_path).toBe(beforeRestart.changes[0].files[0].rel_path);
  const ref = afterRestart.changes[0].files[0].after_ref;
  expect(store.getBlob(ref)?.length).toBeGreaterThan(0);
});
