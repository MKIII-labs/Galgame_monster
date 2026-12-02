/**
 * 语音识别 Worker（对齐 app/speech.py）。
 *
 * sherpa-onnx 的 WASM 解码是同步 CPU 操作（0.2-0.7s），放在 Worker 里执行，
 * 避免阻塞服务器的 Bun 事件循环。识别器、流式会话、降噪器全部由本线程持有。
 */
import { randomBytes } from "node:crypto";
import { parentPort } from "node:worker_threads";
import sherpa, {
  type OfflineRecognizer,
  type OnlineRecognizer,
  type OnlineSpeechDenoiser,
  type SttStream,
} from "sherpa-onnx";

export interface SpeechModelFiles {
  model: string;
  tokens: string;
}

export interface StreamModelFiles {
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
}

const STREAM_TTL = 120; // 空闲多久回收一条流式会话（秒）
const MAX_FINAL_SAMPLES = 16000 * 180; // 两遍识别最多缓存 180 秒

let offline: { key: string; rec: OfflineRecognizer } | null = null;
let online: { key: string; rec: OnlineRecognizer } | null = null;
let final: { key: string; rec: OfflineRecognizer } | null = null;
let denoiser: { key: string; rec: OnlineSpeechDenoiser } | null = null;

interface Session {
  stream: SttStream;
  rec: OnlineRecognizer;
  ts: number;
  denoiser: OnlineSpeechDenoiser | null;
  audio: Float32Array[];
  n: number;
}

const sessions = new Map<string, Session>();

function offlineRecognizer(files: SpeechModelFiles): OfflineRecognizer {
  const key = `${files.model}\n${files.tokens}`;
  if (offline?.key === key) return offline.rec;
  offline = {
    key,
    rec: sherpa.createOfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        paraformer: { model: files.model },
        tokens: files.tokens,
        numThreads: 2,
        provider: "cpu",
        debug: false,
      },
      decodingMethod: "greedy_search",
    }),
  };
  return offline.rec;
}

function finalRecognizer(files: SpeechModelFiles): OfflineRecognizer {
  const key = `${files.model}\n${files.tokens}`;
  if (final?.key === key) return final.rec;
  final = {
    key,
    rec: sherpa.createOfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        senseVoice: {
          model: files.model,
          language: "",
          useInverseTextNormalization: true,
        },
        tokens: files.tokens,
        numThreads: 2,
        provider: "cpu",
        debug: false,
      },
      decodingMethod: "greedy_search",
    }),
  };
  return final.rec;
}

function onlineRecognizer(files: StreamModelFiles): OnlineRecognizer {
  const key = [files.encoder, files.decoder, files.joiner, files.tokens].join("\n");
  if (online?.key === key) return online.rec;
  online = {
    key,
    rec: sherpa.createOnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: files.encoder,
          decoder: files.decoder,
          joiner: files.joiner,
        },
        tokens: files.tokens,
        numThreads: 2,
        provider: "cpu",
        debug: false,
        // 2025 版流式 zipformer 必须留空；填 "zipformer" 会让 WASM abort。
        modelType: "",
        modelingUnit: "cjkchar",
        bpeVocab: "",
      },
      decodingMethod: "greedy_search",
      maxActivePaths: 4,
      enableEndpoint: 0,
      rule1MinTrailingSilence: 2.4,
      rule2MinTrailingSilence: 1.2,
      rule3MinUtteranceLength: 20,
    }),
  };
  return online.rec;
}

function denoiseRecognizer(path: string): OnlineSpeechDenoiser {
  if (denoiser?.key === path) return denoiser.rec;
  denoiser = {
    key: path,
    rec: sherpa.createOnlineSpeechDenoiser({
      model: {
        dpdfnet: { model: path },
        numThreads: 1,
        provider: "cpu",
        debug: false,
      },
    }),
  };
  return denoiser.rec;
}

function decodeOffline(
  rec: OfflineRecognizer, samples: Float32Array, sampleRate: number,
): string {
  const stream = rec.createStream();
  try {
    stream.acceptWaveform(sampleRate, samples);
    rec.decode(stream);
    return (rec.getResult(stream)?.text ?? "").trim();
  } finally {
    stream.free();
  }
}

