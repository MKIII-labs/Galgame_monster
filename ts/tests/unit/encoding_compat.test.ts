/**
 * 编码兼容：LSP / LaTeX 读取 GB18030 源码时不能乱码；
 * 重命名写回必须保持原编码，不能把 GBK 文件悄悄改成 UTF-8。
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { readTextFile } from "../../apps/server/src/domain/agent/io.ts";
import { readText as lspReadText } from "../../apps/server/src/domain/lsp.ts";
import { outlineLatex } from "../../apps/server/src/domain/latex.ts";
import { writeText } from "../../apps/server/src/domain/agent/fsApi.ts";

test("GB18030 源码：LSP 读取与 LaTeX 大纲不乱码", () => {
  const root = mkdtempSync(join(tmpdir(), "gm-encoding-"));
  try {
    const py = join(root, "a.py");
    writeFileSync(py, iconv.encode("# 中文注释\nx = 1\n", "gb18030"));
    const file = readTextFile(py);
    expect(file.enc).toBe("gb18030");
    expect(file.text).toContain("中文注释");
    expect(lspReadText(py)).toContain("中文注释");

    const tex = join(root, "a.tex");
    writeFileSync(
      tex,
      iconv.encode("\\documentclass{article}\n\\begin{document}\n"
        + "\\section{中文章节}\n\\end{document}\n", "gb18030"),
    );
    const items = outlineLatex(root, "a.tex");
    expect(items[0]?.["name"]).toBe("中文章节");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("重命名写回保持原 GB18030 编码", () => {
  const root = mkdtempSync(join(tmpdir(), "gm-encoding-write-"));
  try {
    const py = join(root, "a.py");
    writeFileSync(py, iconv.encode("# 旧注释\nx = 1\n", "gb18030"));
    writeText(root, "a.py", "# 新注释\nx = 2\n");
    const raw = readFileSync(py);
    // 不应出现 UTF-8 中文的三字节序列，且能用 GB18030 正常解回
    expect(raw.includes(Buffer.from("新注释", "utf8"))).toBe(false);
    const text = iconv.decode(raw, "gb18030");
    expect(text).toContain("新注释");
    expect(text).toContain("x = 2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
