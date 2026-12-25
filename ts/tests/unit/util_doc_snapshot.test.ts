/**
 * doc_create（docx / xlsx / pptx / pdf）。
 *
 * 全部写临时目录，不碰真实 data/。
 * （旧影子 git 快照模块 snapshot.ts 已在 Phase 4 删除，跨会话历史统一走 ChangeStore。）
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import {
  MAX_SHEETS,
  cellXml,
  colName,
  docCreate,
  docxBytes,
  escapeXml,
  hasPdfCjkFont,
  normalizeBlocks,
  pdfBytes,
  pptxBytes,
  pptxSlides,
  xlsxBytes,
} from "../../apps/server/src/domain/agent/docCreate.ts";
const workDir = mkdtempSync(join(tmpdir(), "gm-doc-snap-"));

afterAll(() => {
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 上 git 句柄偶尔还没释放，残留临时目录不影响结果 */
  }
});

function unzip(bytes: Uint8Array): Record<string, string> {
  const files = unzipSync(bytes);
  const out: Record<string, string> = {};
  for (const [name, data] of Object.entries(files)) {
    out[name] = new TextDecoder("utf-8").decode(data);
  }
  return out;
}

describe("docCreate 纯函数", () => {
  test("escapeXml：去掉控制字符并转义 & < > \"", () => {
    expect(escapeXml('a&b<c>"d"')).toBe("a&amp;b&lt;c&gt;&quot;d&quot;");
    expect(escapeXml("x\u0000\u0008y\u000bz")).toBe("xyz");
    expect(escapeXml(null)).toBe("");
  });

  test("normalizeBlocks：字符串转段落、非对象丢弃、超限报错", () => {
    const out = normalizeBlocks(["纯文本", { type: "heading2", text: "标题" }, 42, null]);
    expect(out).toEqual([
      { type: "paragraph", text: "纯文本" },
      { type: "heading2", text: "标题" },
    ]);
    expect(() => normalizeBlocks(new Array(4001).fill("x"))).toThrow("blocks 太多");
  });

  test("colName / cellXml：列名与单元格类型", () => {
    expect([0, 25, 26, 27, 701].map(colName)).toEqual(["A", "Z", "AA", "AB", "ZZ"]);
    expect(cellXml("A1", 12.5)).toBe('<c r="A1"><v>12.5</v></c>');
    expect(cellXml("B1", true)).toBe('<c r="B1" t="b"><v>1</v></c>');
    expect(cellXml("C1", "a<b")).toBe(
      '<c r="C1" t="inlineStr"><is><t xml:space="preserve">a&lt;b</t></is></c>',
    );
    expect(cellXml("D1", "")).toBe("");
  });
});

describe("docCreate 各格式", () => {
  test("docx：标题 / 段落换行 / 表格 / 样式", () => {
    const files = unzip(docxBytes("周报", [
      { type: "heading2", text: "进展" },
      { type: "paragraph", text: "第一行\n第二行" },
      { type: "bullet", text: "甲\n乙" },
      { type: "table", rows: [["名称", "数量"], ["苹果", 3]] },
    ]));
    expect(Object.keys(files)).toContain("word/document.xml");
    expect(Object.keys(files)).toContain("word/styles.xml");
    const doc = files["word/document.xml"];
    expect(doc).toContain("周报");
    expect(doc).toContain("苹果");
    expect(doc).toContain("<w:tbl>");
    expect(doc).toContain("Heading2");
    expect(doc).toContain("<w:br/>");
    expect(files["word/styles.xml"]).toContain("TableGrid");
  });

  test("xlsx：sheet 名转义 / 数值 / 布尔 / inlineStr", () => {
    const files = unzip(xlsxBytes("统计", [{
      name: "统[计]",
      rows: [["项目", "值"], ["销量", 12.5], ["有效", true]],
    }]));
    expect(files["xl/workbook.xml"]).toContain('name="统_计_"');
    const sheet = files["xl/worksheets/sheet1.xml"];
    expect(sheet).toContain("inlineStr");
    expect(sheet).toContain("<v>12.5</v>");
    expect(sheet).toContain('t="b"');
  });

  test("xlsx：sheets 为空时回退 blocks 里的 table；上限与空内容报错", () => {
    const files = unzip(xlsxBytes("", undefined, [
      { type: "table", rows: [["a"]] },
    ]));
    expect(files["xl/workbook.xml"]).toContain('name="Sheet1"');
    expect(() => xlsxBytes("", [])).toThrow("xlsx 需要 sheets");
    const many = Array.from({ length: MAX_SHEETS + 1 }, (_, i) => ({ name: `S${i}` }));
    expect(() => xlsxBytes("", many)).toThrow("sheet 太多");
  });

  test("pptx：标题页 / 要点 / slide 分页", () => {
    const files = unzip(pptxBytes("封面", [
      { type: "heading2", text: "第一页" },
      { type: "bullet", text: "要点一\n要点二" },
      { type: "slide", title: "第三页", bullets: ["a", "b"] },
    ]));
    for (const name of [
      "[Content_Types].xml", "ppt/presentation.xml",
      "ppt/slideMasters/slideMaster1.xml", "ppt/slideLayouts/slideLayout1.xml",
      "ppt/theme/theme1.xml", "ppt/slides/slide1.xml",
      "ppt/slides/slide2.xml", "ppt/slides/slide3.xml",
    ]) {
      expect(Object.keys(files)).toContain(name);
    }
    expect(files["ppt/presentation.xml"]).toContain("<p:sldId ");
    expect(files["ppt/slides/slide2.xml"]).toContain("要点一");
    expect(files["ppt/slides/slide2.xml"]).toContain("要点二");
    expect(files["ppt/_rels/presentation.xml.rels"]).toContain("slides/slide3.xml");
    expect(() => pptxSlides("", [])).toThrow("pptx 没有内容");
  });

  test.skipIf(!hasPdfCjkFont())("pdf：以 %PDF 开头且能包含中文 / 表格", async () => {
    const data = await pdfBytes("测试报告", [
      { type: "paragraph", text: "正文一段中文。" },
      { type: "bullet", text: "要点一\n要点二" },
      { type: "table", rows: [["列1", "列2"], ["a", "b"]] },
    ]);
    expect(Buffer.from(data.subarray(0, 5)).toString("latin1")).toBe("%PDF-");
    expect(data.length).toBeGreaterThan(800);
  });
});

describe("docCreate 落盘", () => {
  test("扩展名 / 覆盖策略 / 生成与撤销条目", async () => {
    const root = join(workDir, "ws1");
    mkdirSync(root, { recursive: true });
    expect((await docCreate(root, { path: "a.txt", blocks: [] })).text).toContain("不支持");
    expect((await docCreate(root, { path: "b.docx", blocks: [] })).text).toContain("已生成");
    expect(existsSync(join(root, "b.docx"))).toBe(true);

    const again = await docCreate(root, { path: "b.docx", blocks: [{ text: "hi" }] });
    expect(again.text).toContain("已存在");
    expect(again.undo).toBeNull();

    const over = await docCreate(root, {
      path: "b.docx", overwrite: true, blocks: [{ text: "hi" }],
    });
    expect(over.text).toContain("已覆盖");
    expect(over.undo?.[0]).toBeTruthy();

    if (hasPdfCjkFont()) {
      const nested = await docCreate(root, { path: "out/报告.pdf", title: "报告", blocks: [] });
      expect(nested.text).toContain("PDF");
      expect(existsSync(join(root, "out", "报告.pdf"))).toBe(true);
    }
  });
});
