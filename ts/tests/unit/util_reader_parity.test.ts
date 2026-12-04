/**
 * 阅读器单侧对齐：Word / PPT 段落流解析、块定位与查找、翻译分块纯函数、
 * 导出文件字节头。全部离线运行，不依赖网络与外部工具。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";

// 必须在导入 @gm/shared 之前指定临时数据目录（import 是静态提升的，所以用 await import）
const dataDir = mkdtempSync(join(tmpdir(), "gm-reader-parity-"));
process.env.GM_DATA_DIR = dataDir;

const reader = await import("../../apps/server/src/domain/reader.ts");
const translate = await import("../../apps/server/src/domain/reader_translate.ts");
const exporter = await import("../../apps/server/src/domain/reader_export.ts");

type Dict = Record<string, unknown>;

function zip(files: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) entries[k] = strToU8(v);
  return zipSync(entries);
}

function makeDocx(paras: string[]): Uint8Array {
  const body = paras.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join("");
  return zip({
    "word/document.xml": `<w:document><w:body>${body}</w:body></w:document>`,
  });
}

function makePptx(slides: string[][]): Uint8Array {
  const files: Record<string, string> = {};
  slides.forEach((texts, i) => {
    files[`ppt/slides/slide${i + 1}.xml`] = "<p:sld><p:sp>"
      + texts.map((t) => `<a:t>${t}</a:t>`).join("") + "</p:sp></p:sld>";
  });
  return zip(files);
}

afterAll(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 上句柄偶尔还没释放，残留临时目录不影响结论 */
  }
});

test("docx：按段落流解析，短文判标题，长文/句号结尾判正文", async () => {
  const fp = join(dataDir, "paper.docx");
  writeFileSync(fp, makeDocx([
    "Attention Is All You Need",
    "这是第一段正文，用来验证阅读流。",
    "这是第二段正文。",
  ]));
  const meta = await reader.parseDoc(fp, false, "paper.docx");
  const blocks = meta["blocks"] as Dict[];
  expect(meta["file_type"]).toBe("docx");
  expect(meta["pages"]).toBe(1);
  expect(meta["parsed_pages"]).toBe(1);
  expect(blocks.length).toBe(3);
  expect(blocks[0]["id"]).toMatch(/^d[0-9a-f]{10}$/);
  expect(blocks[0]["kind"]).toBe("heading");
  expect(blocks[0]["text"]).toBe("Attention Is All You Need");
  expect(blocks[1]["kind"]).toBe("text");
  expect(blocks[1]["page"]).toBe(1);
  expect(String(meta["warn"])).toContain("版面已降级");
  // 二次解析走同一缓存 key（数据目录可能被其它测试文件改写，只验证结果一致）
  const again = await reader.parseDoc(fp);
  expect(again["key"]).toBe(meta["key"]);
  expect(again["file_type"]).toBe("docx");
});

test("pptx：每页 <a:t> 抽成段落，伪分页 file_type 正确", async () => {
  const fp = join(dataDir, "deck.pptx");
  writeFileSync(fp, makePptx([
    ["标题", "正文一"],
    ["第二页标题"],
  ]));
  const meta = await reader.parseDoc(fp);
  const blocks = meta["blocks"] as Dict[];
  expect(meta["file_type"]).toBe("pptx");
  expect(meta["pages"]).toBe(1);
  expect(blocks.length).toBe(5);
  const texts = blocks.map((b) => String(b["text"]));
  expect(texts).toContain("标题");
  expect(texts).toContain("第二页标题");
});

