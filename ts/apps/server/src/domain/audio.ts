/**
 * 声音自检（audio_probe / audio_compare）：把「我听不见」变成可判定的数字。
 * 对齐 app/audio.py，逐函数移植。
 *
 * 与 Python 版的差异：
 * - 依赖的 numpy / soundfile 未迁移，这里自带 WAV（PCM 8/16/24/32、float32/64）解码
 *   与 radix-2 FFT；FLAC / OGG / MP3 / M4A 交给本机 ffmpeg 解成 16kHz 单声道 f32le
 *   （没装 ffmpeg 时明确返回「未安装 ffmpeg，无法解码 <格式>」）。
 * - 只读传入路径，不写任何文件；错误统一返回可读中文文本。
 *
 * 「好不好听」仍然只有人耳能判：本模块只做确定性测量与同族音效之间的横向比较。
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";

export const MAX_SECONDS = 120.0; // 只分析前 120 秒：一个音效 / 一小段 BGM 足够
export const MAX_BYTES = 80 * 1024 * 1024; // 再大就不是「听一下」的场景了
export const ENV_WIN = 0.02; // 包络帧长 20ms：能看清起音，又不会被噪声抖动带偏
export const NFFT = 2048;
export const MAX_SPEC_FRAMES = 6000; // 频谱分析最多取这么多帧（长音频等间隔抽样）
export const CURVE_WIN = 0.5; // 压力曲线的时间分辨率（秒）
// 不使用空格当最低档：空格在文本里看不见，会让曲线看起来凭空少几格
export const BARS = "▁▂▃▄▅▆▇█";
export const TONAL_MIN = 0.35; // 自相关峰低于它就不算「有明确音高」
export const EPS = 1e-12;

/** 交给 ffmpeg 解码的压缩格式（WAV 走内置解析，不依赖外部程序）。 */
export const FFMPEG_EXTS = new Set([
  ".flac", ".ogg", ".oga", ".opus", ".mp3", ".m4a", ".aac", ".wma",
]);
export const FFMPEG_SAMPLE_RATE = 16000; // ffmpeg 统一解到 16kHz 单声道

export const PROXY_FORMULAS = `代理公式（0–1，只用于同族音效之间的比较，不代表听感）：
  冲击 = 0.45·低频占比 + 0.35·起音陡度 + 0.20·峰值因数
  压迫 = 0.40·事件密度 + 0.35·(1−动态范围) + 0.25·低频占比
  空间 = 0.50·RT60 + 0.30·250ms 后能量占比 + 0.20·立体声宽度
  清晰 = 0.55·频谱质心 + 0.45·(1−频谱平坦度)`;

export type Dict = Record<string, unknown>;

export interface AudioMeta {
  path: string;
  name: string;
  format: string;
  subtype: string;
  sr: number;
  channels: number;
  seconds: number;
  truncated: boolean;
}

export interface StereoMetric {
  corr: number;
  width: number;
}

export interface TonalMetric {
  f0: number;
  strength: number;
}

export interface SpectrumResult {
  centroid: number;
  rolloff: number;
  flatness: number;
  flux: number;
  bands: number[];
  totalPower: number;
}

export interface Features {
  meta: AudioMeta;
  seconds: number;
  peakDb: number;
  rmsDb: number;
  crestDb: number;
  clipRatio: number;
  dc: number;
  p95: number;
  p50: number;
  p10: number;
  dynRangeDb: number;
  attackMs: number;
  peakTime: number;
  tailS: number;
  tailTruncated: boolean;
  rt60: number | null;
  lateRatio: number;
  centroid: number;
  rolloff: number;
  flatness: number;
  flux: number;
  bands: number[];
  eventsPerSec: number;
  silenceRatio: number;
  /** 过零率（每秒符号翻转比例）——numpy 版没有，作为附加指标给出 */
  zcr: number;
  tonal: TonalMetric | Dict;
  stereo: StereoMetric | null;
  silent: boolean;
  envDb: Float64Array;
  hop: number;
  sr: number;
  proxies: Record<string, number>;
  curve: string;
}

export interface WavHeader {
  format: string;
  subtype: string;
  channels: number;
  sample_rate: number;
  bits: number;
  frames: number;
  duration: number;
}

function roundTo(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

// ============================================================
// 1. WAV 解码 / 读取
// ============================================================

interface ParsedWav {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  blockAlign: number;
  bits: number;
  dataOff: number;
  dataSize: number;
  totalFrames: number;
  bytesPerSample: number;
  subtype: string;
}

/** 解析 RIFF/WAVE 头（只读内存，不碰文件系统）。失败抛 Error。 */
function parseWavBuffer(buf: Buffer): ParsedWav {
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF"
    || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("不是合法的 WAV（缺少 RIFF/WAVE）");
  }
  let off = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let blockAlign = 0;
  let bits = 16;
  let dataOff = -1;
  let dataSize = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const len = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      if (len < 16 || body + 16 > buf.length) throw new Error("fmt 块不完整");
      audioFormat = buf.readUInt16LE(body);
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      blockAlign = buf.readUInt16LE(body + 12);
      bits = buf.readUInt16LE(body + 14);
      // WAVE_FORMAT_EXTENSIBLE：子格式 GUID 的前两字节才是真实编码
      if (audioFormat === 0xfffe && len >= 26 && body + 26 <= buf.length) {
        audioFormat = buf.readUInt16LE(body + 24);
      }
    } else if (id === "data") {
      dataOff = body;
      dataSize = Math.min(len, Math.max(0, buf.length - body));
    }
    off = body + len + (len & 1);
  }
  if (dataOff < 0) throw new Error("WAV 缺少 data 块");
  if (channels <= 0 || sampleRate <= 0) throw new Error("WAV 缺少 fmt 块或声道 / 采样率非法");
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`不支持的 WAV 编码（audioFormat=${audioFormat}）`);
  }
  if (bits !== 8 && bits !== 16 && bits !== 24 && bits !== 32 && bits !== 64) {
    throw new Error(`不支持的位深：${bits}`);
  }
  if (audioFormat === 3 && bits !== 32 && bits !== 64) {
    throw new Error(`不支持的浮点位深：${bits}`);
  }
  const bytesPerSample = bits >> 3;
  const frameBytes = channels * bytesPerSample;
  if (!blockAlign) blockAlign = frameBytes;
  const totalFrames = Math.floor(dataSize / Math.max(1, blockAlign));
  const subtype = audioFormat === 3
    ? (bits === 64 ? "DOUBLE" : "FLOAT")
    : `PCM_${bits}`;
  return {
    audioFormat, channels, sampleRate, blockAlign, bits,
    dataOff, dataSize, totalFrames, bytesPerSample, subtype,
  };
}

