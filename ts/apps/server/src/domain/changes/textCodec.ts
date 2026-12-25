/**
 * 文本写入编码 / 行尾 / 原子落盘（Phase 3 通用底层）。
 *
 * 所有文本写入共用这套规则：
 * - 编码：已有文件保持 UTF-8 / UTF-8-BOM / GB18030；新文件默认 UTF-8；
 * - 行尾：已有文件保持原行尾（LF / CRLF / CR），混合行尾不强行归一；
 * - 二进制：已有内容含 NUL 或无法解码时拒绝文本写入（delete/move/copy 不受限）；
 * - 落盘：同目录临时文件 + rename，避免半写文件。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import iconv from "iconv-lite";
import { decodeDiffBuffer } from "../diffContent.ts";

export type EolKind = "lf" | "crlf" | "cr" | "mixed";

export function detectEol(text: string): EolKind {
  let crlf = 0;
  let cr = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\r") {
      if (text[i + 1] === "\n") { crlf += 1; i += 1; } else cr += 1;
    } else if (ch === "\n") lf += 1;
  }
  const kinds = [crlf > 0 ? "crlf" : "", cr > 0 ? "cr" : "", lf > 0 ? "lf" : ""].filter(Boolean);
  if (kinds.length > 1) return "mixed";
  return (kinds[0] || "lf") as EolKind;
}

export function eolOf(kind: EolKind): string {
  if (kind === "crlf") return "\r\n";
  if (kind === "cr") return "\r";
  return "\n";
}

/** 把文本行尾统一为目标行尾；mixed 原样保留。 */
export function normalizeEol(text: string, kind: EolKind): string {
  if (kind === "mixed") return text;
  const body = text.replace(/\r\n|\r|\n/g, "\n");
  return kind === "lf" ? body : body.replace(/\n/g, eolOf(kind));
}

export function encodeText(text: string, enc: string): Buffer {
  if (enc === "utf-8-sig") {
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
  }
  const label = enc === "utf-8(replace)" ? "utf-8" : enc;
  if (label === "utf-8" || !label) return Buffer.from(text, "utf8");
  try {
    return iconv.encode(text, label);
  } catch {
    return Buffer.from(text, "utf8");
  }
}

export function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** 原子写：同目录临时文件 + rename；rename 失败时清理临时文件并回退直写。 */
export function atomicWriteBuffer(absPath: string, buf: Buffer): void {
  const parent = dirname(absPath);
  if (parent) mkdirSync(parent, { recursive: true });
  const tmp = `${absPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, buf);
    try {
      renameSync(tmp, absPath);
      return;
    } catch {
      // Windows 某些场景 rename 覆盖失败：先移除旧文件再重试一次（仍尽量保持临时文件不残留）
      try {
        if (existsSync(absPath)) rmSync(absPath, { force: true });
        renameSync(tmp, absPath);
        return;
      } catch {
        /* 回退直写 */
      }
    }
    writeFileSync(absPath, buf);
  } finally {
    try { if (existsSync(tmp)) rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

export interface ExistingTextPolicy {
  exists: boolean;
  isFile: boolean;
  binary: boolean;
  encoding: string;
  eol: EolKind;
  raw: Buffer | null;
}

/** 读取已有文件的编码 / 行尾 / 二进制状态；不存在返回默认值。 */
export function existingTextPolicy(absPath: string): ExistingTextPolicy {
  if (!existsSync(absPath)) {
    return { exists: false, isFile: false, binary: false, encoding: "utf-8", eol: "lf", raw: null };
  }
  let isFile = false;
  try {
    isFile = statSync(absPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    return { exists: true, isFile: false, binary: false, encoding: "utf-8", eol: "lf", raw: null };
  }
  const raw = readFileSync(absPath);
  const dec = decodeDiffBuffer(raw);
  if (!dec.ok) {
    return { exists: true, isFile: true, binary: true, encoding: "", eol: "lf", raw };
  }
  return {
    exists: true, isFile: true, binary: false, encoding: dec.encoding || "utf-8",
    eol: detectEol(dec.text), raw,
  };
}

export interface PrepareTextResult {
  ok: boolean;
  code?: "BINARY";
  error?: string;
  buf?: Buffer;
  encoding?: string;
  eol?: EolKind;
  rawBefore?: Buffer | null;
  existed?: boolean;
}

/** 按已有文件策略准备写入字节（不落盘）：编码保持、行尾保持、二进制拒绝。 */
export function prepareTextWrite(absPath: string, content: string, opts: { encoding?: string; preserveEol?: boolean } = {}):
PrepareTextResult {
  const pol = existingTextPolicy(absPath);
  if (pol.exists && !pol.isFile) return { ok: false, error: "目标是目录，不能写入" };
  if (pol.binary) {
    return { ok: false, code: "BINARY", error: "这是二进制文件，不能用文本方式写入" };
  }
  const enc = opts.encoding && ["utf-8", "utf-8-sig", "gb18030"].includes(opts.encoding)
    ? opts.encoding : pol.encoding;
  const eol = pol.exists && opts.preserveEol !== false && pol.eol !== "mixed" ? pol.eol : detectEol(content);
  const body = pol.exists && opts.preserveEol !== false ? normalizeEol(content, pol.eol) : content;
  return {
    ok: true, buf: encodeText(body, enc), encoding: enc, eol,
    rawBefore: pol.raw, existed: pol.exists,
  };
}
