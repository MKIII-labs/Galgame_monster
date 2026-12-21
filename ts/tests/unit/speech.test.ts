/**
 * 语音模型状态扫描：streaming 对照 + SenseVoice 实验主引擎。
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "gm-speech-test-"));
const stream = join(root, "sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30");
const sense = join(root, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17");
mkdirSync(stream, { recursive: true });
mkdirSync(sense, { recursive: true });
writeFileSync(join(stream, "tokens.txt"), "");
writeFileSync(join(stream, "encoder.int8.onnx"), "");
writeFileSync(join(stream, "decoder.int8.onnx"), "");
writeFileSync(join(stream, "joiner.int8.onnx"), "");
writeFileSync(join(sense, "tokens.txt"), "");
writeFileSync(join(sense, "model.int8.onnx"), "");

const speech = await import("../../apps/server/src/domain/speech.ts");
speech.configureSpeech(root);

test("流式模型定位：encoder 优先 int8，缺文件返回 null", () => {
  const files = speech.findStreamModelFiles();
  expect(files).not.toBeNull();
  expect(String(files?.["encoder"]).includes("int8")).toBe(true);
  expect(String(files?.["tokens"]).endsWith("tokens.txt")).toBe(true);

  rmSync(join(stream, "joiner.int8.onnx"));
  expect(speech.findStreamModelFiles()).toBeNull();
  writeFileSync(join(stream, "joiner.int8.onnx"), "");
});

test("SenseVoice 模型定位", () => {
  const files = speech.findSenseVoiceModelFiles();
  expect(files).not.toBeNull();
  expect(String(files?.["model"]).includes("model.int8.onnx")).toBe(true);
  expect(String(files?.["tokens"]).endsWith("tokens.txt")).toBe(true);
});

test("status：默认 SenseVoice 引擎，两个模型都就绪", () => {
  const st = speech.speechStatus();
  expect(st["engine"]).toBe("sensevoice");
  expect(st["ready"]).toBe(true);
  expect(st["stream"]).toBe(true);
  expect(st["sensevoice"]).toBe(true);
  expect(String(st["stream_dir"]).includes("streaming-zipformer")).toBe(true);
  expect(String(st["sensevoice_dir"]).includes("sense-voice")).toBe(true);
  expect(st["offline"]).toBeUndefined();
  expect(st["final"]).toBeUndefined();
  expect(st["denoise"]).toBeUndefined();
});

test("GM_STT_ENGINE 可切回 streaming", () => {
  const old = process.env["GM_STT_ENGINE"];
  process.env["GM_STT_ENGINE"] = "streaming";
  try {
    expect(speech.speechEngine()).toBe("streaming");
    expect(speech.speechStatus()["engine"]).toBe("streaming");
  } finally {
    if (old === undefined) delete process.env["GM_STT_ENGINE"];
    else process.env["GM_STT_ENGINE"] = old;
  }
});
