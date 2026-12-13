/**
 * PDF 页级读取：pdfPageSlice 返回页码、该页正文与整篇行号区间。
 *
 * 用运行时拼出的最小两页 PDF（Helvetica + ASCII 文本），不依赖仓库外的样本文件。
 */
import { describe, expect, test } from "bun:test";
import { pdfPageSlice } from "../../apps/server/src/domain/docparse.ts";

/** 拼一个两页的最小 PDF；每页一行文本，带正确 xref。 */
function makePdf(pageTexts: string[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: string[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (s: string): void => {
    parts.push(s);
    size += enc.encode(s).length;
  };
  const addObj = (n: number, body: string): void => {
    offsets[n] = size;
    push(`${n} 0 obj\n${body}\nendobj\n`);
  };

  push("%PDF-1.4\n");
  const kids = pageTexts.map((_, i) => `${3 + i * 2} 0 R`).join(" ");
  addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  addObj(2, `<< /Type /Pages /Kids [${kids}] /Count ${pageTexts.length} >>`);
  const fontN = 3 + pageTexts.length * 2;
  pageTexts.forEach((text, i) => {
    const pageN = 3 + i * 2;
    const contentN = pageN + 1;
    addObj(pageN, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] `
      + `/Resources << /Font << /F1 ${fontN} 0 R >> >> /Contents ${contentN} 0 R >>`);
    const stream = `BT /F1 12 Tf 20 150 Td (${text}) Tj ET\n`;
    addObj(contentN, `<< /Length ${enc.encode(stream).length} >>\nstream\n${stream}endstream`);
  });
  addObj(fontN, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  const xrefAt = size;
  push(`xref\n0 ${fontN + 1}\n`);
  push("0000000000 65535 f \n");
  for (let n = 1; n <= fontN; n += 1) {
    push(`${String(offsets[n] ?? 0).padStart(10, "0")} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${fontN + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return enc.encode(parts.join(""));
}

describe("pdfPageSlice", () => {
  test("按页返回正文与整篇行号区间", async () => {
    const raw = makePdf(["Page one Alpha", "Page two Beta"]);
    const p1 = await pdfPageSlice(raw, 1);
    const p2 = await pdfPageSlice(raw, 2);
    expect(p1).not.toBeNull();
    expect(p2).not.toBeNull();
    expect(p1!.page).toBe(1);
    expect(p1!.total).toBe(2);
    expect(p1!.text).toContain("Page one Alpha");
    expect(p2!.page).toBe(2);
    expect(p2!.text).toContain("Page two Beta");
    // 行号必须单调：第二页在第一页之后，且第一页从第 1 行开始
    expect(p1!.start_line).toBe(1);
    expect(p1!.end_line).toBeGreaterThanOrEqual(1);
    expect(p2!.start_line).toBeGreaterThan(p1!.end_line);
  });

  test("越界页码返回 null", async () => {
    const raw = makePdf(["only page"]);
    expect(await pdfPageSlice(raw, 0)).toBeNull();
    expect(await pdfPageSlice(raw, 9)).toBeNull();
  });
});
