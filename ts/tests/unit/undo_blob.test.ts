/**
 * undo 大快照：超过 4MB 不再整条丢弃，改走内容寻址 blob，重启后仍可撤销。
 * 必须在导入模块前指定临时数据目录，避免碰到真实 data/。
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA = mkdtempSync(join(tmpdir(), "gm-undo-"));
process.env.GM_DATA_DIR = DATA;

const undo = await import("../../apps/server/src/domain/agent/undoStore.ts");

test("小快照仍内联 base64，大快照转 blob", () => {
  const small = Buffer.from("hello");
  const encSmall = undo.encOp(
    { kind: "restore", path: "a.txt", existed: true, data: small }, "sid-small",
  )!;
  expect(typeof encSmall["data"]).toBe("string");

  const big = Buffer.alloc(5 * 1024 * 1024, 7);
  const encBig = undo.encOp(
    { kind: "restore", path: "b.txt", existed: true, data: big }, "sid-big",
  )!;
  expect(typeof encBig["data"]).toBe("object");
  expect((encBig["data"] as Record<string, unknown>)["$size"]).toBe(big.length);

  const dec = undo.decOp(encBig, "sid-big") as { data: Buffer };
  expect(dec.data.length).toBe(big.length);
  expect(dec.data[12345]).toBe(7);
});

test("大快照落盘后重新加载仍能取回内容", () => {
  try {
    const sid = "unit-undo-" + Date.now();
    const big = Buffer.alloc(5 * 1024 * 1024, 9);
    undo.resetUndo();
    const token = undo.registerUndo(sid, [{
      kind: "restore", path: join(DATA, "big.txt"), existed: true, data: big,
    }], "写大文件");
    expect(token).toBeTruthy();

    // 模拟进程重启：清空内存后从磁盘恢复
    undo.resetUndo();
    undo.ensureUndoLoaded(sid);
    const items = undo.listUndoItems(sid);
    expect(items.length).toBe(1);
    const op = items[0].ops[0] as { data: Buffer };
    expect(op.data.length).toBe(big.length);
    expect(op.data[100]).toBe(9);
  } finally {
    undo.resetUndo();
    rmSync(DATA, { recursive: true, force: true });
  }
});