test("损坏的 docx 明确报错而不是静默返回空", async () => {
  const fp = join(dataDir, "broken.docx");
  writeFileSync(fp, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  await expect(reader.parseDoc(fp)).rejects.toThrow("这个文档没提取到文本");
});

test("parseDocument 按扩展名分流；不支持的扩展名报错", async () => {
  const fp = join(dataDir, "paper.docx");
  const meta = await reader.parseDocument(fp);
  expect(meta["file_type"]).toBe("docx");
  await expect(reader.parseDocument(join(dataDir, "x.txt"))).rejects.toThrow(
    "只能打开 PDF / Word / PPT 文件",
  );
});

test("searchBlocks：归一化命中并映射回原文位置", () => {
  const meta: Dict = {
    blocks: [
      { id: "p1b1", page: 1, kind: "paragraph", text: "Hello\nReader World" },
      { id: "p1b2", page: 2, kind: "paragraph", text: "nothing here" },
    ],
  };
  const hit = reader.searchBlocks(meta, "helloreader");
  expect(hit["total"]).toBe(1);
  const items = hit["items"] as Dict[];
  expect(items[0]?.["block_id"]).toBe("p1b1");
  expect(String(items[0]?.["quote"])).toBe("Hello\nReader");
  const miss = reader.searchBlocks(meta, "machine learning");
  expect(miss["total"]).toBe(0);
});

test("翻译纯函数：输出解析 / 硬校验 / 标题编号补回 / 缓存 key", () => {
  expect(translate.parseTranslations('[{"i":1,"t":"你好"}]', 2)).toEqual({ 1: "你好" });
  expect(translate.parseTranslations("没有 JSON", 2)).toEqual({});
  expect(translate.validateTranslation("Hello world", "你好世界", "zh")).toBe("");
  expect(translate.validateTranslation("Hello world", "Hello world", "zh")).toBe("untranslated");
  expect(translate.validateTranslation("Hi", "", "zh")).toBe("empty");
  expect(translate.normalizeTranslation(
    { text: "1. Introduction", kind: "heading" }, "引言",
  )).toBe("1. 引言");
  // 与 Python 同口径：t_<lang>_<model>_rd5.json
  expect(translate.translationPath(join(dataDir, "a.pdf"), "zh")
    .endsWith("t_zh_chat_rd5.json")).toBe(true);
});

function pdfMeta(): Dict {
  return {
    version: 1, key: "k", name: "paper.pdf", pages: 1, parsed_pages: 1,
    sizes: [[420, 560]], scan_pages: [], filtered: 0, file_type: "pdf",
    blocks: [
      {
        id: "p1b1", page: 1, kind: "heading", level: 1,
        text: "Attention Is All You Need", rect: [40, 40, 380, 70], size: 18,
      },
      {
        id: "p1b2", page: 1, kind: "paragraph",
        text: "This is a paragraph.", rect: [40, 90, 380, 150], size: 11,
      },
    ],
  };
}

const TRS: Dict = { p1b1: "注意力就是你需要的一切", p1b2: "这是一段正文。" };

test("导出：mono / dual 仍是重排 PDF，Markdown 是纯文本", async () => {
  if (exporter.hasCjkFont()) {
    const mono = await exporter.exportDoc(pdfMeta(), TRS, "mono");
    expect(mono.ext).toBe("pdf");
    expect(mono.raw.subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect(mono.missing).toBe(0);

    const dual = await exporter.exportDoc(pdfMeta(), TRS, "dual");
    expect(dual.raw.subarray(0, 5).toString("utf8")).toBe("%PDF-");
  }

  const md = await exporter.exportDoc(pdfMeta(), TRS, "md");
  expect(md.ext).toBe("md");
  const text = md.raw.toString("utf8");
  expect(text.startsWith("# 注意力就是你需要的一切")).toBe(true);
  expect(text).toContain("> This is a paragraph.");
});

test.skipIf(!exporter.hasCjkFont())(
  "导出：layout-mono / layout-dual 按 rect 近似还原，字节头是 PDF", async () => {
  expect(exporter.hasLayoutRects(pdfMeta())).toBe(true);
  const mono = await exporter.exportDoc(pdfMeta(), TRS, "layout-mono");
  expect(mono.ext).toBe("pdf");
  expect(mono.raw.subarray(0, 5).toString("utf8")).toBe("%PDF-");
  expect(mono.missing).toBe(0);
  expect(Array.isArray(mono.warnings)).toBe(true);

  const dual = await exporter.exportDoc(pdfMeta(), TRS, "layout-dual");
  expect(dual.raw.subarray(0, 5).toString("utf8")).toBe("%PDF-");

  const partial = await exporter.exportDoc(pdfMeta(), { p1b1: "标题" }, "layout-mono");
  expect(partial.missing).toBe(1);
  expect((partial.warnings ?? []).join("")).toContain("没有译文");
});

test("导出：Word 段落流没有 rect，版式还原明确报错", async () => {
  const docMeta: Dict = {
    name: "paper.docx", pages: 1, file_type: "docx", sizes: [[595, 842]],
    blocks: [{ id: "d1", page: 1, kind: "text", text: "正文", rect: [] }],
  };
  expect(exporter.hasLayoutRects(docMeta)).toBe(false);
  await expect(exporter.exportDoc(docMeta, {}, "layout-mono"))
    .rejects.toThrow("没有原页坐标");
  // 重排 / Markdown 仍然可用
  const md = await exporter.exportDoc(docMeta, {}, "md");
  expect(md.ext).toBe("md");
});
