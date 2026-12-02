/**
 * 附件解析 / 图片识别 API（对齐 app/api/sessions.py 的 attach 与 recognize）。
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { useChatForVision } from "../domain/config.ts";
import { currentContext } from "../domain/context.ts";
import { extract as extractDoc } from "../domain/docparse.ts";
import { ocrPdf } from "../domain/docRead.ts";
import {
  findSession, loadSessions, saveSessions, slimSessions,
} from "../domain/sessions.ts";
import { uploadPath } from "../domain/uploads.ts";
import { recognizeWith } from "../domain/vision.ts";

type Dict = Record<string, unknown>;

const DOC_TEXT_COMPAT_MAX = 200_000;
const MAX_INLINE_DOC_CHARS = 2_000_000;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function errOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function intOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}

/** 取出某条消息里的第 doc_index 份附件元信息（兼容旧的单 doc 结构）。 */
function attachMeta(msgs: Dict[], index: number, docIndex: number): Dict | null {
  if (!(index >= 0 && index < msgs.length)) return null;
  const m = msgs[index];
  if (!isDict(m) || m["role"] !== "user") return null;
  const docs = Array.isArray(m["docs"]) ? m["docs"] as unknown[] : null;
  if (docs) {
    if (!(docIndex >= 0 && docIndex < docs.length)) return null;
    return isDict(docs[docIndex]) ? docs[docIndex] as Dict : null;
  }
  return isDict(m["doc"]) ? m["doc"] as Dict : null;
}

route("/api/attach/reparse")(async (h) => {
  const body = await h.body();
  const sid = body["session_id"];
  const index = intOf(body["index"]);
  const docIndex = intOf(body["doc_index"] ?? 0);
  if (index === null || docIndex === null) {
    return jsonResponse({ ok: false, error: "bad index" }, 400, h.req);
  }
  const data = loadSessions();
  const s = findSession(data, sid);
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  const msgs = Array.isArray(s.messages) ? s.messages as Dict[] : [];
  const meta = attachMeta(msgs, index, docIndex);
  if (!meta) return jsonResponse({ ok: false, error: "找不到附件" }, 404, h.req);

  const file = uploadPath(sid, meta["file"] ?? meta["name"]);
  let text: string | null = null;
  let warn = "";
  if (!file) {
    warn = "附件文件已不存在";
  } else {
    let raw: Buffer | null = null;
    try {
      raw = readFileSync(file);
    } catch {
      warn = "附件读取失败";
    }
    if (raw && !raw.length) {
      warn = "附件是空文件";
    } else if (raw) {
      try {
        const got = await extractDoc(
          String(meta["name"] ?? basename(file)), new Uint8Array(raw), ocrPdf,
        );
        text = got.text;
        warn = got.warn;
      } catch (e) {
        text = null;
        warn = `解析失败：${errOf(e)}`;
      }
    }
  }

  if (text && text.length > MAX_INLINE_DOC_CHARS) {
    text = text.slice(0, MAX_INLINE_DOC_CHARS);
    warn = (warn ? warn + "；" : "") + `正文过长，只保留前 ${MAX_INLINE_DOC_CHARS} 字`;
  }
  if (text) {
    meta["chars"] = text.length;
    meta["text"] = text;
    delete meta["error"];
    if (warn) meta["warn"] = warn;
    // 小文档保留一份 doc_text 兼容旧逻辑；大文档只留 docs[0].text
    if (docIndex === 0 && text.length <= DOC_TEXT_COMPAT_MAX) {
      msgs[index]["doc_text"] = text;
    }
    saveSessions(data);
    return jsonResponse({ ok: true, chars: text.length, warn }, 200, h.req);
  }
  meta["error"] = warn || "未知原因";
  saveSessions(data);
  return jsonResponse({ ok: false, error: warn || "未知原因" }, 200, h.req);
});

route("/api/attach/text")(async (h) => {
  const body = await h.body();
  const p = uploadPath(body["session_id"], body["name"]);
  if (!p) return jsonResponse({ ok: false, error: "not found" }, 404, h.req);
  let raw: Buffer;
  try {
    raw = readFileSync(p);
  } catch {
    return jsonResponse({ ok: false, error: "read failed" }, 500, h.req);
  }
  // 不给 OCR 回调：预览要快，扫描件仍走「下载」看原文件
  const got = await extractDoc(basename(p), new Uint8Array(raw));
  if (got.text === null) {
    return jsonResponse({ ok: false, error: got.warn || "无法提取文本" }, 200, h.req);
  }
  const limit = 300_000;
  return jsonResponse({
    ok: true,
    text: got.text.slice(0, limit),
    warn: got.warn,
    truncated: got.text.length > limit,
  }, 200, h.req);
});

route("/api/recognize")(async (h) => {
  const body = await h.body();
  const b64 = String(body["data"] ?? "");
  const mime = String(body["mime"] || "image/png");
  if (!b64) return jsonResponse({ ok: false, text: "⚠️ 未收到图片数据" }, 200, h.req);
  const provider = useChatForVision() ? "chat" : "vision";
  const text = await recognizeWith(provider, mime, b64);
  const data = loadSessions();
  const s = findSession(data, body["session_id"]);
  if (s && text && !/^(❌|⏰|⚠️)/.test(text)) {
    (s.messages as Dict[]).push({
      role: "assistant",
      content: `用户上传了一张图片，图片内容为：\n${text}`,
    });
    s.updated_at = Date.now() / 1000;
    saveSessions(data);
  }
  return jsonResponse({
    ok: true,
    text,
    sessions: slimSessions(data),
    context: currentContext(data),
  }, 200, h.req);
});
