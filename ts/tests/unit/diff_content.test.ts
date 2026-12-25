/**
 * Phase 0 diff 文本读取：编码识别、二进制拒绝、大小上限。
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { decodeDiffBuffer, readDiffFile } from "../../apps/server/src/domain/diffContent.ts";

test("diffContent: UTF-8 / BOM / GB18030 解码与二进制识别", () => {
  const u = decodeDiffBuffer(Buffer.from("你好\n", "utf8"));
  expect(u.ok).toBe(true);
  expect(u.text).toBe("你好\n");
  expect(u.encoding).toBe("utf-8");

  const bom = decodeDiffBuffer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hi", "utf8")]));
  expect(bom.ok).toBe(true);
  expect(bom.text).toBe("hi");
  expect(bom.encoding).toBe("utf-8-sig");

  const gb = iconv.encode("中文测试", "gb18030");
  const g = decodeDiffBuffer(Buffer.from(gb));
  expect(g.ok).toBe(true);
  expect(g.text).toBe("中文测试");
  expect(g.encoding).toBe("gb18030");

  const bin = decodeDiffBuffer(Buffer.from([0x00, 0x01, 0x02, 0xff]));
  expect(bin.ok).toBe(false);
  expect(bin.binary).toBe(true);
  expect(bin.error).toContain("二进制");
});

test("diffContent: readDiffFile 超限/缺失/正常读取", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-diff-content-"));
  try {
    const p = join(dir, "a.txt");
    writeFileSync(p, "abcdef", "utf8");
    const ok = readDiffFile(p);
    expect(ok.ok).toBe(true);
    expect(ok.text).toBe("abcdef");
    const small = readDiffFile(p, 3);
    expect(small.ok).toBe(false);
    expect(small.tooLarge).toBe(true);
    const miss = readDiffFile(join(dir, "nope.txt"));
    expect(miss.ok).toBe(false);
    expect(miss.missing).toBe(true);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
