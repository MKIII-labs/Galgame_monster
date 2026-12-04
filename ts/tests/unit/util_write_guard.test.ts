import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReadBeforeWrite, rememberRead } from "../../apps/server/src/domain/agent/writeTracking.ts";
import { judgeWrite } from "../../apps/server/src/domain/agent/approvals.ts";

const root = mkdtempSync(join(tmpdir(), "gm-write-guard-"));
mkdirSync(join(root, "sub"), { recursive: true });
writeFileSync(join(root, "a.txt"), "a");
writeFileSync(join(root, "b.txt"), "b");
writeFileSync(join(root, "c.txt"), "c");
writeFileSync(join(root, "d.txt"), "d");
writeFileSync(join(root, "sub", "a.txt"), "old");

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* Windows 句柄偶尔延迟释放 */
  }
});

describe("覆盖型写入的写前读与审批", () => {
  test("copy_file / download_file / recover_file 覆盖已有文件前要求先读", () => {
    expect(checkReadBeforeWrite(root, "copy_file", { from: "a.txt", to: "b.txt" }))
      .not.toBe("");
    rememberRead(root, join(root, "b.txt"));
    expect(checkReadBeforeWrite(root, "copy_file", { from: "a.txt", to: "b.txt" })).toBe("");

    expect(checkReadBeforeWrite(root, "download_file", { path: "c.txt" })).not.toBe("");
    rememberRead(root, join(root, "c.txt"));
    expect(checkReadBeforeWrite(root, "download_file", { path: "c.txt" })).toBe("");

    expect(checkReadBeforeWrite(root, "recover_file", { path: "d.txt" })).not.toBe("");
    rememberRead(root, join(root, "d.txt"));
    expect(checkReadBeforeWrite(root, "recover_file", { path: "d.txt" })).toBe("");
  });

  test("copy_file 目标是目录时按目录内的同名文件判断", () => {
    rememberRead(root, join(root, "sub", "a.txt"));
    expect(checkReadBeforeWrite(root, "copy_file", { from: "a.txt", to: "sub" })).toBe("");
  });

  test("ai 档：overwrite 覆盖与恢复历史版本要询问", () => {
    expect(judgeWrite(root, "copy_file", { from: "a.txt", to: "b.txt", overwrite: true }, "ai")[0])
      .toBe("ask");
    expect(judgeWrite(root, "copy_file", { from: "a.txt", to: "b.txt" }, "ai")[0])
      .toBe("allow");
    expect(judgeWrite(root, "download_file", { path: "b.txt", overwrite: true }, "ai")[0])
      .toBe("ask");
    expect(judgeWrite(root, "recover_file", { path: "a.txt" }, "ai")[0]).toBe("ask");
    expect(judgeWrite(root, "recover_file", { path: "a.txt", dry_run: true }, "ai")[0])
      .toBe("allow");
  });
});
