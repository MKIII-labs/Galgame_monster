/**
 * 语音识别客户端：把识别请求转给 sttWorker（sherpa-onnx WASM 同步解码）。
 *
 * 主线程只做 PCM 转换与请求编排；识别器与会话全部在 Worker 内，
 * 避免 0.2-0.7s 的 CPU 解码阻塞服务器事件循环。
 */
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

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

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
}

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, Pending>();

function failAll(err: Error): void {
  for (const p of pending.values()) p.reject(err);
  pending.clear();
  worker = null;
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(fileURLToPath(new URL("./sttWorker.ts", import.meta.url)));
  w.on("message", (msg: { id?: number; ok?: boolean; result?: unknown; error?: string }) => {
    if (!msg || typeof msg.id !== "number") return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || "语音识别失败"));
  });
  w.on("error", (err) => failAll(err instanceof Error ? err : new Error(String(err))));
  w.on("exit", (code) => failAll(new Error(`语音识别进程已退出（${code}）`)));
  worker = w;
  return w;
}

function call<T>(payload: Record<string, unknown>, transfer: ArrayBuffer[] = []): Promise<T> {
  const w = ensureWorker();
  const id = ++seq;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    w.postMessage({ id, ...payload }, transfer);
  });
}

function transferOf(pcm: Float32Array): ArrayBuffer[] {
  return [pcm.buffer as ArrayBuffer];
}

/** 离线识别一整段音频（float32，取值 -1..1）。 */
export function sttTranscribe(
  pcm: Float32Array, sampleRate: number, files: SpeechModelFiles,
): Promise<string> {
  return call<string>({ op: "offline", pcm, sampleRate, files }, transferOf(pcm));
}

/** 开一条流式识别会话，返回 sid。 */
export function sttStreamStart(
  files: StreamModelFiles, denoise: boolean, denoiseModel: string | null,
): Promise<string> {
  return call<string>({ op: "start", files, denoise, denoiseModel });
}

/** 喂一段音频，返回当前完整识别文本。 */
export function sttStreamFeed(
  sid: string, pcm: Float32Array, sampleRate: number,
): Promise<string> {
  return call<string>({ op: "feed", sid, pcm, sampleRate }, transferOf(pcm));
}

/** 结束会话并返回最终文本（twoPass 时用离线精修模型重解）。 */
export function sttStreamFinish(
  sid: string, twoPass: boolean, finalFiles: SpeechModelFiles | null,
): Promise<string> {
  return call<string>({ op: "finish", sid, twoPass, finalFiles });
}