/** 扩展名 → 给用户看的格式名（.flac → FLAC）。 */
function formatName(ext: string): string {
  return ext.replace(/^\./, "").toUpperCase() || "未知";
}

let ffmpegCache: string | null | undefined;

function canRunFfmpeg(cmd: string): boolean {
  try {
    const r = spawnSync(cmd, ["-version"], {
      windowsHide: true, timeout: 10000, stdio: ["ignore", "ignore", "ignore"],
    });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

/**
 * 找可用的 ffmpeg：GAL_FFMPEG 优先；显式指定但不可用时不再回退 PATH
 * （这样测试 / 用户能确定地模拟「没装 ffmpeg」）。
 */
export function resolveFfmpeg(): string | null {
  const env = String(process.env.GAL_FFMPEG ?? "").trim();
  if (env) return canRunFfmpeg(env) ? env : null;
  if (ffmpegCache !== undefined) return ffmpegCache;
  ffmpegCache = canRunFfmpeg("ffmpeg") ? "ffmpeg" : null;
  return ffmpegCache;
}

/** ffmpeg 解码参数（纯函数，便于单测）：输入 → 16kHz 单声道 f32le stdout。 */
export function ffmpegDecodeArgs(
  input: string, sampleRate = FFMPEG_SAMPLE_RATE, maxSeconds = MAX_SECONDS,
): string[] {
  return [
    "-nostdin", "-v", "error",
    "-t", String(maxSeconds),
    "-i", input,
    "-f", "f32le", "-ac", "1", "-ar", String(sampleRate), "-",
  ];
}

interface DecodedAudio {
  data: Float32Array | null;
  seconds: number;
  truncated: boolean;
  err: string;
}

/** 用 ffmpeg 把压缩格式解成单声道 Float32；失败返回可读中文错误。 */
function decodeWithFfmpeg(path: string, ext: string): DecodedAudio {
  const label = formatName(ext);
  const none = (err: string): DecodedAudio => ({ data: null, seconds: 0, truncated: false, err });
  const ffmpeg = resolveFfmpeg();
  if (!ffmpeg) {
    return none(`❌ 未安装 ffmpeg，无法解码 ${label}（未迁移：需要解码器；可设 GAL_FFMPEG 指向 ffmpeg）`);
  }
  const r = spawnSync(ffmpeg, ffmpegDecodeArgs(path), {
    maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return none(`❌ 未安装 ffmpeg，无法解码 ${label}（未迁移：需要解码器；可设 GAL_FFMPEG 指向 ffmpeg）`);
    }
    return none(`❌ 调用 ffmpeg 失败：${r.error.message.slice(0, 160)}`);
  }
  const out = r.stdout as Buffer;
  if (r.status !== 0 || !out || out.length < 4) {
    const err = String(r.stderr ?? "").trim().split(/\r?\n/).filter(Boolean)[0] ?? "";
    return none(`❌ ffmpeg 解码 ${label} 失败${err ? "：" + err.slice(0, 160) : ""}`);
  }
  const frames = Math.floor(out.length / 4);
  if (frames <= 0) return none("❌ 音频没有样本");
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) samples[i] = out.readFloatLE(i * 4);
  const seconds = frames / FFMPEG_SAMPLE_RATE;
  return {
    data: samples,
    seconds,
    truncated: seconds >= MAX_SECONDS - 1e-3,
    err: "",
  };
}

/** 读 WAV 头（采样率 / 声道 / 位深 / 时长）；失败返回 { error }。 */
export function wavHeader(path: string): WavHeader | { error: string } {
  try {
    if (!path) return { error: "未指定音频路径" };
    let st;
    try {
      st = statSync(path);
    } catch {
      return { error: `文件不存在：${path}` };
    }
    if (!st.isFile()) return { error: `文件不存在：${path}` };
    const ext = extname(path).toLowerCase();
    if (ext !== ".wav") {
      return { error: `未迁移：需要解码器（wavHeader 只解析 WAV 头，收到 ${formatName(ext)}）` };
    }
    const p = parseWavBuffer(readFileSync(path));
    return {
      format: "WAV",
      subtype: p.subtype,
      channels: p.channels,
      sample_rate: p.sampleRate,
      bits: p.bits,
      frames: p.totalFrames,
      duration: roundTo(p.totalFrames / p.sampleRate, 3),
    };
  } catch (e) {
    return { error: String((e as Error).message).slice(0, 200) };
  }
}

interface LoadResult {
  data: Float32Array[] | null;
  sr: number;
  meta: AudioMeta | null;
  err: string;
}

/** 读音频 → (每声道样本, 采样率, meta, 错误文本)。WAV 内置解析，其余交给 ffmpeg。 */
export function loadAudio(path: string): LoadResult {
  const none = (err: string): LoadResult => ({ data: null, sr: 0, meta: null, err });
  if (!path) return none("❌ 未指定音频路径");
  let st;
  try {
    st = statSync(path);
  } catch {
    return none(`❌ 文件不存在：${path}`);
  }
  if (!st.isFile()) return none(`❌ 文件不存在：${path}`);
  if (st.size <= 0) return none(`❌ 文件是空的：${basename(path)}`);
  if (st.size > MAX_BYTES) {
    return none(`❌ 文件太大（${(st.size / 1e6).toFixed(1)}MB），音频自检只处理 ${MAX_BYTES >> 20}MB 以内`);
  }
  const ext = extname(path).toLowerCase();
  if (ext !== ".wav") {
    if (!FFMPEG_EXTS.has(ext)) {
      return none(`❌ 未迁移：需要解码器（只支持 WAV / FLAC / OGG / MP3 / M4A，收到 ${formatName(ext)}）`);
    }
    const decoded = decodeWithFfmpeg(path, ext);
    if (!decoded.data) return none(decoded.err);
    const meta: AudioMeta = {
      path,
      name: basename(path),
      format: formatName(ext),
      subtype: "F32LE",
      sr: FFMPEG_SAMPLE_RATE,
      channels: 1,
      seconds: roundTo(decoded.seconds, 3),
      truncated: decoded.truncated,
    };
    return { data: [decoded.data], sr: FFMPEG_SAMPLE_RATE, meta, err: "" };
  }
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch (e) {
    return none(`❌ 读取音频失败：${(e as Error).message}`);
  }
  let p: ParsedWav;
  try {
    p = parseWavBuffer(buf);
  } catch (e) {
    return none(`❌ 读取音频失败：${(e as Error).message}`);
  }
  const frames = Math.min(p.totalFrames, Math.floor(MAX_SECONDS * p.sampleRate));
  if (frames <= 0 || p.sampleRate <= 0) return none("❌ 音频没有样本");
  const data: Float32Array[] = [];
  for (let c = 0; c < p.channels; c += 1) data.push(new Float32Array(frames));
  const bps = p.bytesPerSample;
  for (let f = 0; f < frames; f += 1) {
    const base = p.dataOff + f * p.blockAlign;
    for (let c = 0; c < p.channels; c += 1) {
      const pos = base + c * bps;
      let v = 0;
      if (p.audioFormat === 3) {
        v = p.bits === 64 ? buf.readDoubleLE(pos) : buf.readFloatLE(pos);
      } else if (p.bits === 8) {
        v = (buf[pos] - 128) / 128;
      } else if (p.bits === 16) {
        v = buf.readInt16LE(pos) / 32768;
      } else if (p.bits === 24) {
        let iv = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
        if (iv & 0x800000) iv -= 0x1000000;
        v = iv / 8388608;
      } else {
        v = buf.readInt32LE(pos) / 2147483648;
      }
      data[c][f] = v;
    }
  }
  const meta: AudioMeta = {
    path,
    name: basename(path),
    format: "WAV",
    subtype: p.subtype,
    sr: p.sampleRate,
    channels: p.channels,
    seconds: roundTo(frames / p.sampleRate, 3),
    truncated: p.totalFrames > frames,
  };
  return { data, sr: p.sampleRate, meta, err: "" };
}

/** 多声道下混成单声道（取平均，避免左右相消时把能量算丢）。 */
export function monoDownmix(data: Float32Array[]): Float64Array {
  const ch = data.length;
  const n = ch ? data[0].length : 0;
  const out = new Float64Array(n);
  if (!ch) return out;
  if (ch === 1) {
    for (let i = 0; i < n; i += 1) out[i] = data[0][i];
    return out;
  }
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let c = 0; c < ch; c += 1) s += data[c][i];
    out[i] = s / ch;
  }
  return out;
}

