/**
 * 识图失败契约：失败只由稳定前缀判定，调用方不再自己 startsWith。
 */
import { expect, test } from "bun:test";
import { isRecognizeFailure } from "../../apps/server/src/domain/vision.ts";

test("isRecognizeFailure：只认开头的前缀，忽略前导空白", () => {
  expect(isRecognizeFailure("⚠️ 尚未配置视觉 API")).toBe(true);
  expect(isRecognizeFailure(" \n❌ 识别出错：HTTP 400")).toBe(true);
  expect(isRecognizeFailure("识别结果如下")).toBe(false);
  expect(isRecognizeFailure("注意：⚠️ 这不是失败前缀")).toBe(false);
  expect(isRecognizeFailure("")).toBe(false);
});
