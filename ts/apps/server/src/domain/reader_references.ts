/**
 * 阅读器参考文献解析：kind === "ref" 的块 → 结构化条目，并把正文 cites 链到条目。
 *
 * 都是 best-effort 的确定性规则，不调用模型：
 * - 一个 ref 块可能包含多条文献（[1] ... [2] ...），按行内 [n] 起点切分；
 * - 无编号条目（作者-年份）整块作为一条，id 用 ref-<index>；
 * - 解析不到的字段留空串，完整度低时 confidence=low，完整时 high。
 */

type Dict = Record<string, unknown>;

export interface ReferencesInfo {
  entries: Dict[];
  cited: Dict[];
}

const DOI_RE = /10\.\d{4,9}\/[^\s]+/;
const URL_RE = /https?:\/\/\S+/;
const YEAR_RE = /(?:19|20)\d{2}/g;
/** 引号内的标题，兼容中英文引号。 */
const QUOTED_TITLE_RE = /["“]([^"”]{2,})["”]/;
/** 作者-年份写法：(2020)。 */
const PAREN_YEAR_RE = /\((?:19|20)\d{2}\)/;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

/** 去掉首尾的空格与常见标点。 */
function clean(text: string): string {
  return text.replace(/^[\s,.;:，。；：、]+/, "").replace(/[\s,.;:，。；：、]+$/, "").trim();
}

/** 作者保留结尾的缩写点（如 "Smith, J."），只清空格与逗号。 */
function cleanAuthors(text: string): string {
  return text.replace(/^[\s,;:，。；：、]+/, "").replace(/[\s,;:，。；：、]+$/, "").trim();
}

/** 标题额外去掉尾部逗号 / 句点。 */
function cleanTitle(text: string): string {
  return text.replace(/[\s,.;:，。；：]+$/, "").trim();
}

/** 从正文里剥离 DOI / URL，避免混进 venue。 */
function stripMarkers(text: string): string {
  return clean(text.replace(URL_RE, " ").replace(DOI_RE, " "));
}

interface RawRef {
  number: number | null;
  raw: string;
}

/** 按行内 [n] 起点切分；没有 [n] 时整块作为一条。 */
function splitRefBlock(text: string): RawRef[] {
  const starts: { index: number; number: number }[] = [];
  const re = /\[(\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    starts.push({ index: match.index, number: Number(match[1]) });
  }

  if (!starts.length) {
    const raw = text.trim();
    return raw ? [{ number: null, raw }] : [];
  }

  const out: RawRef[] = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].index;
    const end = i + 1 < starts.length ? starts[i + 1].index : text.length;
    const raw = text.slice(start, end).trim();
    if (raw) out.push({ number: starts[i].number, raw });
  }
  return out;
}

