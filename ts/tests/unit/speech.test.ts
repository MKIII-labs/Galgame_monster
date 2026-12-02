/**
 * 语音模型状态扫描（对齐 app/speech.py 的 find_* / status）。
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "gm-speech-test-"));
const offline = join(root, "sherpa-onnx-paraformer-zh-small-2024-03-09");
const stream = join(root, "sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30");
const final = join(root, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17");
for (const d of [offline, stream, final]) mkdirSync(d, { recursive: true });

writeFileSync(join(offline, "tokens.txt"), "");
writeFileSync(join(offline, "model.onnx"), "");
writeFileSync(join(offline, "model.int8.onnx"), "");
writeFileSync(join(stream, "tokens.txt"), "");
writeFileSync(join(stream, "encoder.int8.onnx"), "");
writeFileSync(join(stream, "decoder.int8.onnx"), "");
writeFileSync(join(stream, "joiner.int8.onnx"), "");
writeFileSync(join(final, "tokens.txt"), "");
writeFileSync(join(final, "model.int8.onnx"), "");
writeFileSync(join(root, "dpdfnet_baseline.onnx"), "");

const speech = await import("../../apps/server/src/domain/speech.ts");
speech.configureSpeech(root);

test("findModelFiles：优先 int8，缺 tokens 返回 null", () => {
  const files = speech.findModelFiles();
  expect(files?.[0].endsWith("model.int8.onnx")).toBe(true);
  expect(files?.[1].endsWith("tokens.txt")).toBe(true);

  speech.configureSpeech(join(root, "nope"));
  expect(speech.findModelFiles()).toBeNull();
  speech.configureSpeech(root);
});

test("流式 / 降噪 / 精修模型定位", () => {
  const files = speech.findStreamModelFiles();
  expect(files).not.toBeNull();
  expect(String(files?.["encoder"]).includes("int8")).toBe(true);
  expect(speech.findDenoiseModel()).toContain("dpdfnet_baseline.onnx");
  expect(speech.findFinalModelFiles()).not.toBeNull();

  rmSync(join(stream, "joiner.int8.onnx"));
  expect(speech.findStreamModelFiles()).toBeNull();
  writeFileSync(join(stream, "joiner.int8.onnx"), "");
});

test("status：四项就绪与目录", () => {
  const st = speech.speechStatus();
  expect(st["ready"]).toBe(true);
  expect(st["offline"]).toBe(true);
  expect(st["stream"]).toBe(true);
  expect(st["denoise"]).toBe(true);
  expect(st["final"]).toBe(true);
  expect(String(st["model_dir"])).toContain("sherpa-onnx-paraformer");
  expect(String(st["stream_dir"])).toContain("streaming-zipformer");
});
