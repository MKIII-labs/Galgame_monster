/**
 * 附件回看行：对齐 app/attachments.py 的 from_message / ref_line（只取 ref_line
 * 需要的字段）与 app/uploads.py 的 att_id。
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";

const NAME_MAX = 60;
const AUDIO_EXT = [".mp3", ".wav", ".ogg", ".oga", ".flac", ".m4a", ".aac",
  ".wma", ".amr", ".opus", ".aiff", ".aif", ".ape"];

type Dict = Record<string, unknown>;

/** 附件 id：由落盘文件名派生（非 ASCII 名退回 sha1 前 12 位）。 */
export function attId(name: unknown): string {
  const base = basename(String(name ?? ""));
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;   // 对齐 os.path.splitext（前导点不算扩展名）
  const clean = stem.replace(/[^A-Za-z0-9]/g, "");
  if (clean.length >= 6) return "att_" + clean.slice(0, 12);
  return "att_" + createHash("sha1").update(stem, "utf8").digest("hex").slice(0, 12);
}

export function isAudioAtt(name: unknown, mime: unknown = ""): boolean {
  if (String(mime ?? "").toLowerCase().startsWith("audio/")) return true;
  return AUDIO_EXT.some((ext) => String(name ?? "").toLowerCase().endsWith(ext));
}

interface AttItem {
  id: string;
  kind: "image" | "doc";
  name: string;
}

function fromMessage(msg: Dict): AttItem[] {
  if (msg["role"] !== "user") return [];
  const out: AttItem[] = [];
  let imgs = msg["images"];
  if (!Array.isArray(imgs) || !imgs.length) {
    imgs = msg["image"] && typeof msg["image"] === "object" ? [msg["image"]] : [];
  }
  for (const im of imgs as unknown[]) {
    if (!im || typeof im !== "object" || Array.isArray(im)) continue;
    const row = im as Dict;
    const f = row["file"] || row["name"];
    if (!f) continue;
    out.push({ id: attId(f), kind: "image", name: String(row["name"] || f) });
  }
  const docs = msg["docs"];
  if (Array.isArray(docs) && docs.length) {
    for (const doc of docs as unknown[]) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) continue;
      const row = doc as Dict;
      const f = row["file"] || row["name"];
      if (!f) continue;
      out.push({ id: attId(f), kind: "doc", name: String(row["name"] || f) });
    }
  } else {
    const doc = msg["doc"];
    if (doc && typeof doc === "object" && !Array.isArray(doc)) {
      const row = doc as Dict;
      const f = row["file"] || row["name"];
      if (f) out.push({ id: attId(f), kind: "doc", name: String(row["name"] || f) });
    }
  }
  return out;
}

/** 历史消息里的一行紧凑附件引用；没有附件返回空串。 */
export function refLine(msg: unknown): string {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return "";
  const items = fromMessage(msg as Dict);
  if (!items.length) return "";
  const parts = items.map((it) => {
    let name = it.name;
    if (name.length > NAME_MAX) name = name.slice(0, NAME_MAX - 1) + "…";
    return `${it.id}｜${it.kind === "image" ? "图片" : "文档"}｜${name}`;
  });
  return "【可回看附件】" + parts.join("；");
}
