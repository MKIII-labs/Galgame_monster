/**
 * 音频解码参数 / 缺工具降级 + 行内公式占位纯函数单测。
 *
 * 全部离线：不真的解码大文件、不开浏览器；只校验 ffmpeg 参数拼装、
 * 没装 ffmpeg 时的明确报错，以及 ⟦F1⟧ 占位符的保护 / 还原。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as audio from "../../apps/server/src/domain/audio.ts";

// 先指定临时数据目录，再动态导入（reader_export 会经 reader.ts 读 DATA_DIR）
const dataDir = mkdtempSync(join(tmpdir(), "gm-ts-audio-formula-"));
process.env.GM_DATA_DIR = dataDir;
const exporter = await import("../../apps/server/src/domain/reader_export.ts");

const work = mkdtempSync(join(tmpdir(), "gm-ts-audio-formula-work-"));
afterAll(() => {
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 临时目录清理失败不影响测试结果 */
  }
});

describe("audio：ffmpeg 解码参数与缺工具降级", () => {
  test("ffmpegDecodeArgs：输入 → 16kHz 单声道 f32le stdout", () => {
    const args = audio.ffmpegDecodeArgs("C:/box/voice.flac");
    expect(args).toEqual([
      "-nostdin", "-v", "error",
      "-t", "120",
      "-i", "C:/box/voice.flac",
      "-f", "f32le", "-ac", "1", "-ar", "16000", "-",
    ]);
    expect(args.join(" ")).toContain("-f f32le -ac 1 -ar 16000 -");
    // 采样率 / 截断时长可覆盖（WAV 之外的格式统一重采样）
    expect(audio.ffmpegDecodeArgs("x.ogg", 22050, 10)).toEqual([
      "-nostdin", "-v", "error",
      "-t", "10",
      "-i", "x.ogg",
      "-f", "f32le", "-ac", "1", "-ar", "22050", "-",
    ]);
  });

  test("没装 ffmpeg：FLAC / MP3 / M4A 都明确报「未安装 ffmpeg，无法解码 <格式>」", () => {
    const prev = process.env.GAL_FFMPEG;
    process.env.GAL_FFMPEG = join(work, "definitely-no-ffmpeg.exe");
    try {
      expect(audio.resolveFfmpeg()).toBeNull();
      const cases: Array<[string, string]> = [
        ["voice.flac", "FLAC"],
        ["voice.mp3", "MP3"],
        ["voice.m4a", "M4A"],
      ];
      for (const [name, label] of cases) {
        const p = join(work, name);
        writeFileSync(p, Buffer.from("not really audio"));
        const loaded = audio.loadAudio(p);
        expect(loaded.data).toBeNull();
        expect(loaded.err).toContain("未安装 ffmpeg");
        expect(loaded.err).toContain(`无法解码 ${label}`);
        expect(loaded.err).toContain("未迁移：需要解码器");
        expect(audio.probe(p)).toContain("未安装 ffmpeg");
      }
      const again = audio.compare(join(work, "voice.mp3"), join(work, "voice.mp3"));
      expect(again).toContain("未安装 ffmpeg");
    } finally {
      if (prev === undefined) delete process.env.GAL_FFMPEG;
      else process.env.GAL_FFMPEG = prev;
    }
  });

  test("不支持的扩展名：直接给出可迁移范围", () => {
    const p = join(work, "voice.aiff");
    writeFileSync(p, Buffer.from("AIFF"));
    const err = audio.loadAudio(p).err;
    expect(err).toContain("未迁移：需要解码器");
    expect(err).toContain("AIFF");
  });
});

describe("reader_export：行内公式占位保护 / 还原", () => {
  test("restoreInline：有映射的换成公式，没有映射的删掉，不残留 ⟦⟧", () => {
    expect(exporter.restoreInline("能量 ⟦F1⟧ 守恒", { F1: "E=mc^2" }))
      .toBe("能量 E=mc^2 守恒");
    expect(exporter.restoreInline("a⟦F9⟧b", {})).toBe("ab");
    expect(exporter.restoreInline("x⟦F1⟧", null)).toBe("x");
    expect(exporter.restoreInline("⟦F1⟧", { F1: 42 })).toBe("42");
    expect(exporter.restoreInline("没有占位符", { F1: "x" })).toBe("没有占位符");
  });

  test("protectInlinePlaceholders：只保留 math 里有映射的占位符", () => {
    expect(exporter.protectInlinePlaceholders("a⟦F1⟧b⟦F2⟧", { F1: "x" }))
      .toBe("a⟦F1⟧b");
    expect(exporter.protectInlinePlaceholders("⟦F3⟧", null)).toBe("");
  });

  test("formulaPlaceholders：提取并排序", () => {
    expect(exporter.formulaPlaceholders("⟦F2⟧ x ⟦F1⟧ ⟦F1⟧"))
      .toEqual(["⟦F1⟧", "⟦F1⟧", "⟦F2⟧"]);
    expect(exporter.formulaPlaceholders("无")).toEqual([]);
  });
});
