/**
 * 语音识别 Worker：SenseVoice 分段近实时 + streaming 回退。
 *
 * sherpa-onnx 的 WASM 解码是同步 CPU 操作，放在 Worker 里执行，避免阻塞服务器事件循环。
 * 分段解码前按能量裁剪首尾静音/噪声，避免尾音幻觉；日志写 JSONL 到 data/stt-experiment.log。
 */
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { parentPort } from "node:worker_threads";
import sherpa, { type OfflineRecognizer, type OnlineRecognizer, type SttStream } from "sherpa-onnx";
export interface StreamModelFiles {
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
}
export interface SenseVoiceModelFiles {
  model: string;
  tokens: string;
}
type Engine = "streaming" | "sensevoice";
const STREAM_TTL = 120; // 空闲多久回收一条会话（秒）
const TARGET_RATE = 16000;
const FRAME_SAMPLES = 320;                        // 20ms（16k）能量帧
const SPEECH_MIN_FRAMES = 6;                      // 至少 120ms 过阈才算开始说话
const SILENCE_COMMIT_SAMPLES = Math.round(TARGET_RATE * 0.45); // 450ms 静音后提交分段
const MAX_SEGMENT_SAMPLES = TARGET_RATE * 30;     // 30s 安全上限（不再 8s 硬切）
const MIN_PARTIAL_SAMPLES = Math.round(TARGET_RATE * 0.25); // 250ms 后即可出部分文本
const PARTIAL_INTERVAL_MS = 300;                  // 部分文本最短解码间隔（长段自适应放宽）
const MIN_SPEECH_SAMPLES = Math.round(TARGET_RATE * 0.12); // 裁剪后不足 120ms 不解码
const HALLUCINATION_MAX_SAMPLES = Math.round(TARGET_RATE * 1.0);
const HALLUCINATION_RE = /^(?:yeah|you|ok|okay|oh|um|uh|hmm|the|a|so|and)[.!。！?？]*$/i;
let online: { key: string; rec: OnlineRecognizer } | null = null;
let offline: { key: string; rec: OfflineRecognizer } | null = null;
interface BaseSession {
  sid: string;
  logFile: string;
  startedAt: number;
  ts: number;
  feedCount: number;
}
interface StreamSession extends BaseSession {
  engine: "streaming";
  streamRec: OnlineRecognizer;
  stream: SttStream;
  streamingDecodeMs: number;
}
interface SenseSession extends BaseSession {
  engine: "sensevoice";
  rec: OfflineRecognizer;
  pending: Float32Array[];
  pendingSamples: number;
  segments: string[];
  partial: string;
  hasSpeech: boolean;
  speechFrameCount: number;
  trailingSilence: number;
  noiseFloor: number;
  lastDecodeAt: number;
  firstPartialAt: number | null;
  totalSamples: number;
  decodeCount: number;
  totalDecodeMs: number;
  maxDecodeMs: number;
  commitCount: number;
}
type Session = StreamSession | SenseSession;
const sessions = new Map<string, Session>();
function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
function logLine(file: string, entry: Record<string, unknown>): void {
  if (!file) return;
  try {
    appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    /* 日志失败不影响识别 */
  }
}
function onlineRecognizer(files: StreamModelFiles): OnlineRecognizer {
  const key = [files.encoder, files.decoder, files.joiner, files.tokens].join("\n");
  if (online?.key === key) return online.rec;
  online = {
    key, rec: sherpa.createOnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: {
        transducer: {
          encoder: files.encoder, decoder: files.decoder, joiner: files.joiner,
        }, tokens: files.tokens, numThreads: 2, provider: "cpu", debug: false,
        // 2025 版流式 zipformer 必须留空；填 "zipformer" 会让 WASM abort。
        modelType: "", modelingUnit: "cjkchar", bpeVocab: "",
      }, decodingMethod: "greedy_search", maxActivePaths: 4, enableEndpoint: 0, rule1MinTrailingSilence: 2.4,
      rule2MinTrailingSilence: 1.2, rule3MinUtteranceLength: 20,
    }),
  };
  return online.rec;
}
function senseVoiceRecognizer(files: SenseVoiceModelFiles): OfflineRecognizer {
  const key = `${files.model}\n${files.tokens}`;
  if (offline?.key === key) return offline.rec;
  offline = {
    key, rec: sherpa.createOfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: {
        senseVoice: { model: files.model, language: "", useInverseTextNormalization: true },
        tokens: files.tokens, numThreads: 2, provider: "cpu", debug: false,
      }, decodingMethod: "greedy_search",
    }),
  };
  return offline.rec;
}
function resample16k(samples: Float32Array, sampleRate: number): Float32Array {
  const sr = Math.trunc(sampleRate || 16000);
  if (sr === 16000) return samples;
  const ratio = sr / 16000;
  const n = Math.max(1, Math.trunc(samples.length / ratio));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const idx = Math.min(samples.length - 1, Math.trunc(i * ratio));
    out[i] = samples[idx] ?? 0;
  }
  return out;
}
function concatAudio(parts: Float32Array[]): Float32Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Float32Array(n);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
function frameRms(samples: Float32Array, off: number, len: number): number {
  let sum = 0;
  for (let i = off; i < off + len; i += 1) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  return Math.sqrt(sum / len);
}
/**
 * 按能量裁剪首尾静音/噪声：既去掉尾音幻觉的来源，也能缩短解码音频。
 * 返回 null 表示整段没有明显高于底噪的有效语音。
 */
