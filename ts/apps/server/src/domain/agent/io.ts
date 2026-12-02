/**
 * 读文件的 IO 小工具：对齐 app/agent/io_utils.py 的 _read_text_file / _fmt_size /
 * _looks_binary，以及 Python str.splitlines 的分行语义。
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { pyRoundTo } from "../tokens.ts";

export const MAX_READ_BYTES = 256 * 1024;

export interface TextFile {
  text: string;
  enc: string;
  size: number;
  truncated: boolean;
}

function tryDecode(bytes: Uint8Array, enc: string, fatal: boolean): string | null {
  try {
    const label = enc as unknown as ConstructorParameters<typeof TextDecoder>[0];
    return new TextDecoder(label, { fatal }).decode(bytes);
  } catch {
    return null;
  }
}

/** 读取文本文件，容忍 UTF-8 / GB18030；截断可能切在多字节字符中间。 */
export function readTextFile(path: string, limit = MAX_READ_BYTES): TextFile {
  const size = statSync(path).size;
  const cap = limit > 0 ? limit : size;
  const buf = Buffer.alloc(Math.min(cap, size));
  let raw: Buffer;
  const fd = openSync(path, "r");
  try {
    const n = readSync(fd, buf, 0, buf.length, 0);
    raw = buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
  const truncated = limit > 0 && size > raw.length;
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  // Python 有 BOM 时首选用 utf-8-sig（解出来不带 BOM），上报的编码名也是它。
  const first: Array<[string, string]> = hasBom
    ? [["utf-8", "utf-8-sig"]]
    : [["utf-8", "utf-8"]];
  const backMax = truncated ? 3 : 0;
  for (let back = 0; back <= backMax; back++) {
    const data = back ? raw.subarray(0, raw.length - back) : raw;
    for (const [label, enc] of [...first, ["gb18030", "gb18030"] as [string, string]]) {
      const text = tryDecode(data, label, true);
      if (text !== null) return { text, enc, size, truncated };
    }
  }
  return {
    text: tryDecode(raw, "utf-8", false) ?? raw.toString("utf8"),
    enc: "utf-8(replace)",
    size,
    truncated,
  };
}

/** 对齐 "%.0fB" / "%.1fKB" / "%.1fMB"（Python 的银行家舍入）。 */
export function fmtSize(n: number): string {
  let v = n;
  for (const unit of ["B", "KB", "MB"]) {
    if (v < 1024 || unit === "MB") {
      return unit === "B"
        ? `${pyRoundTo(v, 0).toFixed(0)}B`
        : `${pyRoundTo(v, 1).toFixed(1)}${unit}`;
    }
    v /= 1024;
  }
  return `${v.toFixed(1)}MB`;
}

export function looksBinary(path: string, probe = 4096): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return true;
  }
  try {
    const buf = Buffer.alloc(probe);
    const n = readSync(fd, buf, 0, probe, 0);
    for (let i = 0; i < n; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    closeSync(fd);
  }
}

/** Python str.splitlines：不产生结尾空行，按 \n / \r\n / \r / \v / \f / \x1c-\x1e / \x85 / \u2028 / \u2029 切分。 */
export function pySplitLines(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\r") {
      out.push(text.slice(start, i));
      if (text[i + 1] === "\n") i++;
      start = i + 1;
    } else if (ch === "\n" || ch === "\v" || ch === "\f" || ch === "\x1c"
      || ch === "\x1d" || ch === "\x1e" || ch === "\x85" || ch === "\u2028"
      || ch === "\u2029") {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}
