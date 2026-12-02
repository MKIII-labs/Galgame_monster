/**
 * token 估算：对齐 app/context.py estimate_tokens。
 *
 * 关键点是 Python 的 round() 是「银行家舍入」（.5 取偶），JS Math.round 是 .5 向上；
 * 两边浮点运算完全一致，只有舍入规则不同，所以这里单独实现 pyRound。
 */

/** Python round()：.5 取最近的偶数 */
export function pyRound(x: number): number {
  const t = Math.trunc(x);
  const frac = Math.abs(x - t);
  if (frac === 0.5) {
    return t % 2 === 0 ? t : t + 1;
  }
  return Math.round(x);
}

/** Python round(x, digits)（够用版：先放大再按银行家舍入） */
export function pyRoundTo(x: number, digits: number): number {
  const f = 10 ** digits;
  return pyRound(x * f) / f;
}

const CJK = (o: number): boolean =>
  (o >= 0x2e80 && o <= 0x9fff)
  || (o >= 0xac00 && o <= 0xd7a3)
  || (o >= 0xf900 && o <= 0xfaff)
  || (o >= 0xff00 && o <= 0xffef);

const SPACE_RE = /[\s\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;

const cache = new Map<string, number>();
const CACHE_MAX = 4096;
const CACHE_CHAR_LIMIT = 8 * 1024 * 1024;
let cacheChars = 0;

function cachePut(key: string, val: number): void {
  if (cache.has(key)) {
    cache.set(key, val);
    return;
  }
  cache.set(key, val);
  cacheChars += key.length;
  while (cache.size > CACHE_MAX || cacheChars > CACHE_CHAR_LIMIT) {
    const first = cache.keys().next();
    if (first.done) break;
    cacheChars -= first.value.length;
    cache.delete(first.value);
  }
}

export function estimateTokens(text: unknown): number {
  if (!text) return 0;
  const s = typeof text === "string" ? text : String(text);
  const hit = cache.get(s);
  if (hit !== undefined) return hit;
  let cjk = 0;
  let alnum = 0;
  let space = 0;
  let punct = 0;
  let other = 0;
  for (const ch of s) {
    const o = ch.codePointAt(0) ?? 0;
    if (CJK(o)) cjk++;
    else if (o < 128 && /[0-9A-Za-z]/.test(ch)) alnum++;
    else if (SPACE_RE.test(ch)) space++;
    else if (o < 128) punct++;
    else other++;
  }
  const n = pyRound(cjk * 0.6 + alnum * 0.28 + space * 0.1 + punct * 0.35 + other * 0.8);
  cachePut(s, n);
  return n;
}
