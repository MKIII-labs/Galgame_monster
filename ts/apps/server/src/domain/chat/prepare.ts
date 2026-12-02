/**
 * 聊天请求入口：参数解析 + 会话定位，对齐 app/api/chat_prepare.py。
 *
 * 只负责「这一轮要发什么」的解析与基础校验；任何早退都通过 reject 返回 None。
 */
import type { Session } from "@gm/shared";
import { loadSession } from "../sessions.ts";
import { compressBusy } from "../compress.ts";

type Dict = Record<string, unknown>;

export type Reject = (payload: Dict, code?: number) => void;

export interface ChatRequest {
  content: string;
  questionPolicy: string;
  askTimeout: number;
  resend: Dict | null;
  resumeReq: boolean;
  contReq: boolean;
  imgs: Array<{ mime: string; data: string }>;
  imgB64: string;
  imgMime: string;
  hasImg: boolean;
  docs: Array<{ name: string; mime: string; data: string }>;
  hasDoc: boolean;
  reuseImgs: Set<string> | null;
  reuseDocs: Set<string> | null;
  clientImgs: Array<{ mime: string; data: string }>;
  s: Session;
  loadAt: number;
  parseAt: number;
  sessLoadMs: number;
}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function questionPolicyOf(cfg: Dict): string {
  const raw = str(cfg["autonomy_question_policy"] || "ask").trim().toLowerCase();
  return ["auto", "smart", "ask"].includes(raw) ? raw : "ask";
}

export function parseChatRequest(
  body: Dict,
  sid: string,
  reject: Reject,
  questionPolicy = "ask",
): ChatRequest | null {
  const parseAt = Date.now() / 1000;
  // 压缩期间不接受新请求：压缩用的是开始时的消息快照，期间编辑/追加会让摘要与现状错位。
  if (compressBusy(sid)) {
    reject({
      ok: false, error: "busy", reason: "compressing",
      message: "该会话正在压缩较早的历史，消息会稍后自动发出。",
    }, 409);
    return null;
  }
  const content = str(body["content"]).trim();
  const askTimeout = 0;
  const resend = isDict(body["resend"]) ? (body["resend"] as Dict) : null;
  const resumeReq = Boolean(body["resume"]);
  const contReq = Boolean(body["continue"]) || resumeReq;

  let imgs: Array<{ mime: string; data: string }> = [];
  const rawImgs = body["images"];
  if (Array.isArray(rawImgs)) {
    for (const it of rawImgs.slice(0, 4)) {
      if (isDict(it) && it["data"]) {
        imgs.push({
          mime: str(it["mime"]) || "image/png",
          data: str(it["data"]),
        });
      }
    }
  }
  const img = isDict(body["image"]) ? (body["image"] as Dict) : null;
  if (!imgs.length && img && img["data"]) {
    imgs = [{ mime: str(img["mime"]) || "image/png", data: str(img["data"]) }];
  }
  const imgB64 = imgs.length ? imgs[0].data : "";
  const imgMime = imgs.length ? imgs[0].mime : "image/png";
  const hasImg = imgs.length > 0;

  const docs: Array<{ name: string; mime: string; data: string }> = [];
  const rawDocs = body["docs"];
  if (Array.isArray(rawDocs)) {
    for (const it of rawDocs.slice(0, 10)) {
      if (!isDict(it)) continue;
      const nm = str(it["name"]).trim().slice(0, 200);
      const dt = str(it["data"]);
      if (nm && dt) docs.push({ name: nm, mime: str(it["mime"]), data: dt });
    }
  }
  const doc = isDict(body["doc"]) ? (body["doc"] as Dict) : null;
  if (!docs.length && doc) {
    const nm = str(doc["name"]).trim().slice(0, 200);
    const dt = str(doc["data"]);
    if (nm && dt) docs.push({ name: nm, mime: str(doc["mime"]), data: dt });
  }
  if (resend && resend["mode"] !== "edit") docs.length = 0;
  const hasDoc = docs.length > 0;

  const rawReuseImgs = body["reuse_images"];
  const rawReuseDocs = body["reuse_docs"];
  const reuseImgs = !Array.isArray(rawReuseImgs)
    ? null
    : new Set(
      rawReuseImgs.map((x) => str(x)).filter((x) => x.trim()),
    );
  const reuseDocs = !Array.isArray(rawReuseDocs)
    ? null
    : new Set(
      rawReuseDocs.map((x) => str(x)).filter((x) => x.trim()),
    );
  const clientImgs = [...imgs];

  if (!content && !resend && !hasImg && !hasDoc && !contReq) {
    reject({ ok: false, error: "empty" }, 400);
    return null;
  }

  const loadT0 = Date.now() / 1000;
  const s = loadSession(sid);
  const loadAt = Date.now() / 1000;
  if (!s) {
    reject({ ok: false, error: "no session" }, 404);
    return null;
  }
  return {
    content,
    questionPolicy,
    askTimeout,
    resend,
    resumeReq,
    contReq,
    imgs,
    imgB64,
    imgMime,
    hasImg,
    docs,
    hasDoc,
    reuseImgs,
    reuseDocs,
    clientImgs,
    s,
    loadAt,
    parseAt,
    sessLoadMs: Math.trunc((loadAt - loadT0) * 1000),
  };
}
