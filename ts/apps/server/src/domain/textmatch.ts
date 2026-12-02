/**
 * 轻量文本切分：对齐 app/textmatch.py 的 tokens。
 *
 * 英文按词、中文按双字 + 整段（不依赖分词库）；memory 与 knowledge 共用。
 */

const WORD_RE = /[a-z0-9_-]{2,}/g;
const CJK_RE = /[\u4e00-\u9fff]+/g;

/** 只挡掉高频虚词：真正的语义词（如「规则」「偏好」「项目」）必须保留。 */
const STOP = new Set(`
的 了 是 我 你 他 她 它 我们 你们 他们 这 那 这个 那个 这些 那些 在 有 和 与 就 不 也 都 很
吗 呢 吧 啊 一个 什么 怎么 如何 可以 需要 现在 然后 但是 因为 所以 如果 已经 还是 只是 就是
没有 不是 自己 一下 一些 有点 那个 那么 这样 那样
`.split(/\s+/).filter(Boolean));

/** 返回去重后的 token 列表（保持出现顺序，便于调试）。 */
export function tokens(text: unknown, limit = 24): string[] {
  const q = String(text ?? "").toLowerCase().trim();
  if (!q) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (t: string): void => {
    if (t && !STOP.has(t) && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  for (const w of q.match(WORD_RE) ?? []) add(w);
  for (const seg of q.match(CJK_RE) ?? []) {
    if (seg.length === 1) {
      add(seg);
      continue;
    }
    if (seg.length <= 12) add(seg);
    for (let i = 0; i < seg.length - 1; i++) add(seg.slice(i, i + 2));
  }
  return out.slice(0, limit);
}
