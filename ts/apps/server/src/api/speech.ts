/**
 * 语音识别 API。
 *
 * 实验中的主引擎是 SenseVoice 分段近实时；streaming 作为对照/回退。
 * /api/stt/start|chunk|finish 走流式会话协议；/api/stt 兼容整段上传（手机端），
 * 内部同样用当前引擎解码整段 PCM。状态 / AI 矫正在本进程完成；解码在 Worker 内。
 */
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { findSenseVoiceModelFiles, findStreamModelFiles, speechEngine, speechStatus } from "../domain/speech.ts";
import { correctSpeech, loadGlossary, saveGlossary, type SpeechPolishRequest } from "../domain/speechPolish.ts";
import {
  confirmLearnCandidate, dismissLearnCandidate, listLearnCandidates, recordSpeechFeedback,
} from "../domain/speechPolishLearn.ts";
import { loadConfig } from "../domain/config.ts";
import {
  sttStreamFeed, sttStreamFinish, sttStreamStart, type SenseVoiceModelFiles, type SttStartOptions, type StreamModelFiles,
} from "../domain/stt.ts";
route("/api/stt/status", ["GET"])(async (h) => {
  return jsonResponse({ ok: true, speech: speechStatus() }, 200, h.req);
});
route("/api/stt/polish")(async (h) => {
  const body = await h.body();
  const result = await correctSpeech(body as SpeechPolishRequest);
  return jsonResponse(result, 200, h.req);
});
route("/api/stt/glossary", ["GET", "PUT"])(async (h) => {
  if (h.req.method === "GET") {
    const loaded = loadGlossary();
    return jsonResponse({ ok: true, entries: loaded.entries, warnings: loaded.warnings }, 200, h.req);
  }
  const body = await h.body();
  const raw = "entries" in body ? body["entries"] : undefined;
  if (!Array.isArray(raw)) {
    return jsonResponse({ ok: false, error: "entries 必须是数组" }, 400, h.req);
  }
  const saved = await saveGlossary({ entries: raw });
  if (!saved.ok) {
    return jsonResponse({ ok: false, error: saved.error || "写入词典失败" }, 500, h.req);
  }
  return jsonResponse({ ok: true, entries: saved.entries || [] }, 200, h.req);
});
route("/api/stt/feedback", ["POST"])(async (h) => {
  const cfg = loadConfig();
  if (cfg["speech_polish_auto_learn"] === false) {
    return jsonResponse({ ok: true, recorded: false, candidates: listLearnCandidates() }, 200, h.req);
  }
  const body = await h.body();
  const result = await recordSpeechFeedback(body);
  if (!result.ok) {
    return jsonResponse({ ok: false, error: result.error || "记录失败", candidates: result.candidates }, 400, h.req);
  }
  return jsonResponse({ ok: true, recorded: result.recorded, candidates: result.candidates }, 200, h.req);
});
route("/api/stt/learn", ["GET", "POST"])(async (h) => {
  if (h.req.method === "GET") {
    return jsonResponse({ ok: true, candidates: listLearnCandidates() }, 200, h.req);
  }
  const body = await h.body();
  const id = typeof body["id"] === "string" ? body["id"] : "";
  const action = String(body["action"] ?? "");
  if (!id || (action !== "accept" && action !== "dismiss")) {
    return jsonResponse({ ok: false, error: "需要 id 与 action（accept / dismiss）" }, 400, h.req);
  }
  if (action === "accept") {
    const saved = await confirmLearnCandidate(id);
    if (!saved.ok) return jsonResponse({ ok: false, error: saved.error || "加入词典失败" }, 400, h.req);
    return jsonResponse({ ok: true, entries: saved.entries || [], candidates: saved.candidates || [] }, 200, h.req);
  }
  const dismissed = await dismissLearnCandidate(id);
  if (!dismissed.ok) return jsonResponse({ ok: false, error: dismissed.error || "忽略失败" }, 400, h.req);
  return jsonResponse({ ok: true, candidates: dismissed.candidates || [] }, 200, h.req);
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
function streamPair(files: Record<string, unknown>): StreamModelFiles {
  return {
    encoder: String(files["encoder"]), decoder: String(files["decoder"]), joiner: String(files["joiner"]),
    tokens: String(files["tokens"]),
  };
}
function sensePair(files: Record<string, unknown>): SenseVoiceModelFiles {
  return { model: String(files["model"]), tokens: String(files["tokens"]) };
}
function startOptions(): { opts?: SttStartOptions; error?: string } {
  const engine = speechEngine();
  const streamFiles = findStreamModelFiles();
  const senseFiles = findSenseVoiceModelFiles();
  if (engine === "sensevoice" && !senseFiles) {
    return { error: "语音模型未就绪，请运行 scripts/fetch_speech_model.py sensevoice" };
  }
  if (engine === "streaming" && !streamFiles) {
    return { error: "流式语音模型未就绪，请运行 scripts/fetch_speech_model.py streaming" };
  }
  const logFile = join(DATA_DIR, "stt-experiment.log");
  return {
    opts: {
      engine,
      streamFiles: streamFiles ? streamPair(streamFiles) : null,
      senseFiles: senseFiles ? sensePair(senseFiles) : null,
      logFile,
    },
  };
}
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
route("/api/stt")(async (h) => {
  const prepared = startOptions();
  if (!prepared.opts) {
    return jsonResponse({
      ok: false, error: prepared.error || "语音模型未就绪", speech: speechStatus(),
    }, 400, h.req);
  }
  const raw = trimOdd(await h.bodyBytes());
  if (raw.length < 2) {
    return jsonResponse({ ok: false, error: "没有收到音频数据" }, 400, h.req);
  }
  const sampleRate = parseSampleRate(h.header("X-Sample-Rate"));
  try {
    const sid = await sttStreamStart(prepared.opts);
    try {
      await sttStreamFeed(sid, pcmToFloat32(raw), sampleRate);
      const text = await sttStreamFinish(sid);
      return jsonResponse({ ok: true, text }, 200, h.req);
    } catch (err) {
      try { await sttStreamFinish(sid); } catch { /* 清理会话 */ }
      throw err;
    }
  } catch (err) {
    return jsonResponse({ ok: false, error: `识别失败：${errorText(err)}` }, 500, h.req);
  }
});
route("/api/stt/start")(async (h) => {
  await h.body();
  const prepared = startOptions();
  if (!prepared.opts) {
    return jsonResponse({
      ok: false, error: prepared.error || "语音模型未就绪", speech: speechStatus(),
    }, 400, h.req);
  }
  try {
    const sid = await sttStreamStart(prepared.opts);
    return jsonResponse({ ok: true, sid, engine: prepared.opts.engine }, 200, h.req);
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
  try {
    const text = await sttStreamFinish(sid);
    return jsonResponse({ ok: true, text }, 200, h.req);
  } catch (err) {
    return jsonResponse({ ok: false, error: `识别失败：${errorText(err)}` }, 500, h.req);
  }
});
