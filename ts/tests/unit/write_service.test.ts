/**
 * Phase 3 WriteService 回归：编码/行尾保持、原子写、冲突、二进制拒绝、
 * IDE 增删改移拷贝变更登记、Agent 写工具 undo、flag 回退、worktree 单 ChangeSet。
 */
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import iconv from "iconv-lite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ENV_DATA = mkdtempSync(join(tmpdir(), "gm-ws-data-"));
process.env.GM_DATA_DIR = ENV_DATA;
delete process.env.GM_CHANGE_STORE_V2;
delete process.env.GM_WRITE_SERVICE_V2;
const ws = await import("../../apps/server/src/domain/changes/writeService.ts");
const store = await import("../../apps/server/src/domain/changes/store.ts");
const undo = await import("../../apps/server/src/domain/agent/undoStore.ts");
const wt = await import("../../apps/server/src/domain/agent/writeTools.ts");
const fsApi = await import("../../apps/server/src/domain/agent/fsApi.ts");
const { replaceInSandbox } = await import("../../apps/server/src/domain/ideEdit.ts");
const db = await import("../../apps/server/src/domain/db.ts");

const roots: string[] = [];
function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "gm-ws-root-"));
  roots.push(d);
  return d;
}
let seq = 0;
function newSid(tag: string): string {
  seq += 1;
  return `ws_${tag}_${Date.now()}_${seq}`;
}
function ctxOf(sid: string, root: string, tool = "save") {
  return { sid, sandbox: root, actor: "ide", tool };
}
function changesOf(sid: string) {
  return store.listChanges(sid).changes;
}
function gb(text: string): Buffer {
  return iconv.encode(text, "gb18030");
}
function gbRead(p: string): string {
  return iconv.decode(readFileSync(p), "gb18030");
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

test("saveText：GB18030 + CRLF 保持，原子写无 tmp 残留，登记可撤销 ChangeSet", () => {
  const sid = newSid("save");
  const root = tempRoot();
  const file = join(root, "gbk.txt");
  const oldRaw = gb("第一行\r\n第二行\r\n");
  writeFileSync(file, oldRaw);
  const r = ws.saveText(ctxOf(sid, root), "gbk.txt", "新行\n第二行\n");
  expect(r.ok).toBe(true);
  expect(r.changed).toBe(true);
  expect(r.encoding).toBe("gb18030");
  expect(r.eol).toBe("crlf");
  expect(Boolean(r.token)).toBe(true);
  expect(gbRead(file)).toBe("新行\r\n第二行\r\n");
  expect(readdirSync(root).some((n) => n.endsWith(".tmp"))).toBe(false);

  const list = changesOf(sid);
  expect(list.length).toBe(1);
  expect(list[0].actor).toBe("ide");
  expect(list[0].tool).toBe("save");
  expect(list[0].meta["source"]).toBe("write_service");
  expect(list[0].files[0].rel_path).toBe("gbk.txt");
  expect(list[0].files[0].op).toBe("modify");

  expect(undo.undoToken(r.token!, sid, root)).toBe(true);
  expect(readFileSync(file).equals(oldRaw)).toBe(true);
});

test("saveText：UTF-8 BOM 保持；相同内容不重复登记", () => {
  const sid = newSid("bom");
  const root = tempRoot();
  const file = join(root, "bom.txt");
  writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a\n", "utf8")]));
  const r = ws.saveText(ctxOf(sid, root), "bom.txt", "a\nb\n");
  expect(r.ok && r.encoding === "utf-8-sig").toBe(true);
  const raw = readFileSync(file);
  expect(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf).toBe(true);
  expect(raw.subarray(3).toString("utf8")).toBe("a\nb\n");
  const before = changesOf(sid).length;
  const same = ws.saveText(ctxOf(sid, root), "bom.txt", "a\nb\n");
  expect(same.ok && same.changed === false && same.token === null).toBe(true);
  expect(changesOf(sid).length).toBe(before);
});

test("saveText：expectedSha / base_mtime 冲突不写盘且不登记", () => {
  const sid = newSid("conflict");
  const root = tempRoot();
  const file = join(root, "c.txt");
  writeFileSync(file, "v1\n", "utf8");
  const badSha = ws.saveText(ctxOf(sid, root), "c.txt", "v2\n", { expectedSha: "deadbeef" });
  expect(badSha.ok).toBe(false);
  expect(badSha.conflict).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("v1\n");
  expect(changesOf(sid).length).toBe(0);

  const badMtime = ws.saveText(ctxOf(sid, root), "c.txt", "v2\n", { baseMtime: 0 });
  expect(badMtime.ok).toBe(false);
  expect(badMtime.conflict).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("v1\n");

  const sha = createHash("sha256").update(Buffer.from("v1\n")).digest("hex");
  const good = ws.saveText(ctxOf(sid, root), "c.txt", "v2\n", { expectedSha: sha });
  expect(good.ok && good.changed).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("v2\n");
  expect(changesOf(sid).length).toBe(1);
});

test("二进制拒绝：saveText / write_file / edit_file 不改原字节", () => {
  const sid = newSid("bin");
  const root = tempRoot();
  const file = join(root, "bin.dat");
  const raw = Buffer.from([0, 1, 2, 3, 0xff]);
  writeFileSync(file, raw);
  const r = ws.saveText(ctxOf(sid, root), "bin.dat", "text");
  expect(r.ok).toBe(false);
  expect(r.code).toBe("BINARY");
  expect(readFileSync(file).equals(raw)).toBe(true);

  const w = wt.runWriteTool(root, "write_file", { path: "bin.dat", content: "text" });
  expect(String(w?.text)).toContain("二进制");
  expect(w?.undo).toBeNull();
  expect(readFileSync(file).equals(raw)).toBe(true);

  const e = wt.runWriteTool(root, "edit_file", { path: "bin.dat", old: "a", new: "b" });
  expect(String(e?.text)).toContain("二进制");
  expect(readFileSync(file).equals(raw)).toBe(true);
});

test("write_file / edit_file：覆盖已有文件保持原编码与 CRLF；edit 可匹配 LF 参数", () => {
  const root = tempRoot();
  const file = join(root, "note.txt");
  writeFileSync(file, gb("line1\r\nline2\r\n"));
  const w = wt.runWriteTool(root, "write_file", { path: "note.txt", content: "A\nB\n" });
  expect(w?.undo?.length).toBe(1);
  expect(gbRead(file)).toBe("A\r\nB\r\n");
  expect(iconv.decode((w!.undo![0] as { data: Buffer }).data, "gb18030")).toBe("line1\r\nline2\r\n");

  const e = wt.runWriteTool(root, "edit_file", {
    path: "note.txt", old: "A\nB", new: "A\nB2\nC",
  });
  expect(String(e?.text)).toContain("已修改");
  expect(gbRead(file)).toBe("A\r\nB2\r\nC\r\n");
});

test("copy_file 覆盖与新建都返回 undo；撤回恢复目标原状", () => {
  const sid = newSid("copy");
  const root = tempRoot();
  writeFileSync(join(root, "src.txt"), "src\n");
  writeFileSync(join(root, "dst.txt"), "old\n");
  const r1 = wt.runWriteTool(root, "copy_file", { path: "x", from: "src.txt", to: "dst.txt", overwrite: true });
  expect(r1?.text).toContain("已复制");
  expect(r1?.undo?.length).toBe(1);
  expect(readFileSync(join(root, "dst.txt"), "utf8")).toBe("src\n");
  const t1 = undo.registerUndo(sid, r1!.undo, "copy_file", root)!;
  expect(undo.undoToken(t1, sid, root)).toBe(true);
  expect(readFileSync(join(root, "dst.txt"), "utf8")).toBe("old\n");

  const r2 = wt.runWriteTool(root, "copy_file", { from: "src.txt", to: "new.txt" });
  expect(r2?.undo?.length).toBe(1);
  const t2 = undo.registerUndo(sid, r2!.undo, "copy_file", root)!;
  expect(undo.undoToken(t2, sid, root)).toBe(true);
  expect(existsSync(join(root, "new.txt"))).toBe(false);
});

test("IDE create / rename / move / copy(目录) / delete(递归) 产生 ChangeSet 且可撤回", () => {
  const sid = newSid("ide");
  const root = tempRoot();
  const ctx = ctxOf(sid, root, "ops");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "a.txt"), "A\n");
  writeFileSync(join(root, "sub", "b.txt"), "B\n");

  const c1 = ws.createEntry(ctx, "new.txt", false);
  expect(Boolean(c1.token)).toBe(true);
  expect(existsSync(join(root, "new.txt"))).toBe(true);
  expect(undo.undoToken(c1.token!, sid, root)).toBe(true);
  expect(existsSync(join(root, "new.txt"))).toBe(false);

  const c2 = ws.createEntry(ctx, "d1", true);
  expect(existsSync(join(root, "d1"))).toBe(true);
  expect(undo.undoToken(c2.token!, sid, root)).toBe(true);
  expect(existsSync(join(root, "d1"))).toBe(false);

  const rn = ws.renameEntry(ctx, "a.txt", "a2.txt");
  expect(Boolean(rn.token)).toBe(true);
  expect(existsSync(join(root, "a2.txt"))).toBe(true);
  const rnChange = changesOf(sid).find((c) => c.files.some((f) => f.op === "rename"))!;
  expect(Boolean(rnChange)).toBe(true);
  expect(undo.undoToken(rn.token!, sid, root)).toBe(true);
  expect(existsSync(join(root, "a.txt"))).toBe(true);

  const mv = ws.moveEntry(ctx, "a.txt", "sub");
  expect(mv.path).toBe("sub/a.txt");
  expect(Boolean(mv.token)).toBe(true);
  expect(undo.undoToken(mv.token!, sid, root)).toBe(true);
  expect(existsSync(join(root, "a.txt"))).toBe(true);

  const cp = ws.copyEntry(ctx, "sub", ".");
  expect(Boolean(cp.token)).toBe(true);
  expect(existsSync(resolve(root, cp.path, "b.txt"))).toBe(true);
  expect(undo.undoToken(cp.token!, sid, root)).toBe(true);
  expect(existsSync(resolve(root, cp.path))).toBe(false);

  const del = ws.deleteEntry(ctx, "sub", true);
  expect(Boolean(del.token)).toBe(true);
  expect(existsSync(join(root, "sub"))).toBe(false);
  expect(undo.undoToken(del.token!, sid, root)).toBe(true);
  expect(readFileSync(join(root, "sub", "b.txt"), "utf8")).toBe("B\n");
});

