/**
 * 阅读器关系抽取：图 / 表 / 公式编号与正文交叉引用、方括号文献引用统计。
 *
 * 全部是确定性规则，不调用模型。块结构：
 * { id, page, kind, text, role?, level?, rect?, size? }
 *
 * 约定：
 * - figure / table / equation 的编号统一用字符串保存（如 "3" / "3.1"），
 *   便于直接对应正则捕获结果与正文里的编号文本；
 * - cites 用数字数组，ref_ids / cite_ids 用 id 字符串数组；
 * - 所有写入都是可 JSON 序列化的普通对象，任何异常输入都不抛出。
 */

type Dict = Record<string, unknown>;

export interface RelationsInfo {
  figures: Dict[];
  tables: Dict[];
  equations: Dict[];
  citations: Dict[];
  links: Dict[];
}

/** 图注编号：Figure 3 / Fig. 3 / 图 3 / 图 3-1。 */
const FIG_CAPTION_RE = /^(?:figure|fig\.?|图)\s*([0-9]+(?:[.\-][0-9]+)*)/i;
/** role=caption 的块可能不带行首编号，退化为就近搜索。 */
const FIG_CAPTION_LOOSE_RE = /(?:figure|fig\.?|图)\s*([0-9]+(?:[.\-][0-9]+)*)/i;
/** 表注编号：Table 2 / 表 2。 */
const TABLE_CAPTION_RE = /^(?:table|表)\s*([0-9]+(?:[.\-][0-9]+)*)/i;
const TABLE_CAPTION_LOOSE_RE = /(?:table|表)\s*([0-9]+(?:[.\-][0-9]+)*)/i;
/** 公式编号：文本末尾的 (5) / (3.1)。 */
const EQ_NUMBER_RE = /\((\d+(?:\.\d+)*)\)\s*$/;
/** 正文交叉引用；允许 Eq. (5) 这种带括号的写法。 */
const CROSS_REF_RE =
  /\b(Figure|Fig\.?|Table|Equation|Eq\.?|Section|Sec\.?|Theorem|Lemma|Corollary|Definition)\s*\(?\s*([0-9]+(?:\.\d+)*)/gi;
/** 方括号引用：[12] / [3–5] / [1, 2, 7-9]。 */
const CITE_RE = /\[([0-9]+(?:\s*[–\-,]\s*[0-9]+)*)\]/g;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

/** 页码缺省为 0，保证排序与比较稳定。 */
function pageOf(block: Dict): number {
  const page = Number(block["page"]);
  return Number.isFinite(page) ? page : 0;
}

/** 校验 rect = [x0, y0, x1, y1]；非法时返回 null。 */
function rectOf(block: Dict): number[] | null {
  const rect = block["rect"];
  if (!Array.isArray(rect) || rect.length < 4) return null;
  const values = rect.slice(0, 4).map((v) => Number(v));
  if (!values.every((v) => Number.isFinite(v))) return null;
  return values;
}

function yCenter(block: Dict): number | null {
  const rect = rectOf(block);
  if (!rect) return null;
  return (rect[1] + rect[3]) / 2;
}

interface Positioned {
  block: Dict;
  index: number;
  page: number;
  y: number | null;
}

function position(block: Dict, index: number): Positioned {
  return { block, index, page: pageOf(block), y: yCenter(block) };
}

/**
 * 距离：异页视为无穷大；有 y 坐标用纵向中心距离；都没有坐标时用文档顺序距离。
 */
function distance(a: Positioned, b: Positioned): number {
  if (a.page !== b.page) return Number.POSITIVE_INFINITY;
  if (a.y != null && b.y != null) return Math.abs(a.y - b.y);
  return Math.abs(a.index - b.index);
}

/**
 * 为图注挑选目标：优先同页最近；同页没有再看下一页。
 * 同页关联记 high，跨页关联记 low。
 */
function nearestTarget(
  caption: Positioned,
  candidates: Positioned[],
): { target: Positioned; confidence: string } | null {
  if (!candidates.length) return null;
  const samePage = candidates.filter((c) => c.page === caption.page);
  const pool = samePage.length
    ? samePage
    : candidates.filter((c) => c.page === caption.page + 1);
  if (!pool.length) return null;
  let best = pool[0];
  let bestDistance = distance(caption, best);
  for (const candidate of pool.slice(1)) {
    const d = distance(caption, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return { target: best, confidence: samePage.length ? "high" : "low" };
}

/** role=caption 或 text 块以图注编号开头，均视为图注。 */
function isFigureCaption(block: Dict): boolean {
  const kind = str(block["kind"]);
  if (kind === "figure" || kind === "table") return false;
  if (block["role"] === "caption") return true;
  return kind === "text" && FIG_CAPTION_RE.test(str(block["text"]).trim());
}

function isTableCaption(block: Dict): boolean {
  const kind = str(block["kind"]);
  if (kind === "figure" || kind === "table") return false;
  if (block["role"] === "caption") return true;
  return kind === "text" && TABLE_CAPTION_RE.test(str(block["text"]).trim());
}

function figureCaptionNumber(block: Dict): string | null {
  const text = str(block["text"]).trim();
  const match =
    FIG_CAPTION_RE.exec(text) ??
    (block["role"] === "caption" ? FIG_CAPTION_LOOSE_RE.exec(text) : null);
  return match ? match[1] : null;
}

function tableCaptionNumber(block: Dict): string | null {
  const text = str(block["text"]).trim();
  const match =
    TABLE_CAPTION_RE.exec(text) ??
    (block["role"] === "caption" ? TABLE_CAPTION_LOOSE_RE.exec(text) : null);
  return match ? match[1] : null;
}

/**
 * 处理一类图注（图或表）：
 * - 有对应目标块：把编号写到目标块，图注写 caption_for，双方都写 confidence；
 * - 没有目标块：只记录图注条目。
 */
function attachCaptions(
  blocks: Dict[],
  captionCheck: (block: Dict) => boolean,
  captionNumber: (block: Dict) => string | null,
  targets: Dict[],
): Dict[] {
  const positions = blocks.map(position);
  const targetPositions = targets.map((block) => {
    const index = blocks.indexOf(block);
    return position(block, index >= 0 ? index : 0);
  });
  const entries: Dict[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!captionCheck(block)) continue;
    const number = captionNumber(block);
    if (!number) continue;

    const found = nearestTarget(positions[i], targetPositions);
    if (!found) {
      entries.push({
        id: str(block["id"]),
        page: pageOf(block),
        kind: "caption",
        number,
        text: str(block["text"]),
      });
      continue;
    }

    const target = found.target.block;
    target["number"] = number;
    target["confidence"] = found.confidence;
    const targetId = str(target["id"]);
    if (targetId) block["caption_for"] = targetId;
    block["confidence"] = found.confidence;
  }

  // 有真实目标块时以目标块为条目；否则只保留图注条目。
  return targets.length ? targets : entries;
}

/** 把交叉引用的标签归一成 kind。 */
function refKind(label: string): string {
  const lower = label.toLowerCase();
  if (lower.startsWith("fig")) return "figure";
  if (lower.startsWith("tab")) return "table";
  if (lower.startsWith("eq") || lower.startsWith("equation")) return "equation";
  if (lower.startsWith("sec")) return "section";
  return lower.replace(/\.$/, "");
}

/** 展开 "[1, 2, 7-9]" 里的单个数字与区间，单组最多 20 个。 */
function expandCites(inner: string): number[] {
  const out: number[] = [];
  for (const part of inner.split(/\s*[;,]\s*/)) {
    if (out.length >= 20) break;
    const match = part.match(/^(\d+)(?:\s*[–—-]\s*(\d+))?$/);
    if (!match) continue;
    const start = Number(match[1]);
    if (match[2] == null) {
      out.push(start);
      continue;
    }
    const end = Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const low = Math.min(start, end);
    const high = Math.max(start, end);
    for (let n = low; n <= high && out.length < 20; n++) out.push(n);
  }
  return out;
}

export function buildRelations(blocks: Dict[]): RelationsInfo {
  const safeBlocks = Array.isArray(blocks) ? blocks : [];

  const figureBlocks = safeBlocks.filter((block) => str(block["kind"]) === "figure");
  const tableBlocks = safeBlocks.filter((block) => str(block["kind"]) === "table");

  // 1) 图注 / 表注关联。
  const figures = attachCaptions(safeBlocks, isFigureCaption, figureCaptionNumber, figureBlocks);
  const tables = attachCaptions(safeBlocks, isTableCaption, tableCaptionNumber, tableBlocks);

  // 2) 公式编号：文本块末尾的 (5)。
  const equations: Dict[] = [];
  for (const block of safeBlocks) {
    if (str(block["kind"]) !== "text") continue;
    const match = str(block["text"]).match(EQ_NUMBER_RE);
    if (!match) continue;
    block["equation_number"] = match[1];
    equations.push(block);
  }

  // 3) 建立编号索引，供正文交叉引用查找。
  const figureByNumber = new Map<string, Dict>();
  const tableByNumber = new Map<string, Dict>();
  const equationByNumber = new Map<string, Dict>();
  const headingByNumber = new Map<string, Dict>();
  const theoremByKind = new Map<string, Dict>();

  for (const block of safeBlocks) {
    const kind = str(block["kind"]);

    if (kind === "figure" && block["number"] != null) {
      const key = str(block["number"]);
      if (!figureByNumber.has(key)) figureByNumber.set(key, block);
    }
    if (kind === "table" && block["number"] != null) {
      const key = str(block["number"]);
      if (!tableByNumber.has(key)) tableByNumber.set(key, block);
    }
    if (block["equation_number"] != null) {
      const key = str(block["equation_number"]);
      if (!equationByNumber.has(key)) equationByNumber.set(key, block);
    }
    if (kind === "equation" && block["number"] != null) {
      const key = str(block["number"]);
      if (!equationByNumber.has(key)) equationByNumber.set(key, block);
    }
    if (kind === "heading") {
      if (block["number"] != null) {
        const key = str(block["number"]);
        if (!headingByNumber.has(key)) headingByNumber.set(key, block);
      }
      const match = str(block["text"]).trim().match(/^(\d+(?:\.\d+)*)[.)]?(?:\s|$)/);
      if (match && !headingByNumber.has(match[1])) {
        headingByNumber.set(match[1], block);
      }
    }

    // 定理 / 引理 / 推论 / 定义：优先用 number，其次从文本开头解析。
    const theoremLabels = ["theorem", "lemma", "corollary", "definition"];
    const role = str(block["role"]).toLowerCase();
    const looksTheorem = theoremLabels.includes(role) || theoremLabels.includes(kind);
    if (looksTheorem) {
      const label = theoremLabels.includes(kind) ? kind : role;
      const match = str(block["text"])
        .trim()
        .match(/^(theorem|lemma|corollary|definition)\s*([0-9]+(?:\.\d+)*)/i);
      const number = block["number"] != null ? str(block["number"]) : match ? match[2] : "";
      if (label && number) theoremByKind.set(`${label}::${number}`, block);
    }
  }

  function findTarget(kind: string, number: string): Dict | null {
    if (kind === "figure") return figureByNumber.get(number) ?? null;
    if (kind === "table") return tableByNumber.get(number) ?? null;
    if (kind === "equation") return equationByNumber.get(number) ?? null;
    if (kind === "section") return headingByNumber.get(number) ?? null;
    return theoremByKind.get(`${kind}::${number}`) ?? null;
  }

  // 4) 正文交叉引用：只扫描 text / list 块。
  const links: Dict[] = [];
  const linkKeys = new Set<string>();

  for (const block of safeBlocks) {
    const kind = str(block["kind"]);
    if (kind !== "text" && kind !== "list") continue;

    const text = str(block["text"]);
    const refIds = new Set<string>(
      Array.isArray(block["ref_ids"]) ? block["ref_ids"].map((v) => str(v)) : [],
    );
    const from = str(block["id"]);

    for (const match of text.matchAll(CROSS_REF_RE)) {
      const refKindName = refKind(match[1]);
      const number = match[2];
      const target = findTarget(refKindName, number);
      if (!target) continue;
      const to = str(target["id"]);
      if (!to) continue;

      refIds.add(to);
      if (!from) continue;
      const key = `${from}|${to}|${refKindName}|${number}`;
      if (linkKeys.has(key)) continue;
      linkKeys.add(key);
      links.push({ from, to, kind: refKindName, number, confidence: "high" });
    }

    if (refIds.size) block["ref_ids"] = Array.from(refIds);
  }

  // 5) 方括号引用：写 block.cites，并按块汇总 citations（每块去重计数）。
  const citationCounts = new Map<number, number>();

  for (const block of safeBlocks) {
    const kind = str(block["kind"]);
    if (kind !== "text" && kind !== "list") continue;

    const numbers: number[] = [];
    for (const match of str(block["text"]).matchAll(CITE_RE)) {
      numbers.push(...expandCites(match[1]));
    }
    if (!numbers.length) continue;

    const unique = Array.from(new Set(numbers)).sort((a, b) => a - b);
    block["cites"] = unique;
    for (const number of unique) {
      citationCounts.set(number, (citationCounts.get(number) ?? 0) + 1);
    }
  }

  const citations = Array.from(citationCounts.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([number, count]) => ({ number, count }));

  return { figures, tables, equations, citations, links };
}
