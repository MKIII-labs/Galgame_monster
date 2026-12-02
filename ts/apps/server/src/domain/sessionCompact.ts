/**
 * 会话存储压缩：对齐 app/session_compact.py。
 *
 * 附件解析会把同一篇正文同时写进 docs[0].text / doc.text / doc_text；这里只做
 * 「去重 + 截断 + 拒绝二进制」，不改消息顺序 / 正文 / 元信息。
 */
type Dict = Record<string, unknown>;

const AUDIO_EXT = new Set([
  ".mp3", ".wav", ".ogg", ".oga", ".flac", ".m4a", ".aac", ".wma",
  ".amr", ".opus", ".aiff", ".aif", ".ape",
]);
const VIDEO_EXT = new Set([
  ".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".flv", ".wmv",
  ".mpeg", ".mpg", ".3gp", ".ogv", ".rmvb", ".rm",
]);
const MEDIA_EXT = new Set([...AUDIO_EXT, ...VIDEO_EXT]);

export const MAX_INLINE = 2_000_000;
const BINARY_HEAD = 16384;

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function binaryish(text: unknown): boolean {
  if (typeof text !== "string" || !text) return false;
  const head = text.slice(0, BINARY_HEAD);
  let bad = 0;
  for (const ch of head) {
    const code = ch.codePointAt(0)!;
    if (code < 9 || (code > 13 && code < 32)) bad += 1;
  }
  return head.includes("\x00") || bad / Math.max(1, head.length) > 0.05;
}

function extOf(raw: unknown): string {
  const p = String(raw ?? "");
  const dot = p.lastIndexOf(".");
  return dot > 0 ? p.slice(dot).toLowerCase() : "";
}

/** 压缩一条消息；返回 [changed, freedChars, notes]。 */
export function compactMessage(msg: unknown): [boolean, number, string[]] {
  if (!isDict(msg)) return [false, 0, []];
  let changed = false;
  let freed = 0;
  const notes: string[] = [];
  const docs = Array.isArray(msg["docs"]) ? (msg["docs"] as unknown[]) : [];
  const doc = isDict(msg["doc"]) ? msg["doc"] : null;
  const docText = msg["doc_text"];

  // 1) docs[] 里的正文：二进制直接去掉，超长截断
  for (const d of docs) {
    if (!isDict(d)) continue;
    const text = d["text"];
    if (typeof text !== "string" || !text) continue;
    const ext = extOf(d["name"] || d["file"]);
    if (MEDIA_EXT.has(ext) || binaryish(text)) {
      freed += text.length;
      delete d["text"];
      d["chars"] = 0;
      d["warn"] = "二进制文件不支持内嵌正文，已保留文件引用";
      changed = true;
      notes.push("移除二进制附件正文");
    } else if (text.length > MAX_INLINE) {
      freed += text.length - MAX_INLINE;
      d["text"] = text.slice(0, MAX_INLINE);
      d["chars"] = MAX_INLINE;
      const warn = String(d["warn"] ?? "");
      d["warn"] = (warn ? warn + "；" : "") + `正文过长，只保留前 ${MAX_INLINE} 字`;
      changed = true;
      notes.push("截断超长附件正文");
    }
  }

  // 2) doc 与 docs[0] 是同一份内容：只留元信息，不再存正文
  if (doc) {
    const t = doc["text"];
    if (typeof t === "string" && t) {
      freed += t.length;
      changed = true;
      notes.push("移除 doc 重复正文");
    }
    delete doc["text"];
  }

  // 3) doc_text：docs[0].text 已存在时纯属重复；旧消息只有 doc_text 时才保留（截断）
  if (typeof docText === "string" && docText) {
    const canonical = docs.length && isDict(docs[0]) ? docs[0]["text"] : null;
    if (typeof canonical === "string" && canonical) {
      freed += docText.length;
      delete msg["doc_text"];
      changed = true;
      notes.push("移除 doc_text 重复正文");
    } else if (binaryish(docText)) {
      freed += docText.length;
      delete msg["doc_text"];
      changed = true;
      notes.push("移除二进制 doc_text");
    } else if (docText.length > MAX_INLINE) {
      freed += docText.length - MAX_INLINE;
      msg["doc_text"] = docText.slice(0, MAX_INLINE);
      changed = true;
      notes.push("截断超长 doc_text");
    }
  }

  return [changed, freed, notes];
}

export interface CompactStats {
  sessions: number;
  messages: number;
  freed_chars: number;
  notes: string[];
}

/** 就地压缩整份 sessions 数据，返回统计。 */
export function compactData(data: unknown): CompactStats {
  const stats: CompactStats = { sessions: 0, messages: 0, freed_chars: 0, notes: [] };
  const rows = isDict(data) && Array.isArray(data["sessions"]) ? (data["sessions"] as unknown[]) : [];
  for (const s of rows) {
    if (!isDict(s)) continue;
    let hit = false;
    const msgs = Array.isArray(s["messages"]) ? (s["messages"] as unknown[]) : [];
    for (const m of msgs) {
      const [changed, freed, notes] = compactMessage(m);
      if (changed) {
        hit = true;
        stats.messages += 1;
        stats.freed_chars += freed;
        stats.notes.push(...notes);
      }
    }
    if (hit) stats.sessions += 1;
  }
  // 只保留去重后的前 20 条提示，避免输出刷屏
  stats.notes = [...new Set(stats.notes)].sort().slice(0, 20);
  return stats;
}