test("GM_WRITE_SERVICE_V2=0：回退旧实现，不产生新 ChangeSet", () => {
  const sid = newSid("flag");
  const root = tempRoot();
  process.env.GM_WRITE_SERVICE_V2 = "0";
  try {
    const save = ws.saveText(ctxOf(sid, root), "f.txt", "hello\n");
    expect(save.ok).toBe(true);
    expect(save.token).toBeNull();
    expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("hello\n");
    const mk = ws.createEntry(ctxOf(sid, root, "new"), "g.txt", false);
    expect(mk.token).toBeNull();
    expect(existsSync(join(root, "g.txt"))).toBe(true);
    expect(changesOf(sid).length).toBe(0);
  } finally {
    delete process.env.GM_WRITE_SERVICE_V2;
  }
});

test("replaceInSandbox / writeText：GB18030 + CRLF 保持，登记 actor/tool", () => {
  const sid = newSid("replace");
  const root = tempRoot();
  const file = join(root, "gbk.txt");
  const oldRaw = gb("你好\r\nhello\r\n");
  writeFileSync(file, oldRaw);
  const res = replaceInSandbox({
    sid, sandbox: root, query: "hello", regex: false, caseSensitive: true,
    replacement: "hi\nthere", glob: "", dryRun: false,
  });
  expect(res["ok"]).toBe(true);
  expect(res["total"]).toBe(1);
  expect(gbRead(file)).toBe("你好\r\nhi\r\nthere\r\n");
  const list = changesOf(sid);
  const c = list.find((x) => x.tool === "replace");
  expect(Boolean(c)).toBe(true);
  expect(c?.actor).toBe("ide");
  expect(undo.undoToken(String(res["token"]), sid, root)).toBe(true);
  expect(readFileSync(file).equals(oldRaw)).toBe(true);

  const saved = fsApi.writeText(root, "gbk.txt", "x\ny\n");
  expect(saved.encoding).toBe("gb18030");
  expect(gbRead(file)).toBe("x\r\ny\r\n");
  const bin = join(root, "b.dat");
  writeFileSync(bin, Buffer.from([0, 1, 2]));
  expect(() => fsApi.writeText(root, "b.dat", "text")).toThrow(/二进制/);
  expect(readFileSync(bin).equals(Buffer.from([0, 1, 2]))).toBe(true);
});

test("worktree 批量回写：一个 ChangeSet 多文件 + actor/tool/turn 元数据", () => {
  const sid = newSid("wt");
  const root = tempRoot();
  writeFileSync(join(root, "a.txt"), "A2\n");
  writeFileSync(join(root, "b.txt"), "B2\n");
  const ops = [
    { kind: "restore" as const, path: join(root, "a.txt"), existed: true, data: Buffer.from("A1\n") },
    { kind: "restore" as const, path: join(root, "b.txt"), existed: false, data: Buffer.alloc(0) },
  ];
  const token = undo.registerUndo(sid, ops, "worktree 回写：reviewer", root, {
    _actor: "worktree", _tool: "apply_worktree", _turn: 7,
  })!;
  expect(Boolean(token)).toBe(true);
  const list = changesOf(sid);
  expect(list.length).toBe(1);
  expect(list[0].actor).toBe("worktree");
  expect(list[0].tool).toBe("apply_worktree");
  expect(list[0].turn).toBe(7);
  expect(list[0].files.length).toBe(2);
  expect(list[0].files.map((f) => f.op).sort()).toEqual(["add", "modify"]);
});
