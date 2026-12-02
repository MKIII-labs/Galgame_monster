/**
 * docparse：扫描件 PDF 的 OCR 回调接线。
 *
 * 无文本层的 PDF + 传入 ocr() → 返回识别正文；不传 → 明确提示。
 */
import { describe, expect, test } from "bun:test";
import { extract } from "../../apps/server/src/domain/docparse.ts";

/** 一页空白 PDF：没有文本层，但能被 pdfjs 正常解析。 */
function blankPdf(): Uint8Array {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << >> >>",
    "<< /Length 0 >>\nstream\n\nendstream",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

describe("docparse OCR", () => {
  test("扫描件：传入 ocr 时返回识别正文", async () => {
    let called = 0;
    const res = await extract("scan.pdf", blankPdf(), async () => {
      called += 1;
      return ["【第 1 页】\n识别的正文", "已用视觉模型识别：成功 1 页。", 1];
    });
    expect(called).toBe(1);
    expect(res.text).toBe("【第 1 页】\n识别的正文");
    expect(res.warn).toContain("成功 1 页");
  });

  test("扫描件：不传 ocr 时给出明确提示", async () => {
    const res = await extract("scan.pdf", blankPdf());
    expect(res.text).toBeNull();
    expect(res.warn).toContain("没有可提取的文本层");
  });

  test("非 PDF 不触发 ocr", async () => {
    let called = 0;
    const res = await extract("a.txt", new TextEncoder().encode("纯文本"), async () => {
      called += 1;
      return ["", "", 0];
    });
    expect(called).toBe(0);
    expect(res.text).toBe("纯文本");
  });
});