/** 解析单条文献的字段（best-effort）。 */
function parseEntry(raw: string, number: number | null): Dict {
  // 去掉行首的 [n]，后续按「作者 标题 出处 年份」的顺序猜测。
  const body = raw.replace(/^\s*\[\d+\]\s*/, "").trim();

  const doi = clean(DOI_RE.exec(body)?.[0] ?? "");
  const url = clean(URL_RE.exec(body)?.[0] ?? "");
  const years = Array.from(body.matchAll(YEAR_RE)).map((m) => m[0]);
  const year = years.length ? years[years.length - 1] : "";
  const yearIndex = year ? body.lastIndexOf(year) : -1;

  let authors = "";
  let title = "";
  let venue = "";

  const quoted = QUOTED_TITLE_RE.exec(body);
  if (quoted && quoted.index != null) {
    // 优先取引号内文本作为标题。
    title = cleanTitle(quoted[1]);
    const titleStart = quoted.index;
    const titleEnd = quoted.index + quoted[0].length;
    authors = cleanAuthors(body.slice(0, titleStart));

    // venue 截至年份或 DOI / URL 起点。
    let cutAt = body.length;
    if (yearIndex > titleEnd) cutAt = Math.min(cutAt, yearIndex);
    for (const marker of [doi, url]) {
      if (!marker) continue;
      const markerIndex = body.indexOf(marker, titleEnd);
      if (markerIndex >= 0) cutAt = Math.min(cutAt, markerIndex);
    }
    venue = stripMarkers(body.slice(titleEnd, cutAt));
  } else {
    const parenYear = PAREN_YEAR_RE.exec(body);
    if (parenYear && parenYear.index != null) {
      // 作者-年份：作者在 (year) 之前，标题从其后第一句开始。
      authors = cleanAuthors(body.slice(0, parenYear.index));
      const rest = body
        .slice(parenYear.index + parenYear[0].length)
        .replace(/^[\s,.;:，。；：]+/, "");
      const sentenceEnd = rest.search(/\.\s/);
      if (sentenceEnd >= 0) {
        title = cleanTitle(rest.slice(0, sentenceEnd));
        venue = stripMarkers(rest.slice(sentenceEnd + 1));
      } else {
        title = cleanTitle(rest);
      }
    } else {
      // 没有引号也没有 (year)：取年份前最长片段作为标题，其余按顺序猜。
      const beforeYear = yearIndex >= 0 ? body.slice(0, yearIndex) : body;
      const pieces = beforeYear
        .split(/[.。;；]\s*/)
        .map((part) => clean(part))
        .filter(Boolean);
      let titleIndex = -1;
      let longest = 0;
      for (let i = 0; i < pieces.length; i++) {
        if (pieces[i].length > longest) {
          longest = pieces[i].length;
          titleIndex = i;
        }
      }
      if (titleIndex >= 0) {
        title = cleanTitle(pieces[titleIndex]);
        authors = cleanAuthors(pieces.slice(0, titleIndex).join(". "));
        venue = stripMarkers(
          pieces.slice(titleIndex + 1).join(". ") ||
            (yearIndex >= 0 ? body.slice(yearIndex).replace(YEAR_RE, "") : ""),
        );
      }
    }
  }

  // 完整度：标题 + 作者 + 年份 + 出处/DOI/URL 都较为齐全时记 high。
  let confidence = "low";
  if (title) {
    const score = [authors ? 1 : 0, year ? 1 : 0, venue || doi || url ? 1 : 0].reduce(
      (sum, n) => sum + n,
      0,
    );
    confidence = score >= 3 ? "high" : authors || venue || doi || url ? "medium" : "low";
  }

  return {
    number,
    raw,
    authors,
    title,
    venue,
    year,
    doi,
    url,
    confidence,
  };
}

