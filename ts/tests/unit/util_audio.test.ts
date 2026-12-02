/**
 * 音频自检单测（对齐 app/audio.py 的 audio_probe / audio_compare）。
 *
 * 全部离线：现场生成 WAV 字节（PCM 16/24、float32），断言头解析与指标；
 * 非 WAV 必须明确报「未迁移：需要解码器」，不能静默。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as audio from "../../apps/server/src/domain/audio.ts";
import type { Features, WavHeader } from "../../apps/server/src/domain/audio.ts";

const work = mkdtempSync(join(tmpdir(), "gm-ts-audio-"));
afterAll(() => {
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 临时目录清理失败不影响测试结果 */
  }
});

/** 生成一段正弦波（浮点样本，幅度 amp）。 */
function sine(sr: number, seconds: number, freq: number, amp: number): Float32Array {
  const n = Math.round(sr * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return out;
}

/** 现场编码 WAV：PCM 16/24 或 float32/64。 */
function encodeWav(
  channels: Float32Array[], sr: number, bits: 16 | 24 | 32 | 64, float = false,
): Buffer {
  const ch = channels.length;
  const frames = channels[0].length;
  const bps = bits >> 3;
  const dataSize = frames * ch * bps;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(float ? 3 : 1, 20);
  buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * ch * bps, 28);
  buf.writeUInt16LE(ch * bps, 32);
  buf.writeUInt16LE(bits, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  let off = 44;
  for (let f = 0; f < frames; f += 1) {
    for (let c = 0; c < ch; c += 1) {
      const v = Math.max(-1, Math.min(1, channels[c][f]));
      if (float) {
        if (bits === 32) buf.writeFloatLE(v, off);
        else buf.writeDoubleLE(v, off);
      } else if (bits === 16) {
        buf.writeInt16LE(Math.round(v * 32767), off);
      } else {
        buf.writeIntLE(Math.round(v * 8388607), off, 3);
      }
      off += bps;
    }
  }
  return buf;
}

function writeWav(name: string, channels: Float32Array[], sr: number, bits: 16 | 24 | 32 | 64, float = false): string {
  const p = join(work, name);
  writeFileSync(p, encodeWav(channels, sr, bits, float));
  return p;
}

function headerOf(p: string): WavHeader {
  const h = audio.wavHeader(p);
  if ("error" in h) throw new Error(h.error);
  return h;
}

function analysis(p: string): Features {
  const r = audio.features(p);
  if (r.err) throw new Error(r.err);
  return r.features as Features;
}

describe("audio：WAV 头解析与体检指标", () => {
  const sr = 44100;
  const tone = writeWav("tone.wav", [sine(sr, 0.5, 440, 0.5), sine(sr, 0.5, 440, 0.5)], sr, 16);

  test("wavHeader：采样率 / 声道 / 位深 / 时长", () => {
    expect(headerOf(tone)).toEqual({
      format: "WAV",
      subtype: "PCM_16",
      channels: 2,
      sample_rate: 44100,
      bits: 16,
      frames: 22050,
      duration: 0.5,
    });
  });

  test("features：峰值 / RMS / 峰值因数 / 频谱 / 立体声 / 音调性", () => {
    const f = analysis(tone);
    expect(f.meta.name).toBe("tone.wav");
    expect(f.meta.subtype).toBe("PCM_16");
    expect(f.meta.seconds).toBe(0.5);
    expect(f.meta.truncated).toBe(false);
    expect(f.silent).toBe(false);
    expect(f.peakDb).toBeCloseTo(-6.02, 1);
    expect(f.rmsDb).toBeCloseTo(-9.03, 1);
    expect(f.crestDb).toBeCloseTo(3.01, 1);
    expect(f.clipRatio).toBe(0);
    expect(f.silenceRatio).toBeLessThan(0.2);
    expect(f.centroid).toBeGreaterThan(380);
    expect(f.centroid).toBeLessThan(520);
    expect(f.bands[0]).toBeLessThan(0.5);
    expect(f.stereo).not.toBeNull();
    expect(f.stereo!.corr).toBeCloseTo(1, 2);
    expect(f.stereo!.width).toBeLessThan(0.01);
    expect(f.tonal && "f0" in f.tonal ? f.tonal.f0 : 0).toBeGreaterThan(400);
    expect(f.zcr).toBeGreaterThan(0);
    expect(f.proxies["冲击"]).toBeGreaterThanOrEqual(0);
    expect(f.proxies["冲击"]).toBeLessThanOrEqual(1);
    expect(f.curve.length).toBeGreaterThan(0);
  });

  test("probe / render：文本报告包含关键行", () => {
    const text = audio.probe(tone);
    expect(text).toContain("音频自检：tone.wav");
    expect(text).toContain("WAV PCM_16 / 44100Hz / 立体声 / 0.50s");
    expect(text).toContain("电平：峰值");
    expect(text).toContain("频谱：质心");
    expect(text).toContain("音调性：有明确基频");
    expect(text).toContain("代理分数：");
    expect(text).toContain("结论：以上是确定性测量");
  });

  test("静音：全程静音 + 静音比 1", () => {
    const p = writeWav("silence.wav", [new Float32Array(sr)], sr, 16);
    const f = analysis(p);
    expect(f.silent).toBe(true);
    expect(f.silenceRatio).toBe(1);
    expect(f.peakDb).toBe(-180);
    expect(audio.probe(p)).toContain("全程静音");
  });

  test("立体声反相：下混为静音（取平均，不做能量补偿）", () => {
    const left = sine(sr, 0.25, 300, 0.5);
    const right = Float32Array.from(left, (v) => -v);
    const p = writeWav("anti.wav", [left, right], sr, 32, true);
    const f = analysis(p);
    expect(f.silent).toBe(true);
    expect(f.stereo!.corr).toBeCloseTo(-1, 3);
    expect(f.stereo!.width).toBeCloseTo(1, 1);
  });

  test("float32 与 24bit PCM 都能解码", () => {
    const f32 = writeWav("float.wav", [sine(sr, 0.2, 1000, 0.5)], sr, 32, true);
    const ff = analysis(f32);
    expect(ff.meta.subtype).toBe("FLOAT");
    expect(ff.peakDb).toBeCloseTo(-6.02, 2);

    const p24 = writeWav("pcm24.wav", [sine(sr, 0.2, 1000, 1)], sr, 24);
    const f24 = analysis(p24);
    expect(f24.meta.subtype).toBe("PCM_24");
    expect(f24.peakDb).toBeCloseTo(0, 1);
  });

  test("compare：同文件与仅改响度都判为无结构性变化", () => {
    const same = audio.compare(tone, tone);
    expect(same).toContain("A/B 对比（B 相对 A");
    expect(same).toContain("包络形状相关：1.00");
    expect(same).toContain("除整体响度外没有可测的结构性变化");

    const quiet = writeWav("quiet.wav", [sine(sr, 0.5, 440, 0.25), sine(sr, 0.5, 440, 0.25)], sr, 16);
    const cmp = audio.compare(tone, quiet);
    expect(cmp).toContain("B 响 -6.0 dB");
    expect(cmp).toContain("逐项差异：");
    expect(cmp).toContain("除整体响度外没有可测的结构性变化");

    const silence = writeWav("silence2.wav", [new Float32Array(sr)], sr, 16);
    expect(audio.compare(tone, silence)).toContain("静音文件，无法比较");
  });

  test("错误路径：未迁移 / 路径 / 空文件 / 坏头都返回可读文本", () => {
    const mp3 = join(work, "x.mp3");
    writeFileSync(mp3, Buffer.from("not really an mp3"));
    expect(audio.probe(mp3)).toContain("未迁移：需要解码器");
    expect(audio.compare(mp3, tone)).toContain("未迁移：需要解码器");
    expect((audio.wavHeader(mp3) as { error: string }).error).toContain("未迁移：需要解码器");

    expect(audio.probe("")).toContain("未指定音频路径");
    expect(audio.probe(join(work, "nope.wav"))).toContain("文件不存在");

    const empty = join(work, "empty.wav");
    writeFileSync(empty, "");
    expect(audio.probe(empty)).toContain("文件是空的");

    const broken = join(work, "broken.wav");
    writeFileSync(broken, Buffer.from("RIFF0000WAVEjunk"));
    expect(audio.probe(broken)).toContain("读取音频失败");
  });
});
