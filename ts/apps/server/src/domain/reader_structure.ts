/**
 * 阅读器结构分析：给 blocks 补编号、层级、章节路径、分组与角色。
 *
 * 全部是确定性规则，不调用模型：
 * - 标题开头的编号（3 / 3.2 / 3.2.1 / A.1）决定 level，无编号时沿用已有 level；
 * - 标题栈维护 section_path，level >= 当前标题的旧标题先弹出；
 * - References / Appendix 切换分组，其它标题保持当前分组；
 * - Abstract / Keywords 角色向后续非标题块传递，结论块识别 theorem / proof。
 */
type Dict = Record<string, unknown>;

export interface StructureSection {
  id: string;
  page: number;
  title: string;
  level: number;
  number: string;
  path: string[];
  group: "body" | "appendix" | "references";
}

export interface StructureInfo {
  sections: StructureSection[];
  groups: Record<"body" | "appendix" | "references", string[]>;
}

type Group = StructureSection["group"];

// 标题编号：3 / 3.2 / 3.2.1 / A.1，允许末尾点号。
// 字母编号必须带点号（A.1），否则 "A Polynomial Formula..." 会把冠词 A 误当编号。
const NUMBER_RE = /^((?:\d+(?:\.\d+)*)|(?:[A-Za-z]\.\d+(?:\.\d+)*))\.?(?=[\s:：.).、]|$)/;

// 中文没有 \w 词边界，单独用前缀匹配，避免 /\b/ 在中文后失效。
const REFERENCES_RE = /^(?:references|bibliography)\b|^参考文献/i;
const APPENDIX_RE = /^(?:appendix|appendices)\b|^附录/i;
const ABSTRACT_RE = /^(?:abstract|摘要)(?=$|[\s:：.．\-—])/i;
const KEYWORDS_RE = /^(?:keywords?|index terms|关键词|关键字)(?=$|[\s:：.．\-—])/i;

const THEOREM_RE = /^(?:theorem|lemma|corollary|proposition|definition|conjecture|claim|remark|example|assumption)\b|^(?:定理|引理|推论|定义|命题|注|例)/i;
const PROOF_RE = /^proof\b|^证明/i;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function isDict(v: unknown): v is Dict {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 已有 role 一律不覆盖（caption / theorem 等由解析层给出）。 */
function hasRole(b: Dict): boolean {
  return str(b["role"]).trim() !== "";
}

/** 无编号标题的层级：沿用已有 level，限制在 1–3，默认 2。 */
function clampLevel(v: unknown): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 2;
  return Math.min(3, Math.max(1, n));
}

function theoremRole(text: string): "theorem" | "proof" | null {
  if (!text) return null;
  if (PROOF_RE.test(text)) return "proof";
  if (THEOREM_RE.test(text)) return "theorem";
  return null;
}

export function analyzeStructure(blocks: Dict[]): StructureInfo {
  const sections: StructureSection[] = [];
  const groups: Record<Group, string[]> = { body: [], appendix: [], references: [] };
  if (!Array.isArray(blocks)) return { sections, groups };

  const stack: Array<{ title: string; level: number }> = [];
  let group: Group = "body";
  // Abstract / Keywords 的向下传递状态，遇到下一个标题即重置。
  let roleMode: "abstract" | "keywords" | null = null;

  for (const raw of blocks) {
    if (!isDict(raw)) continue;
    const block = raw;
    const kind = str(block["kind"]);
    const text = str(block["text"]).trim();

    if (kind === "heading") {
      roleMode = null;
      if (!text) {
        // 空标题不算章节，但仍写路径与分组。
        block["section_path"] = stack.map((s) => s.title);
        block["group"] = group;
        continue;
      }

      const numbered = NUMBER_RE.exec(text);
      const number = numbered ? (numbered[1] ?? "") : "";
      const level = number
        ? Math.min(number.split(".").length, 3)
        : clampLevel(block["level"]);

      while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level) {
        stack.pop();
      }
      stack.push({ title: text, level });

      if (REFERENCES_RE.test(text)) group = "references";
      else if (APPENDIX_RE.test(text)) group = "appendix";

      const path = stack.map((s) => s.title);
      block["number"] = number;
      block["level"] = level;
      block["section_path"] = path;
      block["group"] = group;

      if (ABSTRACT_RE.test(text)) {
        roleMode = "abstract";
        if (!hasRole(block)) block["role"] = "abstract";
      } else if (KEYWORDS_RE.test(text)) {
        roleMode = "keywords";
        if (!hasRole(block)) block["role"] = "keywords";
      }

      const id = str(block["id"]);
      const pageNum = Number(block["page"]);
      sections.push({
        id,
        page: Number.isFinite(pageNum) ? pageNum : 0,
        title: text,
        level,
        number,
        path,
        group,
      });
      groups[group].push(id);
      continue;
    }

    block["section_path"] = stack.map((s) => s.title);
    block["group"] = group;

    if (!hasRole(block)) {
      if (roleMode) {
        block["role"] = roleMode;
      } else if (kind === "text" || kind === "list") {
        const role = theoremRole(text);
        if (role) block["role"] = role;
      }
    }
  }

  return { sections, groups };
}
