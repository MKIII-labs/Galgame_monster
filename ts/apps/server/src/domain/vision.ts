/**
 * 图像识别（对齐 app/imaging.py 的 _recognize_with 单图路径）：
 * 聊天模型走 OpenAI 兼容多模态，视觉 API 按配置协议走 openai / native。
 */
import {
  effectiveThinkMode, getApiConf, getApiProtocol, loadConfig, normalizeContent,
  thinkingPayload, useChatForVision,
} from "./config.ts";
import { recordLlmUsage } from "./usage.ts";
import type { Dict } from "./mobile/types.ts";

const DEFAULT_PROMPT = "请分析这些图片，完成以下任务：\n"
  + "1. 如果图片中包含数学公式，请用 LaTeX 格式输出所有公式\n"
  + "2. 如果图片是物体/场景照片，请识别并描述其中的主要内容\n"
  + "3. 如果图片包含手写文字，请尽可能识别并输出\n"
  + "请用中文回答，公式部分用 $$...$$ 包裹。";

export interface VisionImage {
  mime: string;
  b64: string;
}

/**
 * OpenAI 兼容的多模态 content：一张或多张图片 + 文字。
 * 对齐 app/imaging.py 的 build_vision_content()。
 */
export function buildVisionContent(text: unknown, images: VisionImage[]): Dict[] {
  const parts: Dict[] = [];
  for (const it of images) {
    if (!it?.b64) continue;
    parts.push({
      type: "image_url",
      image_url: { url: `data:${it.mime || "image/png"};base64,${it.b64}` },
    });
  }
  const t = String(text ?? "").trim();
  if (t) parts.push({ type: "text", text: t });
  return parts;
}

export interface RecognizeResult {
  ok: boolean;
  text: string;
  /** 失败原因（含 ⚠️/❌ 前缀，便于直接展示） */
  reason: string;
}

/** 识别失败判定：只认稳定的前缀，不依赖调用方自己 startsWith。 */
export function isRecognizeFailure(text: unknown): boolean {
  return /^[⚠❌]/u.test(String(text ?? "").trim());
}

function recognizeOutcome(content: unknown): RecognizeResult {
  const t = String(content ?? "").trim();
  if (!t) return { ok: false, text: "", reason: "⚠️ 识别结果为空，请重试或更换图片" };
  if (isRecognizeFailure(t)) return { ok: false, text: "", reason: t };
  return { ok: true, text: t, reason: "" };
}

/**
 * 按指定通道（chat | vision）识别一张图，返回结构化结果。
 * 与 Python 一致：失败说明仍以 ⚠️/❌ 开头，便于展示；调用方用 ok 判定。
 */
export async function recognizeResult(
  provider: "chat" | "vision", mime: string, b64: string,
  question = "", maxTokens?: number,
): Promise<RecognizeResult> {
  const useChat = provider === "chat";
  const [apiKey, apiUrl, apiModel] = getApiConf(provider);
  if (!apiKey) {
    const who = useChat ? "聊天" : "图像";
    return {
      ok: false, text: "",
      reason: `⚠️ 尚未配置${who} API 密钥，请在「设置 → ${who} API」中填写。`,
    };
  }
  // 用聊天模型识图时固定走 OpenAI 兼容的多模态格式
  const protocol = useChat ? "openai" : getApiProtocol("vision");
  const dataUrl = `data:${mime};base64,${b64}`;
  const q = String(question ?? "").trim();
  const prompt = q
    ? `用户对图片的提问：${q}\n\n请结合图片内容回答这个提问。`
      + "若图片含数学公式，请用 LaTeX（$$...$$）输出；若含手写或印刷文字，请一并识别。请用中文回答。"
    : DEFAULT_PROMPT;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  let payload: Dict;
  if (protocol === "openai") {
    payload = {
      model: apiModel,
      messages: [{
        role: "user",
        content: [
          { type: "image_url", image_url: { url: dataUrl } },
          { type: "text", text: prompt },
        ],
      }],
    };
    if (maxTokens) payload["max_tokens"] = Math.trunc(maxTokens);
    if (useChat) {
      // 识图只要观察结果：关掉思考，避免 content 为空、只剩 reasoning_content
      const cfg = loadConfig();
      Object.assign(payload, thinkingPayload(
        effectiveThinkMode(apiUrl, cfg), false, cfg["chat_think_level"] || "high",
      ));
    }
  } else {
    payload = {
      model: apiModel,
      input: {
        messages: [{
          role: "user",
          content: [{ image: dataUrl }, { text: prompt }],
        }],
      },
    };
    if (maxTokens) payload["max_tokens"] = Math.trunc(maxTokens);
  }
  try {
    const resp = await fetch(apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
    if (!resp.ok) {
      const body = await resp.text();
      return {
        ok: false, text: "",
        reason: `❌ 识别出错：HTTP ${resp.status}\n响应内容：${body}`,
      };
    }
    const result = await resp.json() as Dict;
    recordLlmUsage(result["usage"] ?? {}, apiModel, "vision", provider, apiUrl);
    let content = "";
    if (protocol === "openai") {
      const choices = Array.isArray(result["choices"]) ? result["choices"] as Dict[] : [];
      const msg = choices[0]?.["message"];
      content = normalizeContent(msg && typeof msg === "object" ? (msg as Dict)["content"] : "");
    } else {
      const output = result["output"] && typeof result["output"] === "object"
        ? result["output"] as Dict : {};
      const choices = Array.isArray(output["choices"]) ? output["choices"] as Dict[] : [];
      const msg = choices[0]?.["message"];
      content = normalizeContent(msg && typeof msg === "object" ? (msg as Dict)["content"] : "");
    }
    return recognizeOutcome(content);
  } catch (e) {
    return { ok: false, text: "", reason: `❌ 识别出错：${(e as Error).message}` };
  }
}

/** 兼容旧调用：成功返回正文，失败返回 ⚠️/❌ 说明文本。 */
export async function recognizeWith(
  provider: "chat" | "vision", mime: string, b64: string,
  question = "", maxTokens?: number,
): Promise<string> {
  const r = await recognizeResult(provider, mime, b64, question, maxTokens);
  return r.ok ? r.text : r.reason;
}

const SHOT_QUESTION = "这是一个网页 / 小游戏的渲染截图。只描述你**看到**的，不要猜功能："
  + "① 画面是否正常显示，有没有黑屏、空白、只显示部分区域；"
  + "② 主要区块的位置关系，有没有重叠或错位；"
  + "③ 文字是否清晰可读，配色是否过淡；④ 明显视觉缺陷。200 字以内。";

const DESC_MAX = 1200; // 视觉描述回灌上限（对齐 Python DESC_MAX）

/**
 * 截图交给视觉模型描述：按 use_chat_for_vision 选首选通道，
 * 首选**实际失败**时自动换另一条（纯文本聊天模型收到 image_url 会直接报错）。
 * 对齐 app/webprobe.py 的 _describe_shot + app/imaging.py 的 recognize_image_fallback。
 */
export async function describeShot(b64: string, maxChars = DESC_MAX): Promise<string> {
  const first = useChatForVision() ? "chat" : "vision";
  const second = first === "chat" ? "vision" : "chat";
  let text = "";
  let reason = "";
  for (const provider of [first, second] as const) {
    const r = await recognizeResult(provider, "image/png", b64, SHOT_QUESTION);
    if (r.ok) {
      text = r.text;
      break;
    }
    reason = r.reason;
  }
  const out = String(text ?? "").trim();
  if (!out) return reason || "⚠️ 视觉模型没有返回描述";
  return out.slice(0, Math.max(1, maxChars));
}
