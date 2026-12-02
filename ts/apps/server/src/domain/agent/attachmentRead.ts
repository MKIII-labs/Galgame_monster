/**
 * attachment_read：回看本会话里用户发过的图片 / 文档（对齐 app/agent/tools_files.py
 * 的 _t_attachment_read）。
 *
 * 对话附件只按会话里登记的 id / 文件名取，不接受任意路径；图片重新走识图链路，
 * 文档返回发送时抽取的正文，可 offset / limit 分段读。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { attId } from "../attachments.ts";
import { loadSession } from "../sessions.ts";
import { mimeByExt, uploadDir, uploadPath } from "../uploads.ts";
import { recognizeWith } from "../vision.ts";

type Dict = Record<string, unknown>;

interface AttItem {
  id: string;
  kind: "image" | "doc";
  name: string;
  file: string;
  mime: string;
  text: string;
  error: string;
  pages: string[];
}

const IMG_MAX_BYTES = 20 * 1024 * 1024;

function strOf(v: unknown): string {
  return v == null ? "" : String(v);
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function collect(sid: string): AttItem[] {
  const sess = loadSession(sid);
  const msgs = Array.isArray(sess?.messages) ? sess!.messages as Dict[] : [];
  const out: AttItem[] = [];
  const seen = new Set<string>();
  const push = (it: AttItem): void => {
    const key = it.id + "\u0000" + it.name;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(it);
  };
  for (const m of msgs) {
    if (!isDict(m) || strOf(m["role"]) !== "user") continue;
    const imgs = Array.isArray(m["images"]) && m["images"].length
      ? (m["images"] as unknown[])
      : (isDict(m["image"]) ? [m["image"]] : []);
    for (const raw of imgs) {
      if (!isDict(raw)) continue;
      const file = strOf(raw["file"]);
      const name = strOf(raw["name"]) || file;
      if (!file && !name) continue;
      push({
        id: strOf(raw["id"]) || attId(file || name),
        kind: "image", name: name || file, file,
        mime: strOf(raw["mime"]) || "image/png",
        text: "", error: "", pages: [],
      });
    }
    const docs = Array.isArray(m["docs"]) && m["docs"].length
      ? (m["docs"] as unknown[])
      : (isDict(m["doc"]) ? [m["doc"]] : []);
    for (const raw of docs) {
      if (!isDict(raw)) continue;
      const file = strOf(raw["file"]);
      const name = strOf(raw["name"]) || file;
      if (!file && !name) continue;
      const pages = Array.isArray(raw["pages"])
        ? (raw["pages"] as unknown[]).map(strOf) : [];
      push({
        id: strOf(raw["id"]) || attId(file || name),
        kind: "doc", name: name || file, file,
        mime: strOf(raw["mime"]), text: strOf(raw["text"]),
        error: strOf(raw["error"]) || strOf(raw["warn"]), pages,
      });
    }
  }
  return out;
}

/** 图片 meta 只存了用户文件名，磁盘名要用 id 反查（id 由落盘文件名派生）。 */
function diskNameOf(sid: string, item: AttItem): string {
  if (item.file) return item.file;
  try {
    const dir = uploadDir(sid);
    for (const name of readdirSync(dir)) {
      if (attId(name) === item.id) return name;
    }
  } catch {
    /* 目录不存在 / 读不了：下面按用户文件名再试 */
  }
  return item.name;
}

/**
 * 把会话里的一张图片附件读成 base64，供原生视觉直接附图。
 * 不是图片 / 找不到 / 读不了时返回 null。
 */
export function imageAttachment(
  sid: string, key: string,
): { id: string; name: string; mime: string; b64: string } | null {
  if (!sid || !key) return null;
  const low = key.toLowerCase();
  const items = collect(sid);
  const item = items.find((it) => it.id === key)
    ?? items.find((it) => it.name.toLowerCase() === low)
    ?? items.find((it) => basename(it.name).toLowerCase() === low);
  if (!item || item.kind !== "image") return null;
  const file = diskNameOf(sid, item);
  const p = uploadPath(sid, file);
  if (!p) return null;
  let raw: Buffer;
  try {
    raw = readFileSync(p);
  } catch {
    return null;
  }
  if (!raw.length || raw.length > IMG_MAX_BYTES) return null;
  return {
    id: item.id,
    name: item.name,
    mime: item.mime || mimeByExt(extname(file)),
    b64: raw.toString("base64"),
  };
}

function parsePages(spec: string, total: number, maxPages: number): number[] {
  const nums: number[] = [];
  for (const part of spec.split(",")) {
    const seg = part.trim();
    if (!seg) continue;
    const m = /^(\d+)\s*(?:-\s*(\d+))?$/.exec(seg);
    if (!m) continue;
    let a = Number.parseInt(m[1], 10);
    let b = m[2] ? Number.parseInt(m[2], 10) : a;
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (a > b) [a, b] = [b, a];
    for (let n = a; n <= b; n += 1) {
      if (n >= 1 && n <= total && !nums.includes(n)) nums.push(n);
    }
  }
  return nums.slice(0, maxPages).sort((x, y) => x - y);
}

