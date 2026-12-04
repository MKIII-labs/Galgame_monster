/**
 * 文本裁剪 / 代理项清理。
 *
 * JS 的 String.prototype.slice 按 UTF-16 码元切，直接切 emoji 会把代理对
 * （\uD83D\uDCC1 之类）拆成两半，留下一个落单的高位代理项。DeepSeek 等上游
 * 用 serde_json 解析请求体，遇到「高位代理 + 后跟换行转义」会直接报
 * `unexpected end of hex escape` 并 400 拒绝整个请求，所以所有进入提示词的
 * 截断都应走 clipText。
 *
 * 放在服务端本地模块而不是 @gm/shared：providers.ts 会在单测里被直接 import，
 * 走 shared 的 index 会提前固定 DATA_DIR，破坏依赖临时数据目录的用例。
 */

/** 按长度截断，但不把 UTF-16 代理对切开。 */
export function clipText(text: unknown, max: number, suffix = ""): string {
  const s = String(text ?? "");
  const n = Math.max(0, Math.trunc(Number(max) || 0));
  if (s.length <= n) return s;
  let end = n;
  const c = s.charCodeAt(end - 1);
  // 切点落在代理对中间（高代理在 cut-1、低代理在 cut）时往前退一位
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return s.slice(0, end) + suffix;
}

/** 把落单的代理项替换成 U+FFFD；配对的代理项原样保留。 */
export function stripLoneSurrogates(text: unknown): string {
  const s = String(text ?? "");
  let out = "";
  let last = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) {
        i += 1;                       // 合法代理对，整体保留
        continue;
      }
      out += s.slice(last, i) + "\uFFFD";
      last = i + 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += s.slice(last, i) + "\uFFFD";
      last = i + 1;
    }
  }
  return last === 0 ? s : out + s.slice(last);
}