// ============================================================
// 2. 基础测量
// ============================================================

/** 线性幅度 → dBFS；0 给 -180（不返回 -Infinity，后面还要算差值）。 */
export function db(v: number): number {
  return 20 * Math.log10(Math.max(v, 1e-9));
}

export interface Envelope {
  env: Float64Array;
  times: Float64Array;
  hop: number;
}

/** 20ms 短时 RMS 包络 + 每帧中心时间。 */
export function envelope(x: Float64Array, sr: number): Envelope {
  const win = Math.max(8, Math.trunc(sr * ENV_WIN));
  const hop = Math.max(1, Math.trunc(win / 2));
  const n = x.length < win ? 1 : 1 + Math.trunc((x.length - win) / hop);
  const env = new Float64Array(n);
  const times = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const start = i * hop;
    let s = 0;
    for (let j = 0; j < win; j += 1) {
      const idx = start + j;
      const v = idx < x.length ? x[idx] : 0;
      s += v * v;
    }
    env[i] = Math.sqrt(s / win);
    times[i] = (i * hop + win / 2) / sr;
  }
  return { env, times, hop };
}

/** 第一个 <= thr 的下标；没有就返回 -1。 */
export function firstBelow(arr: Float64Array, thr: number): number {
  for (let i = 0; i < arr.length; i += 1) if (arr[i] <= thr) return i;
  return -1;
}

/** 第一个 >= thr 的下标；没有就返回 -1。 */
export function firstAbove(arr: Float64Array, thr: number, len = arr.length): number {
  const n = Math.min(len, arr.length);
  for (let i = 0; i < n; i += 1) if (arr[i] >= thr) return i;
  return -1;
}

/** Schroeder 反向积分估 RT60（秒）；不满足条件返回 null。 */
export function rt60(x: Float64Array, sr: number, peakIdx: number): number | null {
  const seg = x.subarray(Math.max(0, peakIdx));
  if (seg.length < Math.trunc(sr * 0.08)) return null;
  const rev = new Float64Array(seg.length);
  let acc = 0;
  for (let i = seg.length - 1; i >= 0; i -= 1) {
    acc += seg[i] * seg[i];
    rev[i] = acc;
  }
  if (rev[0] <= 0) return null;
  const dbArr = new Float64Array(seg.length);
  for (let i = 0; i < seg.length; i += 1) {
    dbArr[i] = 10 * Math.log10(rev[i] / rev[0] + 1e-20);
  }
  if (dbArr[dbArr.length - 1] > -30.0) return null; // 文件在衰减完成前就结束了
  const i5 = firstBelow(dbArr, -5.0);
  const i25 = firstBelow(dbArr, -25.0);
  if (i5 < 0 || i25 <= i5) return null;
  const slope = (dbArr[i25] - dbArr[i5]) / ((i25 - i5) / sr);
  if (slope >= -1e-6) return null;
  const val = -60.0 / slope;
  return val >= 0.01 && val <= 20.0 ? val : null;
}

