/**
 * lsp_calls：文件不存在时给出明确错误，不启动语言服务。
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callsText } from "../../apps/server/src/domain/lsp.ts";

test("lsp_calls：文件不存在返回 ❌ 文案", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-lsp-calls-"));
  try {
    const [text, err] = await callsText(dir, join(dir, "missing.ts"), 1, 0, "", "outgoing");
    expect(err).toBe("");
    expect(text).toContain("文件不存在");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
