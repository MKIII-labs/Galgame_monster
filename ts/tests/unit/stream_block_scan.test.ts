/**
 * 流式块边界回归探针：
 * 增量渲染 = render(已定稿) + render(尾巴) 必须与一次性 render(全文) 结构一致。
 * 任何前缀下都不允许把列表 / 引用 / 表格 / 围栏代码拦腰截断。
 */
import { expect, test } from "bun:test";

const g = globalThis as unknown as Record<string, unknown>;
if (!g.window) g.window = globalThis;
// @ts-expect-error 浏览器脚本由页面直接加载，没有类型声明
await import("../../../web/common.js");
// @ts-expect-error 浏览器脚本由页面直接加载，没有类型声明
await import("../../../web/markdown.js");
const MS = (g.window as Record<string, unknown>).MarkdownStream as {
  scanBlocks: (text: string, from?: number) => { cut: number; fence: boolean };
  render: (src: string) => string;
};

const count = (html: string, tag: string) =>
  (html.match(new RegExp("<" + tag + "\\b", "g")) || []).length;

/** 逐字增长地喂入全文，每一步都检查切点合法且结构不变。 */
function assertIncrementalStable(src: string) {
  const tags = ["ol", "ul", "blockquote", "table", "pre"];
  for (let n = 0; n <= src.length; n++) {
    const pre = src.slice(0, n);
    const { cut } = MS.scanBlocks(pre, 0);
    expect(cut).toBeGreaterThanOrEqual(0);
    expect(cut).toBeLessThanOrEqual(n);
    // 切点必须落在行首（或恰好是文本末尾），不能切在行中间
    if (cut > 0 && cut < n) expect(pre[cut - 1]).toBe("\n");
    const whole = MS.render(pre);
    const split = MS.render(pre.slice(0, cut)) + MS.render(pre.slice(cut));
    for (const tag of tags) {
      expect(count(split, tag)).toBe(count(whole, tag));
    }
  }
}

test("松散有序列表：流式中途不重新编号", () => {
  const src = "1. 第一项\n\n2. 第二项\n\n3. 第三项\n\n后面是一段正文。";
  assertIncrementalStable(src);
  // 列表没结束前一直留在尾巴区
  expect(MS.scanBlocks("1. 第一项\n\n2. 第二项\n\n", 0).cut).toBe(0);
  // 看到真正的下一块后才定稿
  expect(MS.scanBlocks(src, 0).cut).toBe(src.indexOf("后面"));
});

test("嵌套 / 松散列表带缩进续行", () => {
  const src = "- 父项\n\n  - 子项 A\n  - 子项 B\n\n- 父项 2\n\n收尾。";
  assertIncrementalStable(src);
});

test("引用跨空行不拆块", () => {
  const src = "> 第一段引用\n\n> 第二段引用\n\n引用结束后的正文。";
  assertIncrementalStable(src);
});

test("表格整块定稿", () => {
  const src = "| 名称 | 值 |\n|---|---|\n| a | 1 |\n| b | 2 |\n\n表格之后。";
  assertIncrementalStable(src);
  expect(MS.scanBlocks(src, 0).cut).toBe(src.indexOf("表格之后"));
});

test("围栏代码只在闭合后定稿", () => {
  const src = "先说明：\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n代码之后。";
  assertIncrementalStable(src);
  // 围栏还没闭合：只能定稿到围栏开头
  const open = src.slice(0, src.indexOf("const b"));
  expect(MS.scanBlocks(open, 0).cut).toBe(src.indexOf("```js"));
  // 闭合之后整块定稿（含闭合行后的空行）
  const closed = src.slice(0, src.indexOf("代码之后"));
  expect(MS.scanBlocks(closed, 0).cut).toBe(closed.length);
});

test("HTML 块内部的空行不触发切块", () => {
  const src = "<details>\n<summary>展开</summary>\n\n正文\n\n</details>\n\n后文。";
  assertIncrementalStable(src);
  // 块没闭合前一直留在尾巴区
  const open = src.slice(0, src.indexOf("</details>"));
  expect(MS.scanBlocks(open, 0).cut).toBe(0);
});

test("长回合回放：连续多步正文 + 列表 + 代码", () => {
  let src = "";
  for (let i = 1; i <= 30; i++) {
    src += `第 ${i} 步：说明。\n\n- 要点 A\n- 要点 B\n\n`;
    if (i % 7 === 0) src += "```ts\nconst x = 1;\n```\n\n";
  }
  src += "全部完成。";
  assertIncrementalStable(src);
});
