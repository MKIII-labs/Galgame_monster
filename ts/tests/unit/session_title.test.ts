/**
 * 会话自动标题：截取摘要、清洗模型输出、跳过已有标题 / 手动改名的会话。
 */
import { expect, test } from "bun:test";
import {
  cleanSessionTitle, TITLE_MAX_CHARS, titleExcerpt, titleSourceOf,
} from "../../apps/server/src/domain/sessionTitle.ts";

test("标题摘要去掉代码块并压缩空白", () => {
  const raw = "请看下面\n\n```js\nconst a = 1;\n```\n\n  这段代码做了什么？";
  expect(titleExcerpt(raw, 500)).toBe("请看下面 这段代码做了什么？");
  expect(titleExcerpt("abcdef", 3)).toBe("abc");
  // 未闭合的代码围栏也不会把整段代码喂给标题模型
  expect(titleExcerpt("问题\n```python\nprint(1)", 500)).toBe("问题");
  expect(titleExcerpt(null, 10)).toBe("");
});

test("标题清洗去掉引号 / 前缀 / 结尾标点，并限制长度", () => {
  expect(cleanSessionTitle("标题：傅里叶变换讲解。")).toBe("傅里叶变换讲解");
  expect(cleanSessionTitle("标题：「傅里叶变换讲解」。")).toBe("傅里叶变换讲解");
  expect(cleanSessionTitle("「离散数学 极值集合」")).toBe("离散数学 极值集合");
  expect(cleanSessionTitle("```text\n会话标题: 代码  审查！\n```")).toBe("代码 审查");
  expect(cleanSessionTitle("第一行标题\n第二行不要")).toBe("第一行标题");
  expect(cleanSessionTitle("   ")).toBe("");
  expect(Array.from(cleanSessionTitle("一二三四五六七八九十一二三四五六七八九十超出部分"))
    .length).toBeLessThanOrEqual(TITLE_MAX_CHARS);
});

test("只为仍叫「新对话」且未手动 / 自动命名的会话生成标题", () => {
  const msgs = [
    { role: "user", content: "帮我看看这个问题" },
    { role: "assistant", content: "好的，先看日志" },
  ];
  expect(titleSourceOf({ title: "新对话", messages: msgs })).toEqual({
    user: "帮我看看这个问题", assistant: "好的，先看日志",
  });
  expect(titleSourceOf({ title: "", messages: msgs })?.user).toBe("帮我看看这个问题");
  expect(titleSourceOf({ title: "新对话", title_source: "manual", messages: msgs })).toBeNull();
  expect(titleSourceOf({ title: "新对话", title_source: "auto", messages: msgs })).toBeNull();
  expect(titleSourceOf({ title: "已有标题", messages: msgs })).toBeNull();
  expect(titleSourceOf({ title: "新对话", messages: [{ role: "user", content: "只问不答" }] })).toBeNull();
  expect(titleSourceOf({ title: "新对话", messages: [
    { role: "user", content: "   " }, { role: "assistant", content: "答" },
  ] })).toBeNull();
});
