/**
 * 笔记块编辑器的 Markdown 往返：保证「打开再保存」不丢标题、列表、待办、
 * 引用、代码块、行内格式、双链与表格原文。
 */
import { expect, test } from "bun:test";

const g = globalThis as unknown as Record<string, unknown>;
if (!g.window) g.window = globalThis;
// @ts-expect-error 浏览器脚本由页面直接加载，没有类型声明
await import("../../../web/notes-blocks.js");
const NB = g.NoteBlocks as {
  parse: (md: string) => unknown[];
  serialize: (blocks: unknown[]) => string;
};

const SAMPLE = [
  "# 标题",
  "",
  "**粗体** 与 *斜体*，`code`，~~删除~~，[链接](https://example.com)，[[双链|别名]]",
  "",
  "- [ ] 待办",
  "- 普通项目",
  "",
  "1. 第一项",
  "2. 第二项",
  "",
  "> 引用一行",
  "",
  "```js",
  "console.log(1)",
  "```",
  "",
  "| a | b |",
  "|---|---|",
  "| 1 | 2 |",
].join("\n");

test("标题 / 行内格式 / 列表 / 引用 / 代码块 / 表格往返不丢内容", () => {
  const out = NB.serialize(NB.parse(SAMPLE));
  expect(out).toContain("# 标题");
  expect(out).toContain("**粗体**");
  expect(out).toContain("*斜体*");
  expect(out).toContain("`code`");
  expect(out).toContain("~~删除~~");
  expect(out).toContain("[链接](https://example.com)");
  expect(out).toContain("[[双链|别名]]");
  expect(out).toContain("- [ ] 待办");
  expect(out).toContain("- 普通项目");
  expect(out).toContain("1. 第一项");
  expect(out).toContain("> 引用一行");
  expect(out).toContain("```js");
  expect(out).toContain("console.log(1)");
  expect(out).toContain("| a | b |");
  expect(out).toContain("| 1 | 2 |");
});

test("二次往返结果稳定", () => {
  const once = NB.serialize(NB.parse(SAMPLE));
  const twice = NB.serialize(NB.parse(once));
  expect(twice).toBe(once);
});

test("空文档至少保留一个可编辑段落", () => {
  const blocks = NB.parse("");
  expect(blocks.length).toBe(1);
  expect(NB.serialize(blocks)).toBe("");
});
