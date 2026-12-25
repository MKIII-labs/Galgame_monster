/**
 * Git -z 输出与 unified patch 解析（Phase 4）：空格 / 中文 / 引号 / 重命名 / 二进制。
 */
import { expect, test } from "bun:test";
import { parseNameStatus, parsePatchChunk } from "../../apps/server/src/domain/git.ts";

function z(...parts: string[]): Buffer {
  return Buffer.from(parts.join("\0") + "\0", "utf8");
}

test("parseNameStatus：空格 / 中文 / 重命名 / 删除", () => {
  const out = parseNameStatus(z("A", "new file.txt", "R100", "a b.txt", "renamed 文件.txt", "D", "中文.txt"));
  expect(out).toEqual([
    { status: "A", oldPath: "", path: "new file.txt" },
    { status: "R", oldPath: "a b.txt", path: "renamed 文件.txt" },
    { status: "D", oldPath: "", path: "中文.txt" },
  ]);
});

test("parsePatchChunk：hunk 增删 / 上下文 / gap_before / 统计", () => {
  const chunk = [
    "diff --git a/a b.txt b/a b.txt",
    "index 111..222 100644",
    "--- a/a b.txt",
    "+++ b/a b.txt",
    "@@ -1,3 +1,3 @@",
    " keep",
    "-old line",
    "+new line",
    " tail",
    "@@ -10,2 +10,1 @@",
    "-gone",
    " last",
    "",
  ].join("\n");
  const parsed = parsePatchChunk(chunk);
  expect(parsed.binary).toBe(false);
  expect(parsed.adds).toBe(1);
  expect(parsed.dels).toBe(2);
  expect(parsed.hunks.length).toBe(2);
  expect(parsed.hunks[0]).toMatchObject({ old_start: 1, new_start: 1, gap_before: 0 });
  expect(parsed.hunks[0].old_kinds).toEqual(["ctx", "del", "ctx"]);
  expect(parsed.hunks[0].new_kinds).toEqual(["ctx", "ins", "ctx"]);
  expect(parsed.hunks[1].gap_before).toBe(6);
});

test("parsePatchChunk：纯重命名无 hunk；二进制检测", () => {
  const rename = parsePatchChunk("diff --git a/a b b/c\nsimilarity index 100%\nrename from a b\nrename to c\n");
  expect(rename.hunks.length).toBe(0);
  expect(rename.adds).toBe(0);
  const bin = parsePatchChunk("diff --git a/x.bin b/x.bin\nBinary files a/x.bin and b/x.bin differ\n");
  expect(bin.binary).toBe(true);
});