/** 原地 radix-2 Cooley–Tukey FFT（长度必须是 2 的幂）。 */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j += 1) {
        const aRe = re[i + j];
        const aIm = im[i + j];
        const bRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const bIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = aRe + bRe;
        im[i + j] = aIm + bIm;
        re[i + j + half] = aRe - bRe;
        im[i + j + half] = aIm - bIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

/** 实数序列的逆 FFT（输入是实功率谱），只返回实部。 */
function ifftReal(power: Float64Array): Float64Array {
  const n = power.length;
  const re = Float64Array.from(power);
  const im = new Float64Array(n);
  fft(re, im);
  for (let i = 0; i < n; i += 1) re[i] /= n;
  return re;
}

/** 频谱形状：质心、85% 滚降、平坦度、通量、四段频带能量占比。 */
export function spectrum(x: Float64Array, sr: number): SpectrumResult | null {
  let nfft = NFFT;
  while (nfft > x.length && nfft > 256) nfft >>= 1;
  if (nfft < 64) return null;
  const hop = Math.trunc(nfft / 2);
  const total = x.length < nfft ? 1 : 1 + Math.trunc((x.length - nfft) / hop);
  const take = Math.min(total, MAX_SPEC_FRAMES);
  const picks = new Int32Array(take);
  if (total > MAX_SPEC_FRAMES) {
    for (let i = 0; i < take; i += 1) {
      picks[i] = Math.trunc((i * (total - 1)) / (take - 1));
    }
  } else {
    for (let i = 0; i < take; i += 1) picks[i] = i;
  }

  const win = new Float64Array(nfft);
  const denom = nfft - 1;
  for (let i = 0; i < nfft; i += 1) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / denom);

  const bins = Math.trunc(nfft / 2) + 1;
  const freqs = new Float64Array(bins);
  for (let k = 0; k < bins; k += 1) freqs[k] = (k * sr) / nfft;
  const edges: Array<[number, number]> = [[0, 200], [200, 1000], [1000, 4000], [4000, sr / 2 + 1]];
  const bandOf = new Int8Array(bins).fill(-1);
  for (let k = 0; k < bins; k += 1) {
    for (let b = 0; b < edges.length; b += 1) {
      if (freqs[k] >= edges[b][0] && freqs[k] < edges[b][1]) {
        bandOf[k] = b;
        break;
      }
    }
  }

  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  const power = new Float64Array(bins);
  const mag = new Float64Array(bins);
  let prevNorm: Float64Array | null = null;
  let norm = new Float64Array(bins);

  let centroidSum = 0;
  let totalP0 = 0;
  let rollSum = 0;
  let flatSum = 0;
  let fluxSum = 0;
  let fluxPairs = 0;
  let bandTotal = 0;
  const bandSums = new Float64Array(4);

  for (let fi = 0; fi < take; fi += 1) {
    const start = picks[fi] * hop;
    for (let j = 0; j < nfft; j += 1) {
      const idx = start + j;
      re[j] = (idx < x.length ? x[idx] : 0) * win[j];
      im[j] = 0;
    }
    fft(re, im);

    let framePower = 0;
    let magSum = 0;
    for (let k = 0; k < bins; k += 1) {
      const m = Math.hypot(re[k], im[k]) + 1e-9;
      mag[k] = m;
      power[k] = m * m;
      framePower += power[k];
      magSum += m;
      centroidSum += freqs[k] * power[k];
      bandSums[bandOf[k] >= 0 ? bandOf[k] : 3] += power[k];
    }
    totalP0 += framePower;
    bandTotal += framePower;

    // 85% 滚降：逐帧累积能量
    const last = Math.max(framePower, EPS);
    let cum = 0;
    let rollIdx = 0;
    for (let k = 0; k < bins; k += 1) {
      cum += power[k];
      if (cum / last >= 0.85) {
        rollIdx = k;
        break;
      }
    }
    rollSum += freqs[rollIdx];

    let logSum = 0;
    for (let k = 0; k < bins; k += 1) logSum += Math.log(power[k] + 1e-20);
    flatSum += Math.exp(logSum / bins) / Math.max(framePower / bins, 1e-20);

    const normDen = Math.max(magSum, EPS);
    for (let k = 0; k < bins; k += 1) norm[k] = mag[k] / normDen;
    if (prevNorm) {
      let d = 0;
      for (let k = 0; k < bins; k += 1) {
        const diff = norm[k] - prevNorm[k];
        if (diff > 0) d += diff;
      }
      fluxSum += d;
      fluxPairs += 1;
    }
    const tmp: Float64Array = prevNorm ?? new Float64Array(bins);
    tmp.set(norm);
    prevNorm = tmp;
    norm = new Float64Array(bins);
  }

  const ratios: number[] = [];
  for (let b = 0; b < 4; b += 1) ratios.push(totalP0 > 0 ? bandSums[b] / totalP0 : 0);
  return {
    centroid: totalP0 > 0 ? centroidSum / totalP0 : 0,
    rolloff: take > 0 ? rollSum / take : 0,
    flatness: take > 0 ? flatSum / take : 0,
    flux: fluxPairs > 0 ? fluxSum / fluxPairs : 0,
    bands: ratios,
    totalPower: bandTotal,
  };
}

