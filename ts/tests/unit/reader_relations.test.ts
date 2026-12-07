/**
 * 阅读器关系抽取单测：图注关联、跨页低置信、表注、公式编号、
 * 正文交叉引用与方括号引用展开。
 */
import { expect, test } from "bun:test";
import { buildRelations } from "../../apps/server/src/domain/reader_relations.ts";

type Dict = Record<string, unknown>;

test("图注关联同页最近的 figure，并写 number / caption_for", () => {
  const blocks: Dict[] = [
    { id: "f1", page: 3, kind: "figure", rect: [60, 100, 300, 200] },
    { id: "f2", page: 3, kind: "figure", rect: [60, 600, 300, 700] },
    {
      id: "c1", page: 3, kind: "text", role: "caption",
      text: "Figure 3. System overview", rect: [60, 210, 300, 240],
    },
  ];

  const info = buildRelations(blocks);

  expect(blocks[0]["number"]).toBe("3");
  expect(blocks[0]["confidence"]).toBe("high");
  expect(blocks[2]["caption_for"]).toBe("f1");
  expect(info.figures.length).toBe(2);
  expect(info.links.length).toBeGreaterThanOrEqual(0);
});

test("同页找不到 figure 时看下一页，置信度记 low", () => {
  const blocks: Dict[] = [
    { id: "f9", page: 4, kind: "figure", rect: [60, 100, 300, 200] },
    {
      id: "c9", page: 3, kind: "text",
      text: "Fig. 1. Cross-page caption", rect: [60, 700, 300, 730],
    },
  ];

  const info = buildRelations(blocks);

  expect(blocks[0]["number"]).toBe("1");
  expect(blocks[1]["caption_for"]).toBe("f9");
  expect(blocks[1]["confidence"]).toBe("low");
  expect(info.figures[0]["number"]).toBe("1");
});

test("Table 图注写编号并关联 table 块", () => {
  const blocks: Dict[] = [
    { id: "t1", page: 2, kind: "table", rect: [60, 400, 500, 600] },
    {
      id: "tc1", page: 2, kind: "text",
      text: "Table 2. Results by group", rect: [60, 610, 500, 640],
    },
  ];

  const info = buildRelations(blocks);

  expect(blocks[0]["number"]).toBe("2");
  expect(blocks[0]["confidence"]).toBe("high");
  expect(blocks[1]["caption_for"]).toBe("t1");
  expect(info.tables.length).toBe(1);
});

test("没有 table 块时只记录 caption 条目", () => {
  const blocks: Dict[] = [
    { id: "tc2", page: 8, kind: "text", role: "caption", text: "Table 5. Results" },
  ];

  const info = buildRelations(blocks);

  expect(info.tables.length).toBe(1);
  expect(info.tables[0]["number"]).toBe("5");
  expect(info.tables[0]["kind"]).toBe("caption");
});

test("文本块末尾 (5) 解析为 equation_number 并收集 equations", () => {
  const blocks: Dict[] = [
    { id: "eq1", page: 5, kind: "text", text: "E = mc^2 (5)" },
  ];

  const info = buildRelations(blocks);

  expect(blocks[0]["equation_number"]).toBe("5");
  expect(info.equations.length).toBe(1);
  expect(info.equations[0]["id"]).toBe("eq1");
});

test("正文 Figure 3 / Table 2 / Eq. (5) 产生 ref_ids 与 links", () => {
  const blocks: Dict[] = [
    { id: "f1", page: 3, kind: "figure", rect: [60, 100, 300, 200] },
    {
      id: "c1", page: 3, kind: "text",
      text: "Figure 3. Overview", rect: [60, 210, 300, 240],
    },
    { id: "t1", page: 3, kind: "table", rect: [60, 400, 500, 600] },
    {
      id: "tc1", page: 3, kind: "text",
      text: "Table 2. Data", rect: [60, 610, 500, 640],
    },
    { id: "eq1", page: 5, kind: "text", text: "E = mc^2 (5)" },
    {
      id: "p6b1", page: 6, kind: "text",
      text: "See Figure 3, Table 2 and Eq. (5) for details.",
    },
  ];

  const info = buildRelations(blocks);
  const refIds = blocks[5]["ref_ids"] as string[];

  expect(refIds).toContain("f1");
  expect(refIds).toContain("t1");
  expect(refIds).toContain("eq1");

  const kinds = info.links
    .filter((link) => link["from"] === "p6b1")
    .map((link) => link["kind"])
    .sort();
  expect(kinds).toEqual(["equation", "figure", "table"]);
});

test("方括号引用解析单个数字与区间", () => {
  const blocks: Dict[] = [
    {
      id: "p1", page: 1, kind: "text",
      text: "Prior work [12] and follow-ups [3–5] agree.",
    },
  ];

  const info = buildRelations(blocks);

  expect(blocks[0]["cites"]).toEqual([3, 4, 5, 12]);
  expect(info.citations.find((c) => c["number"] === 12)?.["count"]).toBe(1);
  expect(info.citations.find((c) => c["number"] === 4)?.["count"]).toBe(1);
});

test("空输入不抛异常", () => {
  expect(() => buildRelations([])).not.toThrow();
  const info = buildRelations([]);
  expect(info.figures).toEqual([]);
  expect(info.citations).toEqual([]);
});
