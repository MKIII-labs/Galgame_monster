/**
 * 阅读器学术翻译评测：术语命中、编号 / 引用保持、标题编号、参考文献解析、关系关联。
 *
 * 用法：
 *   bun run tools/reader_eval.ts "D:\path\to\paper.pdf" [zh]
 * 输出 JSON 报告到 stdout；不做模型调用，只读解析结果与已有译文缓存。
 */
import { parseDocument, mergedGlossary } from "../apps/server/src/domain/reader.ts";
import { isMathOnlyText, loadTranslations } from "../apps/server/src/domain/reader_translate.ts";
import { validateBlock } from "../apps/server/src/domain/reader_validate.ts";
import { canonicalTerm } from "../apps/server/src/domain/reader_glossary.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function ratio(hit: number, total: number): number {
  return total > 0 ? Math.round((hit / total) * 1000) / 1000 : 1;
}

const CROSS_REF_RE =
  /\b(?:Figure|Fig\.?|Table|Equation|Eq\.?|Section|Sec\.?|Theorem|Lemma|Corollary|Definition)\s*\(?\s*\d+(?:\.\d+)*/gi;

async function main(): Promise<void> {
  const path = process.argv[2];
  const lang = process.argv[3] || "zh";
  if (!path) {
    console.error("用法：bun run tools/reader_eval.ts <pdf/docx/pptx> [lang]");
    process.exit(2);
  }
  const meta = await parseDocument(path, false, path);
  const blocks = Array.isArray(meta["blocks"]) ? meta["blocks"] as Dict[] : [];
  const translations = loadTranslations(path, lang, blocks);
  const merged = mergedGlossary(path, lang);

  const eligible = blocks.filter((b) => {
    const kind = str(b["kind"]);
    return (kind === "text" || kind === "list" || kind === "heading")
      && str(b["text"]).trim() && !/[\u3400-\u9fff]/.test(str(b["text"]).slice(0, 20))
      && !isMathOnlyText(b["text"]);
  });
  const translated = eligible.filter((b) => str(translations[str(b["id"])]).trim());

  // 1) 术语命中率：源文出现过的术语，译文必须含 expected 或 variants。
  let termHit = 0;
  let termTotal = 0;
  let lockedHit = 0;
  let lockedTotal = 0;
  const termMisses: Array<Dict> = [];
  for (const term of merged.terms) {
    const key = canonicalTerm(term.src);
    if (!key) continue;
    const expected = [term.dst, ...(term.variants || [])]
      .map((v) => canonicalTerm(v)).filter(Boolean);
    for (const b of eligible) {
      if (!canonicalTerm(str(b["text"])).includes(key)) continue;
      const dst = canonicalTerm(str(translations[str(b["id"])]));
      if (!dst) continue;
      termTotal += 1;
      const ok = expected.some((v) => dst.includes(v));
      if (ok) termHit += 1;
      if (term.locked || term.layer === "user") {
        lockedTotal += 1;
        if (ok) lockedHit += 1;
        if (!ok) {
          termMisses.push({
            term: term.src, expected: term.dst, block: b["id"],
          });
        }
      }
    }
  }

  // 2) 格式保持：占位符 / 数字 / 引用 / 标题编号。
  const counts: Record<string, { hard: number; soft: number }> = {};
  const bump = (code: string, hard: boolean): void => {
    const row = counts[code] ?? { hard: 0, soft: 0 };
    if (hard) row.hard += 1;
    else row.soft += 1;
    counts[code] = row;
  };
  for (const b of eligible) {
    const dst = str(translations[str(b["id"])]);
    if (!dst) continue;
    const issues = validateBlock({ src: str(b["text"]), dst, lang, block: b });
    for (const issue of issues) bump(issue.code, issue.hard);
  }

  // 3) 标题编号保持率。
  const headings = blocks.filter((b) => str(b["kind"]) === "heading" && str(b["number"]).trim());
  let headingOk = 0;
  for (const b of headings) {
    const dst = str(translations[str(b["id"])]);
    if (!dst) continue;
    const num = str(b["number"]);
    if (new RegExp(`^${num.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`).test(dst)) headingOk += 1;
  }

  // 4) 参考文献解析率。
  const refs = meta["references"] as Dict | undefined;
  const entries = Array.isArray(refs?.["entries"]) ? refs!["entries"] as Dict[] : [];
  const completeRefs = entries.filter((e) => str(e["title"]) && str(e["authors"])
    && str(e["year"]) && (str(e["venue"]) || str(e["doi"]) || str(e["url"])));
  const rawRefCount = blocks.filter((b) => str(b["kind"]) === "ref").length;

  // 5) 图表 / 公式引用关联率。
  let crossRefs = 0;
  for (const b of blocks) {
    crossRefs += Array.from(str(b["text"]).matchAll(CROSS_REF_RE)).length;
  }
  const relations = meta["relations"] as Dict | undefined;
  const links = Array.isArray(relations?.["links"]) ? relations!["links"] as Dict[] : [];

  const report = {
    file: path,
    lang,
    pages: meta["pages"],
    blocks: blocks.length,
    structure: {
      sections: ((meta["structure"] as Dict | undefined)?.["sections"] as unknown[] | undefined)?.length ?? 0,
      headings: headings.length,
      heading_number_kept: ratio(headingOk, headings.filter((b) => str(translations[str(b["id"])])).length),
    },
    translation: {
      eligible: eligible.length,
      translated: translated.length,
      coverage: ratio(translated.length, eligible.length),
    },
    terms: {
      hits: termHit,
      total: termTotal,
      hit_rate: ratio(termHit, termTotal),
      locked_hits: lockedHit,
      locked_total: lockedTotal,
      locked_hit_rate: ratio(lockedHit, lockedTotal),
      misses: termMisses.slice(0, 20),
    },
    format: counts,
    references: {
      entries: entries.length,
      raw_blocks: rawRefCount,
      complete: completeRefs.length,
      parse_rate: ratio(completeRefs.length, entries.length),
      cited: Array.isArray(refs?.["cited"]) ? refs!["cited"].length : 0,
    },
    relations: {
      figures: Array.isArray(relations?.["figures"]) ? relations!["figures"].length : 0,
      tables: Array.isArray(relations?.["tables"]) ? relations!["tables"].length : 0,
      equations: Array.isArray(relations?.["equations"]) ? relations!["equations"].length : 0,
      cross_refs: crossRefs,
      links: links.length,
      link_rate: ratio(links.length, crossRefs),
    },
    glossary: {
      domain: merged.domain,
      terms: merged.terms.length,
      version: merged.version,
    },
  };
  console.log(JSON.stringify(report, null, 2));
}

await main();