/** 自相关找基频：判断「音调性」还是「噪声性」。 */
export function tonal(x: Float64Array, sr: number): TonalMetric | null {
  const n = Math.min(x.length, Math.trunc(sr * 1.0));
  if (n < 256) return null;
  let seg: Float64Array;
  if (x.length > n) {
    // 取能量最大的 1 秒，而不是固定取开头（音效开头常有静音）
    const step = Math.max(1, Math.trunc(n / 4));
    let bestI = 0;
    let bestE = -1;
    for (let i = 0; i + n <= x.length; i += step) {
      let s = 0;
      for (let j = 0; j < n; j += 1) s += x[i + j] * x[i + j];
      const e = s / n;
      if (e > bestE) {
        bestE = e;
        bestI = i;
      }
    }
    seg = x.slice(bestI, bestI + n);
  } else {
    seg = x.slice(0, n);
  }
  let mean = 0;
  for (let i = 0; i < seg.length; i += 1) mean += seg[i];
  mean /= seg.length;
  let ms = 0;
  for (let i = 0; i < seg.length; i += 1) {
    seg[i] -= mean;
    ms += seg[i] * seg[i];
  }
  if (ms / seg.length <= 0) return null;

  let size = 1;
  while (size < 2 * seg.length - 1) size <<= 1;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(seg);
  fft(re, im);
  const power = new Float64Array(size);
  for (let i = 0; i < size; i += 1) power[i] = re[i] * re[i] + im[i] * im[i];
  const ac = ifftReal(power);
  if (ac[0] <= 0) return null;
  const scale = ac[0];
  const lagMin = Math.max(2, Math.trunc(sr / 2000));
  const lagMax = Math.min(seg.length - 1, Math.trunc(sr / 50));
  if (lagMax <= lagMin) return null;
  let bestLag = lagMin;
  let bestVal = ac[lagMin] / scale;
  for (let k = lagMin + 1; k < lagMax; k += 1) {
    const v = ac[k] / scale;
    if (v > bestVal) {
      bestVal = v;
      bestLag = k;
    }
  }
  const strength = bestVal;
  if (strength < TONAL_MIN) return { f0: 0, strength };
  return { f0: sr / bestLag, strength };
}

/** 过阈值上升沿计数；30ms 内的抖动算同一个事件。 */
export function eventCount(envDb: Float64Array, hop: number, sr: number, peakDb: number): number {
  if (envDb.length < 3) return 0;
  const thr = Math.max(peakDb - 25.0, percentileValue(envDb, 70));
  const above = new Uint8Array(envDb.length);
  for (let i = 0; i < envDb.length; i += 1) above[i] = envDb[i] > thr ? 1 : 0;
  // 从第 0 帧就超过阈值也算一次事件：音效常常是「一上来就是峰值」
  let rises = above[0] ? 1 : 0;
  let lastT = above[0] ? 0 : -1e9;
  for (let i = 1; i < above.length; i += 1) {
    if (above[i] && !above[i - 1]) {
      const t = (i * hop) / sr;
      if (t - lastT >= 0.03) {
        rises += 1;
        lastT = t;
      }
    }
  }
  return rises;
}

/** 峰值之后 250ms 起的能量占整段尾部的比例。 */
export function lateRatio(x: Float64Array, sr: number, peakIdx: number, start = 0.25): number {
  const seg = x.subarray(Math.max(0, peakIdx));
  const n0 = Math.trunc(start * sr);
  let total = 0;
  for (let i = 0; i < seg.length; i += 1) total += seg[i] * seg[i];
  if (total <= 0 || seg.length <= n0) return 0;
  let late = 0;
  for (let i = n0; i < seg.length; i += 1) late += seg[i] * seg[i];
  return late / total;
}

/** 左右声道相关度与宽度；单声道返回 null。 */
export function stereo(data: Float32Array[]): StereoMetric | null {
  if (data.length < 2) return null;
  const left = data[0];
  const right = data[1];
  const n = Math.min(left.length, right.length);
  if (n === 0) return { corr: 1, width: 0 };
  let ml = 0;
  let mr = 0;
  for (let i = 0; i < n; i += 1) {
    ml += left[i];
    mr += right[i];
  }
  ml /= n;
  mr /= n;
  let vl = 0;
  let vr = 0;
  let cov = 0;
  let diffSq = 0;
  let eL = 0;
  let eR = 0;
  for (let i = 0; i < n; i += 1) {
    const dl = left[i] - ml;
    const dr = right[i] - mr;
    vl += dl * dl;
    vr += dr * dr;
    cov += dl * dr;
    const d = left[i] - right[i];
    diffSq += d * d;
    eL += left[i] * left[i];
    eR += right[i] * right[i];
  }
  const stdL = Math.sqrt(vl / n);
  const stdR = Math.sqrt(vr / n);
  if (stdL < 1e-9 || stdR < 1e-9) return { corr: 1, width: 0 };
  const corr = cov / n / (stdL * stdR);
  const denom = Math.sqrt(eL / n) + Math.sqrt(eR / n) + EPS;
  return { corr, width: Math.sqrt(diffSq / n) / denom };
}

/** 过零率：相邻样本符号翻转的比例。 */
export function zeroCrossingRate(x: Float64Array): number {
  if (x.length < 2) return 0;
  let hits = 0;
  for (let i = 1; i < x.length; i += 1) {
    if ((x[i - 1] < 0 && x[i] > 0) || (x[i - 1] > 0 && x[i] < 0)) hits += 1;
  }
  return hits / (x.length - 1);
}

