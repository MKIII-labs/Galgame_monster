/**
 * 阅读器单段译文校验纯函数：对齐 reader_translate.ts 的硬/软校验口径。
 *
 * 只做内存计算；不读写文件、不调用模型、不 import reader.ts / reader_translate.ts。
 */
import { checkTerms } from "./reader_glossary.ts";

type Dict = Record<string, unknown>;

export interface ValidateIssue {
  code:
    | "empty"
    | "placeholder"
    | "meta"
    | "untranslated"
    | "length"
    | "number"
    | "citation"
    | "heading_number"
    | "term_miss";
  hard: boolean;
  detail?: string;
}

const PLACEHOLDER_RE = /⟦F\d+⟧/g;
const NUM_HEAD_RE = /^(\d+(?:\.\d+)*\.?)\s+/;
// “以下是 / Below are” 是正常学术表达，不算解释性废话；只拦真正的元话术。
const META_DST_RE = /根据原文|这句话|本段译文|译文[:：]\s*$/;
const CITE_RE =
  /\[\d+(?:\s*[-,–]\s*\d+)*\]|\(\d+(?:\.\d+)+\)|(?:Theorem|Lemma|Corollary|Remark|Proposition)\s+\d+(?:\.\d+)*/i;
const CJK_RE = /[\u3400-\u9fff]/;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function chars(s: string): string[] {
  return Array.from(s);
}

function placeholderList(text: string): string[] {
  return Array.from(text.matchAll(PLACEHOLDER_RE)).map((m) => m[0]).sort();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 校验一段译文，返回所有命中的问题。空译文直接返回，不再做后续判断。
 * null / 非字符串输入一律按空串处理，不抛异常。
 */
export function validateBlock(input: {
  src: string;
  dst: string;
  lang?: string;
  block?: Dict;
  terms?: import("./reader_glossary.ts").GlossaryTerm[];
}): ValidateIssue[] {
  const src = str(input?.src);
  const dst = str(input?.dst);
  const lang = str(input?.lang);
  const rawBlock = input?.block;
  const block: Dict =
    rawBlock && typeof rawBlock === "object" && !Array.isArray(rawBlock)
      ? rawBlock
      : {};
  const rawTerms = input?.terms;
  const terms = Array.isArray(rawTerms) ? rawTerms : [];
  const issues: ValidateIssue[] = [];

  // 硬校验：空译文
  if (!dst.trim()) {
    issues.push({ code: "empty", hard: true });
    return issues;
  }

  // 硬校验：占位符列表（排序后）不一致
  if (placeholderList(src).join("|") !== placeholderList(dst).join("|")) {
    issues.push({ code: "placeholder", hard: true });
  }

  // 硬校验：解释性话术
  if (META_DST_RE.test(dst)) {
    issues.push({ code: "meta", hard: true });
  }

  // 硬校验：未翻译（目标语言为中文时）
  if (lang.startsWith("zh") && /[A-Za-z]/.test(src)) {
    if (!CJK_RE.test(dst)) {
      issues.push({ code: "untranslated", hard: true });
    } else {
      const latin =
        chars(dst).filter((c) => /[A-Za-z]/.test(c)).length / Math.max(1, chars(dst).length);
      if (latin > 0.7 && chars(src).length > 60) {
        issues.push({ code: "untranslated", hard: true, detail: "拉丁字符占比过高" });
      }
    }
  }

  // 硬校验：长度异常
  const sLen = chars(src.trim()).length;
  const dLen = chars(dst).length;
  if (sLen <= 8 && dLen > Math.max(8, 3 * sLen)) {
    issues.push({ code: "length", hard: true, detail: "短原文译文过长" });
  }
  const ratio = dLen / Math.max(1, chars(src).length);
  // 英译中通常只有原文 0.25–0.5 的长度，0.3 会把大量正常译文误判成过短。
  if (chars(src).length >= 40 && (ratio < 0.22 || ratio > 3.5)) {
    issues.push({ code: "length", hard: true, detail: `长度比 ${ratio.toFixed(2)}` });
  }

  // 软校验：数字 / 引用编号丢失，只记录不重试
  const seenNumbers = new Set<string>();
  for (const m of src.matchAll(/\d+(?:\.\d+)?/g)) {
    const n = m[0];
    if (dst.includes(n) || seenNumbers.has(n)) continue;
    seenNumbers.add(n);
    issues.push({ code: "number", hard: false, detail: n });
  }
  const seenCites = new Set<string>();
  for (const m of src.matchAll(new RegExp(CITE_RE.source, "gi"))) {
    const c = m[0];
    if (dst.includes(c) || seenCites.has(c)) continue;
    seenCites.add(c);
    issues.push({ code: "citation", hard: false, detail: c });
  }

  // 硬校验：标题编号丢失（如 "3.2 Results" → "结果"）
  if (str(block["kind"]) === "heading") {
    const m = NUM_HEAD_RE.exec(src);
    if (m && !new RegExp(`^${escapeRe(m[1])}(?:\\s|$)`).test(dst)) {
      issues.push({ code: "heading_number", hard: true, detail: m[1] });
    }
  }

  // 硬校验：术语未命中
  if (terms.length) {
    const result = checkTerms(src, dst, terms);
    for (const miss of result.misses) {
      issues.push({
        code: "term_miss",
        hard: true,
        detail: `${miss.term} → ${miss.expected}`,
      });
    }
  }

  return issues;
}

const CODE_HINTS: Record<ValidateIssue["code"], string> = {
  empty: "译文为空",
  placeholder: "占位符（如 ⟦F1⟧）数量或位置不一致",
  meta: "出现解释性话术",
  untranslated: "译文没有真正翻译成目标语言",
  length: "译文长度异常",
  number: "数字丢失",
  citation: "引用编号丢失",
  heading_number: "章节标题编号丢失",
  term_miss: "术语译名缺失或不一致",
};

/** 把校验问题转成给模型的中文修复提示。 */
export function repairPrompt(issues: ValidateIssue[]): string {
  const list = (Array.isArray(issues) ? issues : []).filter(
    (it) => it && typeof it.code === "string",
  );
  if (!list.length) return "";
  const lines = list.map((it, i) => {
    const hint = CODE_HINTS[it.code] ?? it.code;
    const detail = typeof it.detail === "string" && it.detail ? `（${it.detail}）` : "";
    return `${i + 1}. ${hint}${detail}`;
  });
  return [
    "上一段译文存在以下问题：",
    ...lines,
    "请只重译当前段落，不要输出解释或多余内容。",
    "必须原样保留 ⟦F1⟧ 这类占位符、数字、引用编号与章节编号；术语请使用指定译名。",
  ].join("\n");
}
