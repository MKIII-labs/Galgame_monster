/**
 * 过程旁白分类：文本后面还有没有过程块，决定它进过程折叠还是留在正文。
 * 直接加载浏览器脚本，复用前端真实实现，避免测试与线上规则分叉。
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

type Block = Record<string, unknown>;
type Tool = { tool: string };
type Ctx = {
  textIsNarration: (blocks: Array<Block | null>, index: number, tools: Tool[]) => boolean;
};

const src = readFileSync(
  resolve(import.meta.dir, "../../../web/chat-process.js"),
  "utf8",
);

function load(): Ctx {
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem() {} },
    state: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox as unknown as Ctx;
}

const text = (s = "说明"): Block => ({ kind: "text", text: s });
const tool = (i: number): Block => ({ kind: "tool", i });
const reasoning = (): Block => ({ kind: "reasoning", text: "想一想" });

test("普通问答：没有过程块，文本是答案", () => {
  const ctx = load();
  expect(ctx.textIsNarration([text()], 0, [])).toBe(false);
});

test("单步工具：工具前的文本是旁白，工具后的文本是答案", () => {
  const ctx = load();
  const blocks = [text("先看一下"), tool(0), text("结论")];
  const tools = [{ tool: "read_file" }];
  expect(ctx.textIsNarration(blocks, 0, tools)).toBe(true);
  expect(ctx.textIsNarration(blocks, 2, tools)).toBe(false);
});

test("多步工具：只有最后一段文本是答案", () => {
  const ctx = load();
  const blocks = [
    text("第一步"), tool(0),
    text("第二步"), tool(1),
    text("最终答案"),
  ];
  const tools = [{ tool: "read_file" }, { tool: "write_file" }];
  expect(ctx.textIsNarration(blocks, 0, tools)).toBe(true);
  expect(ctx.textIsNarration(blocks, 2, tools)).toBe(true);
  expect(ctx.textIsNarration(blocks, 4, tools)).toBe(false);
});

test("思考块也算过程：文本后面有 reasoning 就进折叠", () => {
  const ctx = load();
  expect(ctx.textIsNarration([text(), reasoning()], 0, [])).toBe(true);
});

test("提问卡停止扫描：提问前的说明留在正文", () => {
  const ctx = load();
  const blocks = [text("想问你一件事"), tool(0), tool(1)];
  const tools = [{ tool: "ask_user" }, { tool: "read_file" }];
  expect(ctx.textIsNarration(blocks, 0, tools)).toBe(false);
});

test("finish 不算过程：完成声明前的文本是答案", () => {
  const ctx = load();
  const blocks = [text("完成了"), tool(0)];
  expect(ctx.textIsNarration(blocks, 0, [{ tool: "finish" }])).toBe(false);
});

test("工具索引缺失 / 空 block：按答案兜底，不抛异常", () => {
  const ctx = load();
  const blocks = [text(), tool(9), null, text()];
  expect(() => ctx.textIsNarration(blocks, 0, [])).not.toThrow();
  expect(ctx.textIsNarration(blocks, 0, [])).toBe(false);
});

test("finish 后的收尾不把已交付正文打回过程", () => {
  const ctx = load();
  const blocks = [
    text("过程说明"), tool(0),
    text("整理结果"), tool(1),
    reasoning(), text("收尾"),
  ];
  const tools = [{ tool: "read_file" }, { tool: "finish" }];
  expect(ctx.textIsNarration(blocks, 0, tools)).toBe(true);
  expect(ctx.textIsNarration(blocks, 2, tools)).toBe(false);
  expect(ctx.textIsNarration(blocks, 5, tools)).toBe(false);
});

test("多次 finish：只保留最后一次的交付正文，旧稿仍在过程", () => {
  const ctx = load();
  const blocks = [
    text("旧稿"), tool(0),
    reasoning(), tool(1),
    text("最终交付"), tool(2),
    reasoning(), text("收尾"),
  ];
  const tools = [{ tool: "finish" }, { tool: "read_file" }, { tool: "finish" }];
  expect(ctx.textIsNarration(blocks, 0, tools)).toBe(true);
  expect(ctx.textIsNarration(blocks, 4, tools)).toBe(false);
  expect(ctx.textIsNarration(blocks, 7, tools)).toBe(false);
});

test("最后一次 finish 后还有生产工具：退回位置规则", () => {
  const ctx = load();
  const blocks = [text("旧稿"), tool(0), text("中间说明"), tool(1), text("最终答案")];
  const tools = [{ tool: "finish" }, { tool: "read_file" }];
  expect(ctx.textIsNarration(blocks, 0, tools)).toBe(true);
  expect(ctx.textIsNarration(blocks, 2, tools)).toBe(true);
  expect(ctx.textIsNarration(blocks, 4, tools)).toBe(false);
});
