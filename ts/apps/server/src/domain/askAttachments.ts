/**
 * 提问卡附件：对齐 app/api/sandbox.py 的 _ask_attach_payload / _register_ask_uploads。
 * 只落盘、解析，不改会话；由聊天线程在 waitAnswers 之后挂到用户消息上。
 */
import { extract as docExtract } from "./docparse.ts";
import { ocrPdf } from "./docRead.ts";
import { saveUpload } from "./uploads.ts";

type Dict = Record<string, unknown>;

export const ASK_DOC_MAX_CHARS = 2_000_000;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 提问卡附带的图片 / 文档（base64），只取结构正确的项。 */
export async function buildAskAttachments(
  sid: unknown,
  body: Dict,
): Promise<Dict | null> {
  const rawImgs = Array.isArray(body["images"]) ? (body["images"] as unknown[]) : [];
  const rawDocs = Array.isArray(body["docs"]) ? (body["docs"] as unknown[]) : [];
  const images: Dict[] = [];
  const docs: Dict[] = [];
  for (const it of rawImgs.slice(0, 4)) {
    if (!isDict(it) || !String(it["data"] ?? "").trim()) continue;
    const mime = String(it["mime"] || "image/png");
    const up = saveUpload(sid, mime, it["data"]);
    if (!up) continue;
    images.push({
      id: up.id,
      file: up.name,
      name: String(it["name"] || up.name).slice(0, 200),
      mime,
      size: up.size,
    });
  }
  for (const it of rawDocs.slice(0, 10)) {
    if (!isDict(it)) continue;
    const name = String(it["name"] ?? "").trim().slice(0, 200);
    if (!name || !String(it["data"] ?? "").trim()) continue;
    const mime = String(it["mime"] || "");
    const up = saveUpload(sid, mime, it["data"], name);
    if (!up) continue;
    const meta: Dict = {
      id: up.id, file: up.name, name, mime, size: up.size, chars: 0, text: "",
    };
    try {
      const res = await docExtract(name, Buffer.from(String(it["data"]), "base64"), ocrPdf);
      if (res.text) {
        const text = res.text.slice(0, ASK_DOC_MAX_CHARS);
        meta["text"] = text;
        meta["chars"] = text.length;
        if (res.warn) meta["warn"] = res.warn;
      } else if (res.warn) {
        meta["error"] = res.warn;
      }
    } catch (e) {
      meta["error"] = (e as Error).message || "解析失败";
    }
    docs.push(meta);
  }
  if (!images.length && !docs.length) return null;
  return {
    images,
    docs,
    names: [...images, ...docs].map((x) => String(x["name"] ?? "")),
  };
}
