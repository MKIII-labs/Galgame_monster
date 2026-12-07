/**
 * 阅读器结构分析：标题编号 / 层级 / 章节路径 / 分组 / 角色。
 * 规则全部确定性，不依赖模型。
 */
import { expect, test } from "bun:test";
import { analyzeStructure } from "../../apps/server/src/domain/reader_structure.ts";

type Dict = Record<string, unknown>;

function heading(text: string, extra: Dict = {}): Dict {
  return { kind: "heading", text, page: 1, ...extra };
}

function text(s: string): Dict {
  return { kind: "text", text: s, page: 1 };
}

test("三级编号标题：level 与 section_path 链正确", () => {
  const blocks = [
    heading("1 Introduction", { id: "h1" }),
    text("intro"),
    heading("1.1 Background", { id: "h2" }),
    heading("1.1.1 Details", { id: "h3" }),
    text("detail"),
  ];
  const info = analyzeStructure(blocks);

  expect(info.sections.map((s) => s.level)).toEqual([1, 2, 3]);
  expect(info.sections.map((s) => s.number)).toEqual(["1", "1.1", "1.1.1"]);
  expect(blocks[0]["level"]).toBe(1);
  expect(blocks[2]["level"]).toBe(2);
  expect(blocks[3]["level"]).toBe(3);
  expect(blocks[4]["section_path"]).toEqual([
    "1 Introduction",
    "1.1 Background",
    "1.1.1 Details",
  ]);
  expect(info.sections[2]?.path).toEqual([
    "1 Introduction",
    "1.1 Background",
    "1.1.1 Details",
  ]);
});

test("无编号标题沿用已有 level；点号 / 字母编号可识别", () => {
  const blocks = [
    heading("Overview", { level: 3 }),
    heading("Notes", { level: 9 }),
    heading("Misc"),
    heading("A.1 Experimental Setup."),
    heading("2. Method."),
  ];
  analyzeStructure(blocks);

  expect(blocks[0]["number"]).toBe("");
  expect(blocks[0]["level"]).toBe(3);
  expect(blocks[1]["level"]).toBe(3);
  expect(blocks[2]["level"]).toBe(2);
  expect(blocks[3]["number"]).toBe("A.1");
  expect(blocks[3]["level"]).toBe(2);
  expect(blocks[4]["number"]).toBe("2");
});

test("Abstract / Keywords 角色向下传递到下一个标题", () => {
  const blocks = [
    heading("Abstract"),
    text("本文提出……"),
    { kind: "figure", text: "图 1" },
    heading("Keywords"),
    text("大模型, 结构分析"),
    { kind: "figure", text: "图 2", role: "caption" },
    heading("1 Introduction"),
    text("正文开始"),
  ];
  analyzeStructure(blocks);

  expect(blocks[0]["role"]).toBe("abstract");
  expect(blocks[1]["role"]).toBe("abstract");
  expect(blocks[2]["role"]).toBe("abstract");
  expect(blocks[3]["role"]).toBe("keywords");
  expect(blocks[4]["role"]).toBe("keywords");
  // 已有 caption 不被覆盖。
  expect(blocks[5]["role"]).toBe("caption");
  expect(blocks[6]["role"]).toBeUndefined();
  expect(blocks[7]["role"]).toBeUndefined();
});

test("theorem / proof 角色识别", () => {
  const blocks = [
    text("Theorem 1. For any x ..."),
    { kind: "list", text: "Proof. Trivial." },
    text("引理 2 设 ..."),
    text("证明：由上式可得"),
    text("Example 3 shows ..."),
    text("普通正文"),
  ];
  analyzeStructure(blocks);

  expect(blocks[0]["role"]).toBe("theorem");
  expect(blocks[1]["role"]).toBe("proof");
  expect(blocks[2]["role"]).toBe("theorem");
  expect(blocks[3]["role"]).toBe("proof");
  expect(blocks[4]["role"]).toBe("theorem");
  expect(blocks[5]["role"]).toBeUndefined();
});

test("Appendix 与 References 分组正确，后续标题保持分组", () => {
  const blocks = [
    heading("1 Introduction", { id: "s1" }),
    text("body"),
    heading("Appendix A Proofs", { id: "a1" }),
    text("appendix text"),
    heading("References", { id: "r1" }),
    { kind: "ref", text: "[1] Paper." },
    heading("Postscript", { id: "n1" }),
  ];
  const info = analyzeStructure(blocks);

  expect(info.sections.map((s) => s.group)).toEqual([
    "body",
    "appendix",
    "references",
    "references",
  ]);
  expect(info.groups.body).toEqual(["s1"]);
  expect(info.groups.appendix).toEqual(["a1"]);
  expect(info.groups.references).toEqual(["r1", "n1"]);
  expect(blocks[2]["group"]).toBe("appendix");
  expect(blocks[3]["group"]).toBe("appendix");
  expect(blocks[4]["group"]).toBe("references");
  expect(blocks[5]["group"]).toBe("references");
  expect(blocks[6]["group"]).toBe("references");
});

test("空 blocks / null 元素 / 缺失字段不抛异常", () => {
  const empty = analyzeStructure([]);
  expect(empty.sections).toEqual([]);
  expect(empty.groups).toEqual({ body: [], appendix: [], references: [] });

  const blocks = [
    null as unknown as Dict,
    {},
    { kind: "heading" },
    { kind: "heading", text: "   " },
    { kind: "text" },
  ];
  expect(() => analyzeStructure(blocks)).not.toThrow();
  const info = analyzeStructure(blocks);
  expect(info.sections).toEqual([]);
  expect(blocks[2]?.["group"]).toBe("body");
  expect(blocks[2]?.["section_path"]).toEqual([]);
});