/** 线性插值分位数（对齐 numpy percentile 默认 linear）。 */
function percentileValue(arr: Float64Array, q: number): number {
  const n = arr.length;
  if (!n) return 0;
  const sorted = Array.from(arr).sort((a, b) => a - b);
  const rank = ((n - 1) * q) / 100;
  const lo = Math.floor(rank);
  const hi = Math.min(n - 1, Math.ceil(rank));
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

function argMax(arr: Float64Array): number {
  let best = 0;
  for (let i = 1; i < arr.length; i += 1) if (arr[i] > arr[best]) best = i;
  return best;
}

// ============================================================
// 3. 汇总
// ============================================================

/** 线性映射到 0–1 并夹住（代理分数用的唯一缩放方式）。 */
export function norm(v: number, lo: number, hi: number): number {
  if (hi === lo) return 0;
  return clamp01((v - lo) / (hi - lo));
}

/** 四类感受的代理分数。公式见 PROXY_FORMULAS，改动必须同步改文案。 */
export function proxies(f: Features): Record<string, number> {
  const bands = f.bands.length ? f.bands : [0, 0, 0, 0];
  const low = bands[0] + bands[1] * 0.3; // 低频占比（200Hz 以下权重最高）
  const attack = norm(f.attackMs, 120.0, 5.0); // 越短越陡
  const crest = norm(f.crestDb, 3.0, 18.0);
  const impact = 0.45 * norm(low, 0.05, 0.6) + 0.35 * attack + 0.2 * crest;

  const density = norm(f.eventsPerSec, 0.5, 8.0);
  const tight = 1.0 - norm(f.dynRangeDb, 3.0, 30.0);
  const pressure = 0.4 * density + 0.35 * tight + 0.25 * norm(low, 0.05, 0.5);

  const tailRatio = norm(f.lateRatio, 0.02, 0.6);
  const width = norm(f.stereo ? f.stereo.width : 0.0, 0.0, 0.6);
  const space = 0.5 * norm(f.rt60 ?? 0.0, 0.05, 1.5) + 0.3 * tailRatio + 0.2 * width;

  const clarity = 0.55 * norm(f.centroid, 500.0, 6000.0) + 0.45 * (1.0 - norm(f.flatness, 0.0, 0.5));
  return { 冲击: impact, 压迫: pressure, 空间: space, 清晰: clarity };
}

/** 每 0.5 秒一个「压力」值 → 字符条。 */
export function pressureCurve(env: Float64Array, sr: number, hop: number, lowRatio: number): string {
  if (env.length === 0) return "";
  const step = Math.max(1, Math.trunc((CURVE_WIN * sr) / hop));
  let peak = 0;
  for (let i = 0; i < env.length; i += 1) if (env[i] > peak) peak = env[i];
  if (!peak) peak = 1;
  const vals: number[] = [];
  for (let i = 0; i < env.length; i += step) {
    const end = Math.min(i + step, env.length);
    let s = 0;
    for (let j = i; j < end; j += 1) s += env[j] * env[j];
    const energy = Math.sqrt(s / (end - i)) / peak;
    vals.push(0.65 * energy + 0.35 * lowRatio);
  }
  if (!vals.length) return "";
  let hi = 0;
  for (const v of vals) if (v > hi) hi = v;
  if (!hi) hi = 1;
  const out: string[] = [];
  for (const v of vals) {
    const k = Math.round((v / hi) * (BARS.length - 1));
    out.push(BARS[Math.min(BARS.length - 1, Math.max(0, k))]);
  }
  return out.join("");
}

/** 完整分析。返回 (features, 错误文本)。 */
export function features(path: string): { features: Features | null; err: string } {
  const loaded = loadAudio(path);
  if (loaded.err) return { features: null, err: loaded.err };
  const meta = loaded.meta as AudioMeta;
  const data = loaded.data as Float32Array[];
  const sr = loaded.sr;
  const x = monoDownmix(data);
  const seconds = x.length / sr;
  const { env, times, hop } = envelope(x, sr);
  let envDb = new Float64Array(env.length);
  for (let i = 0; i < env.length; i += 1) envDb[i] = db(env[i]);
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < x.length; i += 1) {
    const a = Math.abs(x[i]);
    if (a > peak) peak = a;
    sumSq += x[i] * x[i];
  }
  const peakDb = db(peak);
  const rms = Math.sqrt(sumSq / Math.max(1, x.length));
  const rmsDb = db(rms);

  const silent = peak < 1e-6;
  if (silent) envDb.fill(-180.0);

  const p95 = percentileValue(envDb, 95);
  const p50 = percentileValue(envDb, 50);
  const p10 = percentileValue(envDb, 10);
  const crestDb = peakDb - rmsDb;

  const idxPeak = env.length ? argMax(env) : 0;
  const peakTime = times.length ? times[idxPeak] : 0.0;
  const pkEnv = env.length ? env[idxPeak] : 0.0;
  let attackMs = 0.0;
  if (pkEnv > 0) {
    const i10 = firstAbove(env, 0.1 * pkEnv, idxPeak + 1);
    const i90 = firstAbove(env, 0.9 * pkEnv, idxPeak + 1);
    attackMs = i10 >= 0 && i10 <= i90 ? Math.max(0, ((i90 - i10) * hop * 1000) / sr) : 0.0;
  }

  let tailS = 0.0;
  let tailTruncated = false;
  if (pkEnv > 0) {
    const thr = db(pkEnv * 1e-3); // 比峰值低 60dB
    let lastAbove = -1;
    for (let i = 0; i < envDb.length; i += 1) if (envDb[i] > thr) lastAbove = i;
    if (lastAbove >= 0) {
      tailS = Math.max(0.0, times[lastAbove] - times[idxPeak]);
      tailTruncated = lastAbove >= envDb.length - 1;
    }
  }

  const peakIdx = Math.trunc(peakTime * sr);
  const segIdx = Math.min(Math.max(0, peakIdx), Math.max(0, x.length - 1));
  const rt = pkEnv > 0 ? rt60(x, sr, segIdx) : null;
  const late = pkEnv > 0 ? lateRatio(x, sr, segIdx) : 0.0;
  const spec = spectrum(x, sr);
  const ton = tonal(x, sr);
  const events = silent ? 0 : eventCount(envDb, hop, sr, peakDb);

  let clipHits = 0;
  for (let i = 0; i < x.length; i += 1) if (Math.abs(x[i]) >= 0.999) clipHits += 1;
  const clipRatio = clipHits / Math.max(1, x.length);

  let dc = 0;
  for (let i = 0; i < x.length; i += 1) dc += x[i];
  dc /= Math.max(1, x.length);

  let silentFrames = 0;
  for (let i = 0; i < envDb.length; i += 1) if (envDb[i] < -50.0) silentFrames += 1;
  const silenceRatio = silent ? 1.0 : silentFrames / Math.max(1, envDb.length);

  const f: Features = {
    meta,
    seconds: roundTo(seconds, 3),
    peakDb,
    rmsDb,
    crestDb,
    clipRatio,
    dc,
    p95,
    p50,
    p10,
    dynRangeDb: p95 - p10,
    attackMs,
    peakTime,
    tailS,
    tailTruncated,
    rt60: rt,
    lateRatio: late,
    centroid: spec ? spec.centroid : 0.0,
    rolloff: spec ? spec.rolloff : 0.0,
    flatness: spec ? spec.flatness : 0.0,
    flux: spec ? spec.flux : 0.0,
    bands: spec ? spec.bands : [0.0, 0.0, 0.0, 0.0],
    eventsPerSec: seconds > 0 ? events / seconds : 0.0,
    silenceRatio,
    zcr: zeroCrossingRate(x),
    tonal: ton ?? {},
    stereo: stereo(data),
    silent,
    envDb,
    hop,
    sr,
    proxies: { 冲击: 0, 压迫: 0, 空间: 0, 清晰: 0 },
    curve: "",
  };
  f.proxies = proxies(f);
  f.curve = pressureCurve(env, sr, hop, f.bands.length ? f.bands[0] : 0.0);
  return { features: f, err: "" };
}

