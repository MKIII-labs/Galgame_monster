/**
 * 本地语音识别状态 + 转写文本 AI 矫正。
 *
 * 实验中的主引擎是 SenseVoice 分段近实时（离线模型按停顿/窗口分段解码）；
 * 同时保留 streaming zipformer 作为对照与回退。识别本体在 domain/stt.ts 的 Worker 内执行。
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { getApiConf, loadConfig, normalizeContent } from "./config.ts";
import type { Dict } from "./mobile/types.ts";
const STREAM_MODEL_NAME = "sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30";
const SENSEVOICE_MODEL_NAME = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";
let modelsRoot = join(DATA_DIR, "models");
let forceModelsRoot = false;
/** 仅供测试：把模型根目录指向临时目录（忽略配置里的模型目录覆盖）。 */
export function configureSpeech(root: string): void {
  modelsRoot = root;
  forceModelsRoot = true;
}
function defaultStreamDir(): string {
  return join(modelsRoot, STREAM_MODEL_NAME);
}
function defaultSenseVoiceDir(): string {
  return join(modelsRoot, SENSEVOICE_MODEL_NAME);
}
function cfgStr(key: string): string {
  if (forceModelsRoot) return "";
  return String(loadConfig()[key] ?? "").trim();
}
function streamModelDir(): string {
  return cfgStr("speech_stream_model_dir") || defaultStreamDir();
}
function senseVoiceModelDir(): string {
  return cfgStr("speech_sensevoice_model_dir") || defaultSenseVoiceDir();
}
export type SpeechEngine = "streaming" | "sensevoice";
/** 当前识别引擎：GM_STT_ENGINE 优先，其次 config.speech_engine，默认实验中的 sensevoice。 */
export function speechEngine(): SpeechEngine {
  const env = String(process.env["GM_STT_ENGINE"] ?? "").trim().toLowerCase();
  if (env === "streaming" || env === "sensevoice") return env;
  try {
    const v = String(loadConfig()["speech_engine"] ?? "").trim().toLowerCase();
    return v === "streaming" ? "streaming" : "sensevoice";
  } catch {
    return "sensevoice";
  }
}
/** 通配符匹配（对齐 fnmatch；Windows 上大小写不敏感）。 */
function wildcard(name: string, pattern: string): boolean {
  const flags = process.platform === "win32" ? "i" : "";
  const rx = new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*").replace(/\?/g, ".") + "$", flags);
  return rx.test(name);
}
/** 在目录里按通配符找文件（优先 int8）。 */
function pickFile(dir: string, ...patterns: string[]): string | null {
  let names: string[];
  try {
    if (!statSync(dir).isDirectory()) return null;
    names = readdirSync(dir).sort();
  } catch {
    return null;
  }
  const int8 = names.filter((n) => n.toLowerCase().includes("int8"));
  for (const pool of [int8, names]) {
    for (const pat of patterns) {
      for (const n of pool) {
        if (wildcard(n, pat)) return join(dir, n);
      }
    }
  }
  return null;
}
/** 流式 Zipformer：encoder / decoder / joiner / tokens 缺一返回 null。 */
export function findStreamModelFiles(): Dict | null {
  const d = streamModelDir();
  const files: Dict = {
    encoder: pickFile(d, "*encoder*.onnx"), decoder: pickFile(d, "*decoder*.onnx"), joiner: pickFile(d, "*joiner*.onnx"),
    tokens: pickFile(d, "tokens.txt"),
  };
  return Object.values(files).every(Boolean) ? files : null;
}
/** SenseVoice（实验主引擎）：model.onnx + tokens.txt 缺一返回 null。 */
export function findSenseVoiceModelFiles(): Dict | null {
  const d = senseVoiceModelDir();
  const files: Dict = { model: pickFile(d, "*model*.onnx"), tokens: pickFile(d, "tokens.txt") };
  return Object.values(files).every(Boolean) ? files : null;
}
/** 给前端用的就绪状态。 */
export function speechStatus(): Dict {
  const engine = speechEngine();
  const streamReady = findStreamModelFiles() !== null;
  const senseVoiceReady = findSenseVoiceModelFiles() !== null;
  return {
    ready: engine === "sensevoice" ? senseVoiceReady : streamReady,
    engine, stream: streamReady, sensevoice: senseVoiceReady,
    stream_dir: streamModelDir(), sensevoice_dir: senseVoiceModelDir(),
  };
}
const POLISH_PROMPT = "你是语音转写的后处理器。请对用户给出的转写文本做**最小必要**的修正："
  + "补全标点、修正明显的错别字与同音字、去掉重复口癖（如「嗯」「那个」）。"
  + "**必须保持原意与原措辞**，不要改写、扩写、润色、翻译或解释；无法确定的地方保持原样。"
  + "只输出修正后的文本本身，不要任何说明、前后缀或引号。";
/** 把语音转写文本交给聊天模型校正；失败或未配置密钥时原样返回。 */
export async function polishSpeech(textInput: unknown): Promise<string> {
  const text = String(textInput ?? "").trim();
  if (!text) return "";
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey) return text;
  const payload: Dict = {
    model: apiModel, stream: false, messages: [{ role: "system", content: POLISH_PROMPT }, { role: "user", content: text },
    ],
  };
  try {
    const resp = await fetch(apiUrl, {
      method: "POST", headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json; charset=utf-8",
      }, body: JSON.stringify(payload), signal: AbortSignal.timeout(60_000),
    });
    if (!resp.ok) return text;
    const data = await resp.json() as Dict;
    const choices = Array.isArray(data["choices"]) ? data["choices"] as Dict[] : [];
    const msg = choices[0]?.["message"];
    const content = normalizeContent(msg && typeof msg === "object"
      ? (msg as Dict)["content"] : "");
    return content.trim() || text;
  } catch {
    return text;
  }
}
