/**
 * 本地语音识别状态 + 转写文本 AI 矫正（对齐 app/speech.py 的 status / polish）。
 *
 * 识别本体由 domain/stt.ts 的 Worker 执行（sherpa-onnx WASM）；
 * 这里只负责模型文件扫描与用聊天模型做的最小必要校对。
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { getApiConf, loadConfig, normalizeContent } from "./config.ts";
import type { Dict } from "./mobile/types.ts";

const MODEL_NAME = "sherpa-onnx-paraformer-zh-small-2024-03-09";
const STREAM_MODEL_NAME = "sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30";
const DENOISE_MODEL_NAME = "dpdfnet_baseline.onnx";
const FINAL_MODEL_NAME = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";

let modelsRoot = join(DATA_DIR, "models");
let forceModelsRoot = false;

/** 仅供测试：把模型根目录指向临时目录（忽略配置里的 speech_* 覆盖）。 */
export function configureSpeech(root: string): void {
  modelsRoot = root;
  forceModelsRoot = true;
}

function defaultModelDir(): string {
  return join(modelsRoot, MODEL_NAME);
}

function defaultStreamDir(): string {
  return join(modelsRoot, STREAM_MODEL_NAME);
}

function defaultDenoisePath(): string {
  return join(modelsRoot, DENOISE_MODEL_NAME);
}

function defaultFinalDir(): string {
  return join(modelsRoot, FINAL_MODEL_NAME);
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function cfgStr(key: string): string {
  if (forceModelsRoot) return "";
  return String(loadConfig()[key] ?? "").trim();
}

/** 模型目录：优先配置 speech_model_dir。 */
export function modelDir(): string {
  return cfgStr("speech_model_dir") || defaultModelDir();
}

/** 在模型目录里找 [onnx 文件, tokens 文件]；找不到返回 null。 */
export function findModelFiles(): [string, string] | null {
  const d = modelDir();
  const tokens = join(d, "tokens.txt");
  if (!isFile(tokens)) return null;
  for (const name of ["model.int8.onnx", "model.onnx"]) {
    const p = join(d, name);
    if (isFile(p)) return [p, tokens];
  }
  return null;
}

export function streamModelDir(): string {
  return cfgStr("speech_stream_model_dir") || defaultStreamDir();
}

/** 通配符匹配（对齐 fnmatch；Windows 上大小写不敏感）。 */
function wildcard(name: string, pattern: string): boolean {
  const flags = process.platform === "win32" ? "i" : "";
  const rx = new RegExp("^" + pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".") + "$", flags);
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
    encoder: pickFile(d, "*encoder*.onnx"),
    decoder: pickFile(d, "*decoder*.onnx"),
    joiner: pickFile(d, "*joiner*.onnx"),
    tokens: pickFile(d, "tokens.txt"),
  };
  return Object.values(files).every(Boolean) ? files : null;
}

export function denoiseModelPath(): string {
  return cfgStr("speech_denoise_model") || defaultDenoisePath();
}

export function findDenoiseModel(): string | null {
  const p = denoiseModelPath();
  return p && isFile(p) ? p : null;
}

export function finalModelDir(): string {
  return cfgStr("speech_final_model_dir") || defaultFinalDir();
}

/** SenseVoice 精修模型；缺文件返回 null。 */
export function findFinalModelFiles(): Dict | null {
  const d = finalModelDir();
  const model = pickFile(d, "*model*.onnx");
  const tokens = pickFile(d, "tokens.txt");
  return model && tokens ? { model, tokens } : null;
}

/** 给前端用的就绪状态。 */
export function speechStatus(): Dict {
  const offline = findModelFiles();
  const streamReady = findStreamModelFiles() !== null;
  return {
    ready: streamReady,
    offline: Boolean(offline),
    stream: streamReady,
    denoise: findDenoiseModel() !== null,
    final: findFinalModelFiles() !== null,
    model_dir: modelDir(),
    stream_dir: streamModelDir(),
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
    model: apiModel,
    stream: false,
    messages: [
      { role: "system", content: POLISH_PROMPT },
      { role: "user", content: text },
    ],
  };
  try {
    const resp = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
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