// ============================================================
// 4. 文本报告
// ============================================================

function fmt(v: number | null, unit = "", nd = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "不适用";
  return v.toFixed(nd) + unit;
}

function signed(v: number, nd: number, unit = ""): string {
  return (v >= 0 ? "+" : "") + v.toFixed(nd) + unit;
}

/** 单个文件的体检报告文本。 */
export function render(f: Features): string {
  const m = f.meta;
  const ch = m.channels === 1 ? "单声道" : (m.channels === 2 ? "立体声" : `${m.channels} 声道`);
  const lines: string[] = [
    `音频自检：${m.name}`,
    `格式：${m.format || "未知"}${m.subtype ? " " + m.subtype : ""} / ${m.sr}Hz / ${ch} / ${f.seconds.toFixed(2)}s`
      + (m.truncated ? `（已截断到 ${MAX_SECONDS.toFixed(0)}s）` : ""),
  ];
  if (f.silent) {
    lines.push("电平：全程静音（峰值低于 −120dBFS）——没有任何可分析的内容");
    lines.push("", PROXY_FORMULAS, "",
      "结论：这是静音文件。以上为确定性测量；听感仍需人耳确认。");
    return lines.join("\n");
  }

  lines.push(
    `电平：峰值 ${f.peakDb.toFixed(1)} dBFS | RMS ${f.rmsDb.toFixed(1)} dBFS | 峰值因数 ${f.crestDb.toFixed(1)} dB | 削波 ${(f.clipRatio * 100).toFixed(3)}% | 直流 ${signed(f.dc, 4)}`,
    `响度：p95 ${f.p95.toFixed(1)} / p50 ${f.p50.toFixed(1)} / p10 ${f.p10.toFixed(1)} dBFS | 动态范围 ${f.dynRangeDb.toFixed(1)} dB`,
    `包络：起音 ${f.attackMs < 1 ? `<${(ENV_WIN * 500).toFixed(0)}ms` : `${f.attackMs.toFixed(1)}ms`} | 峰值 @${(f.peakTime * 1000).toFixed(0)}ms | 尾部 ${f.tailS.toFixed(2)}s`
      + (f.tailTruncated ? "（结束时仍未衰减到 −60dB）" : ""),
    `混响：RT60 ${fmt(f.rt60, "s")}（外推） | 250ms 后能量 ${(f.lateRatio * 100).toFixed(0)}%`,
    `频谱：质心 ${f.centroid.toFixed(0)}Hz | 85%滚降 ${f.rolloff.toFixed(0)}Hz | 平坦度 ${f.flatness.toFixed(2)} | 通量 ${f.flux.toFixed(2)}`,
    `频带：<200Hz ${(f.bands[0] * 100).toFixed(0)}% | 200–1k ${(f.bands[1] * 100).toFixed(0)}% | 1k–4k ${(f.bands[2] * 100).toFixed(0)}% | >4k ${(f.bands[3] * 100).toFixed(0)}%`,
    `事件：${f.eventsPerSec.toFixed(1)} 次/秒 | 静默占比 ${(f.silenceRatio * 100).toFixed(0)}%`,
  );
  const ton = f.tonal as Partial<TonalMetric>;
  if (Object.keys(ton).length) {
    if (ton.f0) {
      lines.push(`音调性：有明确基频 ≈${Number(ton.f0).toFixed(0)}Hz（自相关 ${Number(ton.strength).toFixed(2)}）`);
    } else {
      lines.push(`音调性：无明确基频（噪声性，自相关 ${Number(ton.strength ?? 0).toFixed(2)}）`);
    }
  }
  const st = f.stereo;
  lines.push(`立体声：${!st ? "单声道" : `左右相关 ${st.corr.toFixed(2)} | 宽度 ${st.width.toFixed(2)}`}`);
  lines.push(
    "代理分数：" + Object.entries(f.proxies).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(" | "),
    `压力曲线（每 ${CURVE_WIN.toFixed(1)}s）：${f.curve || "—"}`,
    "",
    PROXY_FORMULAS,
    "",
    "结论：以上是确定性测量；「好不好听 / 紧不紧张」需人耳确认，不要把代理分数当结论。",
  );
  return lines.join("\n");
}