/** 生成稳定 id：有编号用 ref-<number>，无编号用 ref-<index>，重复时追加序号。 */
function makeId(number: number | null, index: number, used: Set<string>): string {
  const base = number == null ? `ref-${index}` : `ref-${number}`;
  let id = base;
  let suffix = 2;
  while (used.has(id)) {
    id = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(id);
  return id;
}

/**
 * 作者-年份条目边界：大写姓氏 + 名缩写 + (年份)。
 * PDF 常把一条文献拆到多个 ref 块，必须先把整段 References 拼起来再切。
 */
// 新条目以「姓氏, 名缩写.」开头。前面不能是 & / , / 连字符（那是第二、第三作者），
// 也不要求作者后紧跟年份，兼容 IEEE 把年份放在条目末尾的写法。
const AUTHOR_YEAR_START_RE =
  /(?<![&,\-]\s)(?=(?:[A-ZÀ-Þ][A-Za-zÀ-ÿ'’\-]+,\s*[A-Z]\.))/g;

/** 非文献尾注（出版社声明等），解析时跳过。 */
const NON_REFERENCE_RE = /publisher'?s note|springer nature or its licensor|author self-archiving/i;

function splitAuthorYear(text: string): string[] {
  return text.split(AUTHOR_YEAR_START_RE).map((s) => s.trim()).filter(Boolean);
}

export function parseReferences(blocks: Dict[]): ReferencesInfo {
  const safeBlocks = Array.isArray(blocks) ? blocks : [];
  const entries: Dict[] = [];
  const usedIds = new Set<string>();

  const refBlocks = safeBlocks.filter(
    (b) => str(b["kind"]) === "ref" && str(b["text"]).trim(),
  );
  if (!refBlocks.length) return { entries, cited: [] };

  // 拼成一整段，并记录每段起始偏移，便于把条目映射回原 block / page。
  const spans: Array<{ start: number; end: number; block: Dict }> = [];
  let joined = "";
  for (const block of refBlocks) {
    if (joined) joined += " ";
    const text = str(block["text"]);
    spans.push({ start: joined.length, end: joined.length + text.length, block });
    joined += text;
  }
  const blockAt = (pos: number): Dict => {
    for (const span of spans) {
      if (pos >= span.start && pos <= span.end) return span.block;
    }
    return refBlocks[refBlocks.length - 1] ?? {};
  };

  const numbered = splitRefBlock(joined);
  const rawItems = numbered.some((item) => item.number != null)
    ? numbered.map((item) => ({ raw: item.raw, number: item.number }))
    : splitAuthorYear(joined).map((raw) => ({ raw, number: null as number | null }));

  // PDF 行尾连字符会把 "Moreno-Noguer" 切成两块：后一块是续写，不是新条目。
  const raws: Array<{ raw: string; number: number | null }> = [];
  for (const item of rawItems) {
    const prev = raws[raws.length - 1];
    if (prev && /[-\u00ad]$/.test(prev.raw.trim()) && /^[A-Za-z]/.test(item.raw.trim())) {
      prev.raw += item.raw;
      continue;
    }
    raws.push({ ...item });
  }

  let cursor = 0;
  for (const item of raws) {
    const raw = item.raw;
    const number = item.number;
    if (!raw.trim() || NON_REFERENCE_RE.test(raw)) continue;
    const start = Math.max(0, joined.indexOf(raw.slice(0, 40), cursor));
    if (start >= 0) cursor = start + raw.length;
    const block = blockAt(start);
    const entry = parseEntry(raw, number);
    // 纯页码 / 版权声明等碎片不当文献。
    if (!entry["title"] && !entry["authors"]) continue;
    entry["id"] = makeId(number, entries.length, usedIds);
    // 字段顺序固定，便于 JSON 对比与调试；block_id / page 供前端跳转。
    entries.push({
      id: entry["id"],
      number: entry["number"],
      block_id: str(block["id"]),
      page: Number(block["page"]) || 0,
      raw: entry["raw"],
      authors: entry["authors"],
      title: entry["title"],
      venue: entry["venue"],
      year: entry["year"],
      doi: entry["doi"],
      url: entry["url"],
      confidence: entry["confidence"],
    });
  }

  return { entries, cited: [] };
}

/** 作者姓氏：取作者串第一段里的首个英文词，用于作者-年份引用匹配。 */
function surnameOf(authors: unknown): string {
  const text = str(authors);
  const first = text.split(/,|\band\b|&/)[0]?.trim() ?? "";
  const match = first.match(/[A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'\-]+/);
  return match ? match[0].toLowerCase() : "";
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function linkCitations(blocks: Dict[], references: ReferencesInfo): ReferencesInfo {
  const safeBlocks = Array.isArray(blocks) ? blocks : [];
  const entries = Array.isArray(references?.entries) ? references.entries : [];

  // entry.number → entry，重复编号取第一条。
  const byNumber = new Map<string, Dict>();
  for (const entry of entries) {
    if (entry["number"] == null) continue;
    const key = String(entry["number"]);
    if (!byNumber.has(key)) byNumber.set(key, entry);
  }

  const counts = new Map<string, { number: unknown; count: number; id: unknown }>();

  for (const block of safeBlocks) {
    const kind = str(block["kind"]);
    if (kind !== "text" && kind !== "list") continue;

    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (entry: Dict): void => {
      const id = str(entry["id"]);
      if (!id) return;
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
        const record = counts.get(id);
        if (record) record.count += 1;
        else counts.set(id, { number: entry["number"], count: 1, id });
      }
    };

    // 1) 编号引用：[12] → entry.number === 12
    const cites = Array.isArray(block["cites"]) ? block["cites"] : [];
    for (const raw of cites) {
      const entry = byNumber.get(String(raw));
      if (entry) add(entry);
    }

    // 2) 作者-年份引用：正文同时出现作者姓氏与年份即视为引用。
    const text = str(block["text"]);
    if (text && entries.length) {
      for (const entry of entries) {
        const year = str(entry["year"]);
        if (!year || !new RegExp(`\\b${year}\\b`).test(text)) continue;
        const surname = surnameOf(entry["authors"]);
        if (!surname || !new RegExp(`\\b${escapeRe(surname)}`, "i").test(text)) continue;
        add(entry);
      }
    }

    block["cite_ids"] = ids;
  }

  const cited = Array.from(counts.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return Number(a.number ?? 0) - Number(b.number ?? 0);
  });

  return { entries, cited };
}
