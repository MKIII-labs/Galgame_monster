/** token 估算 / 附件 id / 消息拼装：期望值来自 Python 版实测，防止舍入与格式漂移。 */
import { expect, test } from "bun:test";
import { estimateTokens, pyRound } from "../../apps/server/src/domain/tokens.ts";
import { attId, refLine } from "../../apps/server/src/domain/attachments.ts";
import { msgText, quotesBlock } from "../../apps/server/src/domain/context.ts";

test("estimateTokens 与 Python 版一致（含银行家舍入）", () => {
  const cases: Array<[string, number]> = [
    ["", 0],
    ["hello", 1],
    ["你好", 1],
    ["你好，世界", 3],
    ["a bc\n", 1],
    ["a😀", 1],
    ["!".repeat(30), 10],   // 10.5 → 10（取偶，不是 11）
    ["!".repeat(10), 4],    // 3.5 → 4
    ["x".repeat(25), 7],
  ];
  for (const [text, want] of cases) expect([text, estimateTokens(text)]).toEqual([text, want]);
  expect(pyRound(2.5)).toBe(2);
  expect(pyRound(3.5)).toBe(4);
  expect(pyRound(-2.5)).toBe(-2);
});

test("attId 与 Python 版一致", () => {
  expect(attId("abc123def.png")).toBe("att_abc123def");
  expect(attId("a.b.png")).toBe("att_69f6642c9d71");
  expect(attId("封面.png")).toBe("att_b8bb31e17014");
  expect(attId(".gitignore")).toBe("att_gitignore");
  expect(attId("img_9.jpg")).toBe("att_3392e9077c49");
});

test("refLine 只列附件定位信息", () => {
  const line = refLine({
    role: "user",
    docs: [{ name: "教材.pdf", file: "abc123.pdf" }],
    image: { name: "截图.png", file: "img_9.jpg" },
  });
  expect(line).toBe("【可回看附件】att_3392e9077c49｜图片｜截图.png；att_abc123｜文档｜教材.pdf");
  expect(refLine({ role: "assistant", docs: [{ name: "x.pdf" }] })).toBe("");
});

test("msgText 拼装：正文 / 附件正文 / 引用 / 音频提醒", () => {
  expect(msgText({ content: "hi" })).toBe("hi");
  expect(msgText({ content: "hi", docs: [{ name: "a.txt", text: "BODY" }] }))
    .toBe("hi\n\n【附件：a.txt】\nBODY");
  expect(msgText({ content: "", docs: [{ name: "v.m4a", text: "乱码" }] }))
    .toBe("【用户上传了附件 v.m4a】（音频文件未转写：请先转成文字，或用语音输入）");
  expect(msgText({ content: "q", refs: [{ path: "a.py", start: 3, end: 9, symbol: "f", text: "code" }] }))
    .toBe("q\n\n【引用代码：a.py:3-9 · f】\ncode");
  expect(msgText({ content: "q", refs: [{ path: "a.py", start: 3, end: 9, text: "code" }] }, true))
    .toBe("q\n\n【引用代码：a.py:3-9】（正文未内联；需要时用 read_file 按上面的路径与行号取回）");
  expect(msgText({ content: "", vision: "一只猫" })).toBe("【用户上传了一张图片】\n一只猫");
});

test("quotesBlock 限长与拼接", () => {
  expect(quotesBlock([])).toBe("");
  expect(quotesBlock([{ text: "原文", label: "书" }])).toBe("【用户引用的原文】\n1. [来源：书] 原文");
  const long = "字".repeat(4001);
  const block = quotesBlock([{ text: long }]);
  expect(block.endsWith("…（已截断）")).toBe(true);
});