/** 线性重采样到 16k（对齐 Python `_append_audio`）。 */
function resample16k(samples: Float32Array, sampleRate: number): Float32Array {
  const sr = Math.trunc(sampleRate || 16000);
  if (sr === 16000) return samples;
  const ratio = sr / 16000;
  const n = Math.max(1, Math.trunc(samples.length / ratio));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const idx = Math.min(samples.length - 1, Math.trunc(i * ratio));
    out[i] = samples[idx] ?? 0;
  }
  return out;
}

function appendAudio(item: Session, samples: Float32Array, sampleRate: number): void {
  if (!samples.length) return;
  const arr = resample16k(samples, sampleRate);
  if (item.n + arr.length > MAX_FINAL_SAMPLES) return;
  item.audio.push(arr);
  item.n += arr.length;
}

function sweep(): void {
  const now = Date.now() / 1000;
  for (const [sid, item] of sessions) {
    if (now - item.ts > STREAM_TTL) {
      try {
        item.stream.free();
      } catch {
        /* ignore */
      }
      sessions.delete(sid);
    }
  }
}

type Request =
  | { id: number; op: "offline"; pcm: Float32Array; sampleRate: number; files: SpeechModelFiles }
  | { id: number; op: "start"; files: StreamModelFiles; denoise: boolean; denoiseModel: string | null }
  | { id: number; op: "feed"; sid: string; pcm: Float32Array; sampleRate: number }
  | { id: number; op: "finish"; sid: string; twoPass: boolean; finalFiles: SpeechModelFiles | null };

function handle(req: Request): unknown {
  switch (req.op) {
    case "offline": {
      return decodeOffline(offlineRecognizer(req.files), req.pcm, req.sampleRate);
    }
    case "start": {
      sweep();
      const rec = onlineRecognizer(req.files);
      const dn = req.denoise ? denoiseRecognizer(req.denoiseModel ?? "") : null;
      const sid = randomBytes(6).toString("hex");
      sessions.set(sid, {
        stream: rec.createStream(),
        rec,
        ts: Date.now() / 1000,
        denoiser: dn,
        audio: [],
        n: 0,
      });
      return sid;
    }
    case "feed": {
      const item = sessions.get(req.sid);
      if (!item) return "";
      let samples = req.pcm;
      let sr = req.sampleRate;
      if (samples.length) {
        if (item.denoiser) {
          const out = item.denoiser.run(samples, sr);
          samples = out.samples;
          sr = out.sampleRate;
        }
        if (samples.length) {
          appendAudio(item, samples, sr);
          item.stream.acceptWaveform(sr, samples);
        }
      }
      while (item.rec.isReady(item.stream)) item.rec.decode(item.stream);
      item.ts = Date.now() / 1000;
      return (item.rec.getResult(item.stream)?.text ?? "").trim();
    }
    case "finish": {
      const item = sessions.get(req.sid);
      if (!item) return "";
      sessions.delete(req.sid);
      try {
        if (item.denoiser) {
          try {
            const tail = item.denoiser.flush();
            if (tail.samples.length) {
              appendAudio(item, tail.samples, tail.sampleRate);
              item.stream.acceptWaveform(tail.sampleRate, tail.samples);
            }
          } catch {
            /* 冲尾音失败不影响最终结果 */
          }
        }
        try {
          item.stream.inputFinished();
        } catch {
          /* ignore */
        }
        while (item.rec.isReady(item.stream)) item.rec.decode(item.stream);
        let text = (item.rec.getResult(item.stream)?.text ?? "").trim();
        if (req.twoPass && req.finalFiles && item.audio.length) {
          try {
            const audio = item.audio.length === 1
              ? (item.audio[0] as Float32Array)
              : concatAudio(item.audio);
            const better = decodeOffline(finalRecognizer(req.finalFiles), audio, 16000);
            if (better) text = better;
          } catch (err) {
            console.log(`[语音] 精修失败，沿用流式结果：${(err as Error).message}`);
          }
        }
        return text;
      } finally {
        try {
          item.stream.free();
        } catch {
          /* ignore */
        }
      }
    }
  }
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

const port = parentPort;
if (port) {
  port.on("message", (req: Request) => {
    try {
      const result = handle(req);
      port.postMessage({ id: req.id, ok: true, result });
    } catch (err) {
      port.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