/** 执行 attachment_read；sid 为空时给出明确提示。 */
export async function attachmentRead(sid: string, args: Dict): Promise<string> {
  if (!sid) return "❌ attachment_read 只能用在对话会话里（当前没有会话上下文）。";
  const items = collect(sid);
  const key = strOf(args["id"] || args["name"] || args["ref"]).trim();

  if (!key) {
    if (!items.length) return "本会话还没有可回看的附件（用户还没发过图片或文档）。";
    const lines = ["本会话已留存的附件（回看时把 id 传给我）："];
    for (const it of items.slice(0, 30)) {
      let more = "";
      if (it.kind === "doc") {
        more = it.text ? `，正文 ${it.text.length} 字` : "（无正文）";
      }
      lines.push(`- ${it.id}｜${it.kind === "image" ? "图片" : "文档"}｜${it.name}${more}`);
    }
    if (items.length > 30) {
      lines.push(`…（共 ${items.length} 个，只列前 30 个；可用 name 精确指定）`);
    }
    return lines.join("\n");
  }

  const low = key.toLowerCase();
  const item = items.find((it) => it.id === key)
    ?? items.find((it) => it.name.toLowerCase() === low)
    ?? items.find((it) => basename(it.name).toLowerCase() === low);
  if (!item) {
    return `❌ 本会话里没有这个附件：${key}。不带参数调用 attachment_read 可列出全部。`;
  }

  if (item.kind === "doc") {
    const pagesSpec = strOf(args["pages"]).trim();
    if (pagesSpec) {
      if (!item.pages.length) {
        return "该附件没有页级数据（不是 PDF，或旧会话没存页）。请改用 offset / limit 分段读。";
      }
      const nums = parsePages(pagesSpec, item.pages.length, 20);
      if (!nums.length) {
        return `页码范围无效：本附件共 ${item.pages.length} 页，示例 pages="1-5"（每次最多 20 页）。`;
      }
      const head = `【附件 ${item.id}｜${item.name}｜共 ${item.pages.length} 页】`
        + (nums.length < item.pages.length ? `（本次第 ${nums[0]}–${nums[nums.length - 1]} 页）` : "");
      const parts = nums.map((n) => {
        const t = strOf(item.pages[n - 1]).trim();
        return `【第 ${n} 页】\n${t || "（本页没有可提取的文本）"}`;
      });
      return head + "\n\n" + parts.join("\n\n");
    }
    if (!item.text) {
      return `❌ 附件「${item.name}」没有留存正文（发送时解析失败：`
        + `${item.error || "未知原因"}）。请让用户重新发送这个文件。`;
    }
    const off = Math.max(0, Math.trunc(Number(args["offset"])) || 0);
    let lim = Math.trunc(Number(args["limit"])) || 6000;
    lim = Math.max(500, Math.min(20000, lim));
    const part = item.text.slice(off, off + lim);
    let head = `【附件 ${item.id}｜${item.name}｜全文 ${item.text.length} 字】`;
    if (off || part.length < item.text.length) {
      head += `（本次 ${off + 1}–${off + part.length} 字）`;
    }
    const tail = off + part.length < item.text.length
      ? `\n…（还有 ${item.text.length - off - part.length} 字；用 offset=${off + part.length} 继续读）`
      : "";
    return head + "\n" + part + tail;
  }

  const file = diskNameOf(sid, item);
  const abs = uploadPath(sid, file);
  if (!abs) return `❌ 附件文件已不存在：${item.name}`;
  let size = 0;
  try {
    size = statSync(abs).size;
  } catch {
    return `❌ 附件文件已不存在：${item.name}`;
  }
  if (size > IMG_MAX_BYTES) {
    return `❌ 图片太大（${(size / 1048576).toFixed(1)} MB，单张上限 `
      + `${Math.floor(IMG_MAX_BYTES / 1048576)} MB）。`;
  }
  let b64 = "";
  try {
    b64 = readFileSync(abs).toString("base64");
  } catch {
    return `❌ 附件文件读取失败：${item.name}`;
  }
  const mime = item.mime || mimeByExt(file.slice(file.lastIndexOf(".")));
  const q = strOf(args["question"]).trim();
  let note = await recognizeWith("chat", mime, b64, q);
  if (note.startsWith("⚠️") || note.startsWith("❌")) {
    const alt = await recognizeWith("vision", mime, b64, q);
    if (!alt.startsWith("⚠️") && !alt.startsWith("❌")) note = alt;
  }
  return `【附件 ${item.id}｜${item.name}】\n${note}`;
}
