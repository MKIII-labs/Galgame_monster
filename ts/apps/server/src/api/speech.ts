/**
 * 语音识别 API（对齐 app/api/media_in.py 与 app/speech.py）。
 *
 * 状态 / 文本矫正在本进程完成；离线识别、流式识别与两遍精修交给
 * domain/stt.ts 的 Worker（sherpa-onnx WASM，同步解码不阻塞事件循环）。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  findDenoiseModel,
  findFinalModelFiles,
  findModelFiles,
  findStreamModelFiles,
  polishSpeech,
  speechStatus,
} from "../domain/speech.ts";
import {
  sttStreamFeed,
  sttStreamFinish,
  sttStreamStart,
  sttTranscribe,
  type SpeechModelFiles,
  type StreamModelFiles,
} from "../domain/stt.ts";

route("/api/stt/status", ["GET"])(async (h) => {
  return jsonResponse({ ok: true, speech: speechStatus() }, 200, h.req);
});

route("/api/stt/polish")(async (h) => {
  const body = await h.body();
  const text = String(body["text"] ?? "");
  if (!text.trim()) return jsonResponse({ ok: true, text: "" }, 200, h.req);
  return jsonResponse({ ok: true, text: await polishSpeech(text) }, 200, h.req);
});

function parseSampleRate(value: string): number {
  const sr = Number.parseInt(value || "16000", 10);
  return Number.isFinite(sr) ? sr : 16000;
}

/** 16-bit 小端单声道 PCM → float32（-1..1）。 */
function pcmToFloat32(raw: Uint8Array): Float32Array {
  const n = raw.length >> 1;
  const out = new Float32Array(n);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

function trimOdd(raw: Uint8Array): Uint8Array {
  return raw.length % 2 ? raw.subarray(0, raw.length - 1) : raw;
}

function pair(files: unknown[]): SpeechModelFiles {
  return { model: String(files[0]), tokens: String(files[1]) };
}

function streamPair(files: Record<string, unknown>): StreamModelFiles {
  return {
    encoder: String(files["encoder"]),
    decoder: String(files["decoder"]),
    joiner: String(files["joiner"]),
    tokens: String(files["tokens"]),
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

route("/api/stt")(async (h) => {
  const status = speechStatus();
  if (!status["ready"]) {
    return jsonResponse({
      ok: false,
      error: "语音模型未就绪，请先运行 scripts/fetch_speech_model.py 下载",
      speech: status,
    }, 400, h.req);
  }
  const raw = trimOdd(await h.bodyBytes());
  if (raw.length < 2) {
    return jsonResponse({ ok: false, error: "没有收到音频数据" }, 400, h.req);
  }
  const sampleRate = parseSampleRate(h.header("X-Sample-Rate"));
  const files = findModelFiles();
  try {
    if (!files) {
      throw new Error("未找到语音模型，请先运行 scripts/fetch_speech_model.py 下载");
    }
    const text = await sttTranscribe(pcmToFloat32(raw), sampleRate, pair(files));
    return jsonResponse({ ok: true, text }, 200, h.req);
  } catch (err) {
    return jsonResponse({ ok: false, error: `识别失败：${errorText(err)}` }, 500, h.req);
  }
});

route("/api/stt/start")(async (h) => {
  const files = findStreamModelFiles();
  if (!files) {
    return jsonResponse({
      ok: false,
      error: "流式语音模型未就绪，请运行 scripts/fetch_speech_model.py streaming",
    }, 400, h.req);
  }
  const denoise = Boolean((await h.body())["denoise"]);
  let denoiseModel: string | null = null;
  if (denoise) {
    denoiseModel = findDenoiseModel();
    if (!denoiseModel) {
      return jsonResponse({
        ok: false,
        error: "降噪模型未就绪，请运行 scripts/fetch_speech_model.py denoise",
      }, 400, h.req);
    }
  }
  try {
    const sid = await sttStreamStart(streamPair(files), denoise, denoiseModel);
    return jsonResponse({ ok: true, sid, denoise }, 200, h.req);
  } catch (err) {
    return jsonResponse({ ok: false, error: `加载模型失败：${errorText(err)}` }, 500, h.req);
  }
});

route("/api/stt/chunk")(async (h) => {
  const sid = h.header("X-Stt-Sid");
  if (!sid) return jsonResponse({ ok: false, error: "缺少 sid" }, 400, h.req);
  const raw = trimOdd(await h.bodyBytes());
  try {
    const text = await sttStreamFeed(sid, pcmToFloat32(raw), 16000);
    return jsonResponse({ ok: true, text }, 200, h.req);
  } catch (err) {
    return jsonResponse({ ok: false, error: `识别失败：${errorText(err)}` }, 500, h.req);
  }
});

route("/api/stt/finish")(async (h) => {
  const rawSid = (await h.body())["sid"];
  if (!rawSid) return jsonResponse({ ok: false, error: "缺少 sid" }, 400, h.req);
  const sid = String(rawSid);
  const finalFiles = findFinalModelFiles();
  try {
    const text = await sttStreamFinish(sid, true, finalFiles
      ? { model: String(finalFiles["model"]), tokens: String(finalFiles["tokens"]) }
      : null);
    return jsonResponse({ ok: true, text }, 200, h.req);
  } catch (err) {
    return jsonResponse({ ok: false, error: `识别失败：${errorText(err)}` }, 500, h.req);
  }
});