/** 单文件体检，返回可直接回灌模型的文本。 */
export function probe(path: string): string {
  const { features: f, err } = features(path);
  return err ? err : render(f as Features);
}

// ============================================================
// 5. A/B 对比
// ============================================================

function interpAt(fraction: number, arr: Float64Array): number {
  const n = arr.length;
  if (!n) return 0;
  if (n === 1) return arr[0];
  const pos = fraction * (n - 1);
  const i0 = Math.floor(pos);
  const i1 = Math.min(n - 1, i0 + 1);
  const w = pos - i0;
  return arr[i0] * (1 - w) + arr[i1] * w;
}

/** 两条包络的相关系数（各自先减均值，抵消整体响度差）。 */
export function shapeCorr(a: Float64Array, b: Float64Array): number {
  const n = 480;
  const xa = new Float64Array(n);
  const xb = new Float64Array(n);
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i += 1) {
    const t = i / (n - 1);
    xa[i] = interpAt(t, a);
    xb[i] = interpAt(t, b);
    ma += xa[i];
    mb += xb[i];
  }
  ma /= n;
  mb /= n;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    xa[i] -= ma;
    xb[i] -= mb;
    dot += xa[i] * xb[i];
    na += xa[i] * xa[i];
    nb += xb[i] * xb[i];
  }
  const den = Math.sqrt(na) * Math.sqrt(nb);
  return den > 0 ? dot / den : 0;
}

/** 一行差值；(文本, 归一化后的变化幅度)；任一侧缺失时返回 [null, 0]。 */
export function delta(
  label: string, va: number | null, vb: number | null,
  unit = "", nd = 2, typical = 1.0,
): [string | null, number] {
  if (va === null || vb === null || !Number.isFinite(va) || !Number.isFinite(vb)) return [null, 0];
  const d = vb - va;
  const txt = `${label}：${fmt(va, unit, nd)} → ${fmt(vb, unit, nd)}（${signed(d, 2)}${unit}）`;
  return [txt, Math.abs(d) / typical];
}

/** A/B 对比：先剔除整体响度差，再比形状与结构。 */
export function compare(pathA: string, pathB: string): string {
  const ra = features(pathA);
  if (ra.err) return ra.err;
  const rb = features(pathB);
  if (rb.err) return rb.err;
  const fa = ra.features as Features;
  const fb = rb.features as Features;
  if (fa.silent || fb.silent) {
    return `⚠️ 其中一个是静音文件，无法比较：${fa.silent ? "A 静音" : "A 正常"} / ${fb.silent ? "B 静音" : "B 正常"}`;
  }

  const dRms = fb.rmsDb - fa.rmsDb;
  const corr = shapeCorr(fa.envDb, fb.envDb);

  // 每项的 typical 是「同类音效里算明显的改变量」，只用来挑出变化最大的几项
  const candidates: Array<[string | null, number]> = [
    delta("时长", fa.seconds, fb.seconds, "s", 2, 1.0),
    delta("起音", fa.attackMs, fb.attackMs, "ms", 1, 50.0),
    delta("动态范围", fa.dynRangeDb, fb.dynRangeDb, "dB", 1, 10.0),
    delta("RT60", fa.rt60, fb.rt60, "s", 2, 0.3),
    delta("尾能量占比", fa.lateRatio, fb.lateRatio, "", 2, 0.2),
    delta("尾部", fa.tailS, fb.tailS, "s", 2, 0.3),
    delta("频谱质心", fa.centroid, fb.centroid, "Hz", 0, 1000.0),
    delta("低频占比", fa.bands[0], fb.bands[0], "", 3, 0.2),
    delta("事件密度", fa.eventsPerSec, fb.eventsPerSec, "/s", 1, 2.0),
    delta("峰值因数", fa.crestDb, fb.crestDb, "dB", 1, 4.0),
  ];
  const rows = candidates.filter((r): r is [string, number] => r[0] !== null);

  const ranked = rows.slice().sort((a, b) => b[1] - a[1]);
  // 阈值 0.02：浮点误差级别的差异不算「结构性变化」，否则纯变响也会被说成改了频谱
  const top = ranked.slice(0, 2).filter((r) => r[1] >= 0.02).map((r) => r[0].split("：")[0]);

  const px = Object.keys(fa.proxies)
    .map((k) => `${k} ${signed(fb.proxies[k] - fa.proxies[k], 2)}`)
    .join(" | ");
  let concl: string;
  if (top.length) {
    concl = `结论：变化最大的是 ${top.join("、")}。以上是确定性测量；是否更好听仍需人耳确认。`;
  } else {
    concl = `结论：除整体响度外没有可测的结构性变化（形状相关 ${corr.toFixed(2)}）。以上是确定性测量；是否更好听仍需人耳确认。`;
  }
  const out: string[] = [
    "A/B 对比（B 相对 A；形状比较前已抵消整体响度差）",
    `A：${fa.meta.name}  ${fa.seconds.toFixed(2)}s / ${fa.meta.sr}Hz`,
    `B：${fb.meta.name}  ${fb.seconds.toFixed(2)}s / ${fb.meta.sr}Hz`,
    "",
    `响度：A ${fa.rmsDb.toFixed(1)} dBFS / B ${fb.rmsDb.toFixed(1)} dBFS（B 响 ${signed(dRms, 1)} dB，已从形状比较中剔除）`,
    `包络形状相关：${corr.toFixed(2)}（1 = 完全一致；低于 0.8 说明节奏/包络本身变了）`,
    "",
    "逐项差异：",
    ...rows.map((r) => "- " + r[0]),
    "",
    "代理差值：" + px,
    "",
    PROXY_FORMULAS,
    "",
    concl,
  ];
  return out.join("\n");
}
