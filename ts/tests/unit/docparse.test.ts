/**
 * 文档解析：xlsx / pptx / csv / tsv / 媒体拒绝（对齐 app/docparse.py 的对应分支）。
 */
import { expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { extract } from "../../apps/server/src/domain/docparse.ts";

function zip(files: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) entries[k] = strToU8(v);
  return zipSync(entries);
}

test("xlsx：共享字符串 + 数值单元格", async () => {
  const raw = zip({
    "xl/sharedStrings.xml": "<sst><si><t>姓名</t></si><si><t>分数</t></si>"
      + "<si><t>张三</t></si></sst>",
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData>"
      + '<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>'
      + '<row><c t="s"><v>2</v></c><c><v>95</v></c></row>'
      + "</sheetData></worksheet>",
  });
  const out = await extract("a.xlsx", raw);
  expect(out.text).toContain("### 工作表 1");
  expect(out.text).toContain("姓名\t分数");
  expect(out.text).toContain("张三\t95");
  expect(out.warn).toBe("");
});

test("pptx：多页取 <a:t>，空页标注", async () => {
  const raw = zip({
    "ppt/slides/slide1.xml": "<p:sld><a:t>标题</a:t><a:t>第二行</a:t></p:sld>",
    "ppt/slides/slide2.xml": "<p:sld><p:sp/></p:sld>",
  });
  const out = await extract("a.pptx", raw);
  expect(out.text).toContain("### 幻灯片 1");
  expect(out.text).toContain("标题\n第二行");
  expect(out.text).toContain("### 幻灯片 2\n（本页无文本）");
});

test("pptx：全空时明确拒绝", async () => {
  const raw = zip({ "ppt/slides/slide1.xml": "<p:sld><p:sp/></p:sld>" });
  const out = await extract("a.pptx", raw);
  expect(out.text).toBeNull();
  expect(out.warn).toContain("没有可提取的文本");
});

test("csv / tsv 转 Markdown 表格", async () => {
  const csv = new TextEncoder().encode("a,b\n1,2\n3,4\n");
  const out = await extract("a.csv", csv);
  expect(out.text).toContain("| a | b |");
  expect(out.text).toContain("| 1 | 2 |");
  expect(out.text).toContain("| 3 | 4 |");
  expect(out.warn).toBe("");

  const tsv = new TextEncoder().encode("x\ty\n5\t6\n");
  const tsvOut = await extract("a.tsv", tsv);
  expect(tsvOut.text).toContain("| x | y |");
  expect(tsvOut.text).toContain("| 5 | 6 |");
});

test("csv：超过行列上限给提示", async () => {
  const lines = ["h1,h2"];
  for (let i = 0; i < 205; i += 1) lines.push(`${i},${i}`);
  const out = await extract("a.csv", new TextEncoder().encode(lines.join("\n")));
  expect(out.warn).toContain("只显示了前 200 行");
  expect(out.text).toContain("（表格共 206 行");
});

test("csv：引号与转义", async () => {
  const csv = new TextEncoder().encode('a,b\n"x,1","he said ""ok"""\n');
  const out = await extract("a.csv", csv);
  expect(out.text).toContain("| x,1 | he said \"ok\" |");
});

test("音视频与旧版 Office 明确拒绝", async () => {
  const media = await extract("a.mp4", new Uint8Array([1, 2, 3]));
  expect(media.text).toBeNull();
  expect(media.warn).toContain("音频 / 视频");
  const legacy = await extract("a.doc", new TextEncoder().encode("abc"));
  expect(legacy.text).toBeNull();
  expect(legacy.warn).toContain("旧版 Office");
});

test("损坏的 xlsx 给出解析失败", async () => {
  const out = await extract("a.xlsx", new Uint8Array([1, 2, 3, 4]));
  expect(out.text).toBeNull();
  expect(out.warn).toContain("xlsx 解析失败");
});
