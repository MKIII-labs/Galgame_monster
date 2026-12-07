/**
 * 阅读器术语表纯函数：归一、合并、版本、按预算挑选、译文校验。
 *
 * 只做内存计算，不读写文件、不依赖模型；便于单测与复用。
 */
import { createHash } from "node:crypto";

export interface GlossaryTerm {
  src: string;
  dst: string;
  layer?: "user" | "domain" | "auto";
  locked?: boolean;
  variants?: string[];
  domain?: string;
}

/** 术语归一：去首尾空白、空白折叠、连字符/下划线转空格、转小写。 */
export function canonicalTerm(src: unknown): string {
  if (typeof src !== "string") return "";
  return src
    .trim()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 术语是否出现在文本里。
 * 单词术语（如 orig）必须按词边界匹配，否则会命中 original 这种普通单词；
 * 多词术语仍用包含匹配，允许原文里有换行 / 连字符差异。
 */
function termPresent(hay: string, src: string): boolean {
  const key = canonicalTerm(src);
  if (!key) return false;
  if (key.includes(" ")) return hay.includes(key);
  return new RegExp(`(^|[^a-z0-9])${escapeRe(key)}s?([^a-z0-9]|$)`).test(hay);
}

const LAYER_ORDER: Array<"auto" | "domain" | "user"> = ["auto", "domain", "user"];

/**
 * 三层术语合并：按 canonicalTerm 去重，优先级 user > domain > auto。
 * 高优先级覆盖 dst / locked / variants，同时保留 layer / domain。
 */
export function mergeGlossary(layers: {
  user?: GlossaryTerm[];
  domain?: GlossaryTerm[];
  auto?: GlossaryTerm[];
}): GlossaryTerm[] {
  const merged = new Map<string, GlossaryTerm>();
  for (const name of LAYER_ORDER) {
    for (const term of layers?.[name] ?? []) {
      if (!term || typeof term !== "object") continue;
      const src = typeof term.src === "string" ? term.src.trim() : "";
      const dst = typeof term.dst === "string" ? term.dst.trim() : "";
      const key = canonicalTerm(src);
      if (!key || !dst) continue;
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, { ...term, src, dst, layer: term.layer ?? name });
        continue;
      }
      merged.set(key, {
        ...prev,
        src,
        dst,
        layer: term.layer ?? name,
        locked: term.locked ?? prev.locked,
        variants: term.variants ?? prev.variants,
        domain: term.domain ?? prev.domain,
      });
    }
  }
  return Array.from(merged.values()).sort((a, b) => {
    const byLen = b.src.length - a.src.length;
    if (byLen !== 0) return byLen;
    return a.src < b.src ? -1 : a.src > b.src ? 1 : 0;
  });
}

/** 术语表版本：排序后的 src=dst|locked 做 SHA-1 稳定哈希，空表返回 "0"。 */
export function glossaryVersion(terms: GlossaryTerm[]): string {
  const rows = (Array.isArray(terms) ? terms : [])
    .filter((t) => t && typeof t.src === "string" && canonicalTerm(t.src))
    .map((t) => {
      const dst = typeof t.dst === "string" ? t.dst.trim() : "";
      return `${canonicalTerm(t.src)}=${dst}|${t.locked ? "1" : "0"}`;
    })
    .sort();
  if (!rows.length) return "0";
  return createHash("sha1").update(rows.join("\n"), "utf8").digest("hex").slice(0, 12);
}

/**
 * 按预算挑选要注入提示词的术语：命中优先（锁定更优先）→ 未命中的锁定术语
 * → 其它候选，直到预算用完。返回结果保持传入顺序。
 */
export function selectTerms(
  terms: GlossaryTerm[],
  text: string,
  budgetChars = 1600,
): GlossaryTerm[] {
  const list = (Array.isArray(terms) ? terms : [])
    .filter((t) => t && typeof t.src === "string" && canonicalTerm(t.src));
  const body = canonicalTerm(text);
  const limit = Number.isFinite(budgetChars) ? Math.max(0, budgetChars) : 1600;
  const chosen = new Set<string>();
  let used = 0;

  const appears = (t: GlossaryTerm): boolean => termPresent(body, t.src);
  const cost = (t: GlossaryTerm): number =>
    t.src.length + (typeof t.dst === "string" ? t.dst.length : 0) + 4;
  const take = (t: GlossaryTerm): void => {
    const key = canonicalTerm(t.src);
    if (!key || chosen.has(key)) return;
    if (used + cost(t) > limit) return;
    chosen.add(key);
    used += cost(t);
  };

  const hit = list.filter(appears);
  const rest = list.filter((t) => !appears(t));
  for (const t of hit) if (t.locked) take(t);
  for (const t of hit) if (!t.locked) take(t);
  for (const t of rest) if (t.locked) take(t);
  for (const t of rest) if (!t.locked) take(t);

  return list.filter((t) => chosen.has(canonicalTerm(t.src)));
}

/**
 * 校验译文的术语一致性：只检查在 src 中出现的术语；
 * dst 含 expected 或任一 variants 即命中。
 */
export function checkTerms(
  src: string,
  dst: string,
  terms: GlossaryTerm[],
): {
  ok: boolean;
  hits: number;
  misses: Array<{ term: string; expected: string; actual: string }>;
} {
  const s = canonicalTerm(src);
  const d = canonicalTerm(dst);
  const misses: Array<{ term: string; expected: string; actual: string }> = [];
  const seen = new Set<string>();
  let hits = 0;

  for (const term of Array.isArray(terms) ? terms : []) {
    if (!term || typeof term.src !== "string") continue;
    const key = canonicalTerm(term.src);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    // 标识符 / 缩写（src === dst，如 EPnP、Qi）不参与译名回检。
    const expectedRaw = typeof term.dst === "string" ? term.dst : "";
    if (canonicalTerm(expectedRaw) === key) continue;
    if (!termPresent(s, term.src)) continue;
    const expected = expectedRaw;
    const variants = Array.isArray(term.variants)
      ? term.variants.filter((v) => typeof v === "string")
      : [];
    const ok = [expected, ...variants].some((v) => {
      const need = canonicalTerm(v);
      return !!need && d.includes(need);
    });
    if (ok) hits += 1;
    else misses.push({ term: term.src, expected, actual: "" });
  }
  return { ok: misses.length === 0, hits, misses };
}
