/**
 * diff / 审阅链路的文本读取与二进制检测（Phase 0 安全收口）。
 *
 * 规则：
 * - 先按大小拦截，再读内容；避免大文件整份读进内存；
 * - 含 NUL / 不可按 UTF-8 或 GB18030 解码的内容视为二进制，不做文本 diff；
 * - 固定 UTF-8 直接解码的旧实现统一替换为这里，保证旧快照与当前文件口径一致。
 */
import { readFileSync, statSync } from "node:fs";
export const MAX_DIFF_BYTES = 8 * 1024 * 1024;
export interface DiffTextResult {
  ok: boolean;
  text: string;
  encoding: string;
  binary: boolean;
  tooLarge: boolean;
  missing: boolean;
  error: string;
}
function baseResult(): DiffTextResult {
  return {
    ok: false, text: "", encoding: "", binary: false, tooLarge: false, missing: false, error: "",
  };
}
function decodeFatal(data: Buffer, label: string): string | null {
  try {
    const enc = label as unknown as ConstructorParameters<typeof TextDecoder>[0];
    return new TextDecoder(enc, { fatal: true }).decode(data);
  } catch {
    return null;
  }
}
/** 字节 → 文本；二进制 / 不可解码返回 binary=true，不静默生成乱码。 */
export function decodeDiffBuffer(data: Buffer): DiffTextResult {
  const out = baseResult();
  const buf = data ?? Buffer.alloc(0);
  if (!buf.length) return { ...out, ok: true, encoding: "utf-8" };
  if (buf.subarray(0, 4096).includes(0)) {
    return { ...out, binary: true, error: "二进制文件不支持文本对比" };
  }
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const utf8 = decodeFatal(buf, "utf-8");
  if (utf8 !== null) {
    return { ...out, ok: true, text: utf8, encoding: hasBom ? "utf-8-sig" : "utf-8" };
  }
  const gbk = decodeFatal(buf, "gb18030");
  if (gbk !== null) return { ...out, ok: true, text: gbk, encoding: "gb18030" };
  return { ...out, binary: true, error: "文本编码无法识别，按二进制处理" };
}
/** 读取当前文件用于 diff；先 stat 拦截超大文件，再读取并检测二进制/编码。 */
export function readDiffFile(path: string, maxBytes = MAX_DIFF_BYTES): DiffTextResult {
  const out = baseResult();
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ...out, missing: true, error: "文件不存在" };
    return { ...out, error: "读取文件信息失败：" + (e as Error).message };
  }
  if (st.isDirectory()) return { ...out, error: "这是目录，不是文件" };
  if (st.size > maxBytes) {
    const mb = (st.size / 1048576).toFixed(1);
    return {
      ...out, tooLarge: true,
      error: `文件过大（${mb} MB，上限 ${(maxBytes / 1048576).toFixed(0)} MB），暂不支持文本对比`,
    };
  }
  try {
    return decodeDiffBuffer(readFileSync(path));
  } catch (e) {
    return { ...out, error: "读取文件失败：" + (e as Error).message };
  }
}
