/**
 * 窗口标题栏配色：COLORREF 转换与调用安全（对齐 app/winframe.py）。
 */
import { expect, test } from "bun:test";
import { applyWindowTheme, colorRef } from "../../apps/server/src/domain/winframe.ts";

test("COLORREF：RRGGBB → 0x00BBGGRR", () => {
  expect(colorRef("#ffffff")).toBe(0xffffff);
  expect(colorRef("#ff0000")).toBe(0x0000ff);
  expect(colorRef("#00ff00")).toBe(0x00ff00);
  expect(colorRef("#0000ff")).toBe(0xff0000);
  expect(colorRef("#f00")).toBe(0x0000ff);
  expect(colorRef("123456")).toBe(0x563412);
  expect(colorRef("#zzzzzz")).toBe(0);
  expect(colorRef("")).toBe(0);
});

test("applyWindowTheme 找不到窗口时返回 false，不抛异常", () => {
  expect(typeof applyWindowTheme(true, "#101010")).toBe("boolean");
  expect(typeof applyWindowTheme(false, "")).toBe("boolean");
});