function speechBounds(samples: Float32Array, threshold: number): { start: number; end: number } | null {
  const frames = Math.floor(samples.length / FRAME_SAMPLES);
  if (frames < 1) return null;
  const rmsList: number[] = [];
  let maxRms = 0;
  for (let f = 0; f < frames; f += 1) {
    const rms = frameRms(samples, f * FRAME_SAMPLES, FRAME_SAMPLES);
    rmsList.push(rms);
    if (rms > maxRms) maxRms = rms;
  }
  if (maxRms < threshold) return null;
  const cut = Math.max(0.006, maxRms * 0.18);
  let first = -1;
  let last = -1;
  for (let f = 0; f < frames; f += 1) {
    if ((rmsList[f] ?? 0) >= cut) {
      if (first < 0) first = f;
      last = f;
    }
  }
  if (first < 0) return null;
  const pad = Math.round(TARGET_RATE * 0.08);
  const start = Math.max(0, first * FRAME_SAMPLES - pad);
  const end = Math.min(samples.length, (last + 1) * FRAME_SAMPLES + pad);
  if (end - start < MIN_SPEECH_SAMPLES) return null;
  return { start, end };
}
function feedOnline(
  streamRec: OnlineRecognizer, stream: SttStream, pcm: Float32Array, sampleRate: number,
): { text: string; ms: number } {
  const t0 = performance.now();
  if (pcm.length) {
    stream.acceptWaveform(sampleRate, pcm);
    while (streamRec.isReady(stream)) streamRec.decode(stream);
  }
  return { text: (streamRec.getResult(stream)?.text ?? "").trim(), ms: performance.now() - t0 };
}
function decodeSense(
  session: SenseSession, samples: Float32Array, kind: "partial" | "commit" | "final",
): { text: string; ms: number } {
  const threshold = Math.max(0.008, session.noiseFloor * 3);
  const bounds = speechBounds(samples, threshold);
  if (!bounds) {
    logLine(session.logFile, {
      event: "decode_skip", sid: session.sid, engine: session.engine, kind,
      raw_ms: Math.round(samples.length / 16), reason: "no_speech",
    });
    return { text: "", ms: 0 };
  }
  const slice = samples.subarray(bounds.start, bounds.end);
  const t0 = performance.now();
  const stream = session.rec.createStream();
  let raw = "";
  try {
    stream.acceptWaveform(TARGET_RATE, slice);
    session.rec.decode(stream);
    raw = (session.rec.getResult(stream)?.text ?? "").trim();
  } finally {
    try { stream.free(); } catch { /* ignore */ }
  }
  const ms = performance.now() - t0;
  session.decodeCount += 1;
  session.totalDecodeMs += ms;
  if (ms > session.maxDecodeMs) session.maxDecodeMs = ms;
  const hallucinated = slice.length < HALLUCINATION_MAX_SAMPLES && HALLUCINATION_RE.test(raw);
  const text = hallucinated ? "" : raw;
  logLine(session.logFile, {
    event: "decode", sid: session.sid, engine: session.engine, kind,
    raw_ms: Math.round(samples.length / 16), audio_ms: Math.round(slice.length / 16),
    decode_ms: round1(ms), text, ...(hallucinated ? { filtered_raw: raw } : {}),
  });
  return { text, ms };
}
function sweep(): void {
  const now = Date.now() / 1000;
  for (const [sid, item] of sessions) {
    if (now - item.ts <= STREAM_TTL) continue;
    if (item.engine === "streaming") {
      try { item.stream.free(); } catch { /* ignore */ }
    }
    sessions.delete(sid);
  }
}
type WarmupRequest = { id: number; op: "warmup"; files: SenseVoiceModelFiles };
type StartRequest = {
  id: number;
  op: "start";
  engine: Engine;
  streamFiles: StreamModelFiles | null;
  senseFiles: SenseVoiceModelFiles | null;
  logFile: string;
};
type FeedRequest = { id: number; op: "feed"; sid: string; pcm: Float32Array; sampleRate: number };
type FinishRequest = { id: number; op: "finish"; sid: string };
type Request = WarmupRequest | StartRequest | FeedRequest | FinishRequest;
function startSession(req: StartRequest): string {
  sweep();
  const sid = randomBytes(6).toString("hex");
  const startedAt = performance.now();
  const engine: Engine = req.engine === "streaming" ? "streaming" : "sensevoice";
  let session: Session;
  if (engine === "streaming") {
    if (!req.streamFiles) throw new Error("缺少流式模型文件");
    const rec = onlineRecognizer(req.streamFiles);
    session = {
      sid, engine, logFile: req.logFile, startedAt, ts: Date.now() / 1000, feedCount: 0,
      streamRec: rec, stream: rec.createStream(), streamingDecodeMs: 0,
    };
  } else {
    if (!req.senseFiles) throw new Error("缺少 SenseVoice 模型文件");
    const rec = senseVoiceRecognizer(req.senseFiles);
    session = {
      sid, engine, logFile: req.logFile, startedAt, ts: Date.now() / 1000, feedCount: 0, rec,
      pending: [], pendingSamples: 0, segments: [], partial: "",
      hasSpeech: false, speechFrameCount: 0, trailingSilence: 0, noiseFloor: 0.003,
      lastDecodeAt: 0, firstPartialAt: null, totalSamples: 0,
      decodeCount: 0, totalDecodeMs: 0, maxDecodeMs: 0, commitCount: 0,
    };
  }
  sessions.set(sid, session);
  logLine(req.logFile, {
    event: "session_start", sid, engine,
    streamFiles: req.streamFiles, senseFiles: req.senseFiles,
    params: engine === "sensevoice" ? {
      maxSegmentMs: MAX_SEGMENT_SAMPLES / TARGET_RATE * 1000,
      silenceCommitMs: SILENCE_COMMIT_SAMPLES / TARGET_RATE * 1000,
      partialIntervalMs: PARTIAL_INTERVAL_MS,
      minPartialMs: MIN_PARTIAL_SAMPLES / TARGET_RATE * 1000,
      speechRmsBase: 0.008, speechRmsNoiseFactor: 3, initialNoiseFloor: 0.003,
    } : {},
  });
  return sid;
}
function feedSense(session: SenseSession, pcm: Float32Array, sampleRate: number): string {
  const samples = resample16k(pcm, sampleRate);
  if (samples.length) {
    // 前面的纯静音不要一直攒着，最多留 0.4s
    if (!session.hasSpeech && session.pendingSamples > TARGET_RATE * 0.4) {
      session.pending = [];
      session.pendingSamples = 0;
      session.speechFrameCount = 0;
    }
    session.pending.push(samples);
    session.pendingSamples += samples.length;
    session.totalSamples += samples.length;

    const threshold = Math.max(0.008, session.noiseFloor * 3);
    for (let off = 0; off + FRAME_SAMPLES <= samples.length; off += FRAME_SAMPLES) {
      const rms = frameRms(samples, off, FRAME_SAMPLES);
      if (rms >= threshold) {
        session.speechFrameCount += 1;
        if (!session.hasSpeech && session.speechFrameCount >= SPEECH_MIN_FRAMES) {
          session.hasSpeech = true;
          session.trailingSilence = 0;
        }
        if (session.hasSpeech) session.trailingSilence = 0;
      } else {
        session.noiseFloor = session.noiseFloor * 0.95 + rms * 0.05;
        if (session.hasSpeech) session.trailingSilence += FRAME_SAMPLES;
      }
    }

    const pendingMs = session.pendingSamples / 16;
    const trailingMs = session.trailingSilence / 16;
    const now = performance.now();
    const shouldCommit = session.hasSpeech
      && ((trailingMs >= SILENCE_COMMIT_SAMPLES / 16 && pendingMs >= 600)
        || session.pendingSamples >= MAX_SEGMENT_SAMPLES);
    if (shouldCommit) {
      const audio = concatAudio(session.pending);
      session.pending = [];
      session.pendingSamples = 0;
      session.partial = "";
      session.hasSpeech = false;
      session.speechFrameCount = 0;
      session.trailingSilence = 0;
      const res = decodeSense(session, audio, "commit");
      session.commitCount += 1;
      if (res.text) {
        session.segments.push(res.text);
        if (session.firstPartialAt === null) session.firstPartialAt = performance.now() - session.startedAt;
      }
      session.lastDecodeAt = performance.now();
    } else if (session.hasSpeech && session.pendingSamples >= MIN_PARTIAL_SAMPLES) {
      // 段越长解码越慢：自适应放宽间隔，避免长连续说话时 worker 一直满负荷
      const interval = Math.max(PARTIAL_INTERVAL_MS, pendingMs * 0.2);
      if (now - session.lastDecodeAt >= interval) {
        const audio = concatAudio(session.pending);
        const res = decodeSense(session, audio, "partial");
        session.partial = res.text;
        if (res.text && session.firstPartialAt === null) {
          session.firstPartialAt = performance.now() - session.startedAt;
        }
        session.lastDecodeAt = performance.now();
      }
    }
  }
  return (session.segments.join("") + session.partial).trim();
}
function feedSession(session: Session, pcm: Float32Array, sampleRate: number): string {
  session.feedCount += 1;
  session.ts = Date.now() / 1000;
  if (session.engine === "streaming") {
    const r = feedOnline(session.streamRec, session.stream, pcm, sampleRate);
    session.streamingDecodeMs += r.ms;
    return r.text;
  }
  return feedSense(session, pcm, sampleRate);
}
function finishSession(session: Session): string {
  const wallMs = performance.now() - session.startedAt;
  if (session.engine === "streaming") {
    let text = "";
    try {
      const t0 = performance.now();
      try { session.stream.inputFinished(); } catch { /* ignore */ }
      while (session.streamRec.isReady(session.stream)) session.streamRec.decode(session.stream);
      session.streamingDecodeMs += performance.now() - t0;
      text = (session.streamRec.getResult(session.stream)?.text ?? "").trim();
    } finally {
      try { session.stream.free(); } catch { /* ignore */ }
    }
    logLine(session.logFile, {
      event: "session_end", sid: session.sid, engine: "streaming",
      final_text: text, wall_ms: round1(wallMs), feed_count: session.feedCount,
      decode_ms: round1(session.streamingDecodeMs), final_text_chars: text.length,
    });
    return text;
  }

  let finalDecodeMs = 0;
  if (session.pendingSamples > 0 && session.hasSpeech) {
    const audio = concatAudio(session.pending);
    session.pending = [];
    session.pendingSamples = 0;
    session.partial = "";
    const res = decodeSense(session, audio, "final");
    finalDecodeMs = res.ms;
    if (res.text) {
      session.segments.push(res.text);
      if (session.firstPartialAt === null) session.firstPartialAt = wallMs;
    }
  }
  const finalText = session.segments.join("").trim();
  logLine(session.logFile, {
    event: "session_end", sid: session.sid, engine: "sensevoice",
    final_text: finalText, segments: session.segments,
    wall_ms: round1(wallMs),
    total_audio_ms: round1(session.totalSamples / 16),
    feed_count: session.feedCount,
    decode_count: session.decodeCount,
    commit_count: session.commitCount,
    total_decode_ms: round1(session.totalDecodeMs),
    max_decode_ms: round1(session.maxDecodeMs),
    first_partial_ms: session.firstPartialAt === null ? null : round1(session.firstPartialAt),
    final_decode_ms: round1(finalDecodeMs),
    final_text_chars: finalText.length,
  });
  return finalText;
}
function handle(req: Request): unknown {
  switch (req.op) {
    case "warmup":
      senseVoiceRecognizer(req.files);
      return true;
    case "start":
      return startSession(req);
    case "feed": {
      const item = sessions.get(req.sid);
      if (!item) return "";
      return feedSession(item, req.pcm, req.sampleRate);
    }
    case "finish": {
      const item = sessions.get(req.sid);
      if (!item) return "";
      sessions.delete(req.sid);
      return finishSession(item);
    }
  }
}
const port = parentPort;
if (port) {
  port.on("message", (req: Request) => {
    try {
      const result = handle(req);
      port.postMessage({ id: req.id, ok: true, result });
    } catch (err) {
      port.postMessage({
        id: req.id, ok: false, error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
