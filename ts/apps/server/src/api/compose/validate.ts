/**
 * /api/compose 输出的确定性校验与修复提示。
 * 只做规则判断，不调模型：结构、禁用格式、事实白名单、目标保持（数字/否定）、长度。
 */

type Dict = Record<string, unknown>;

export const RUBRIC_KEYS = [
  "goal_preserved",
  "factual_grounding",
  "actionability",
  "structure",
  "voice",
  "clarification_fit",
] as const;

export type Rubric = Record<(typeof RUBRIC_KEYS)[number], number>;

interface ParseRubric {
  rubric: Rubric | null;
  missing: string[];
}

interface ValidateInput {
  action: string;
  style: string;
  original: string;
  text: string;
  facts: string[];
  rubric: Rubric | null;
  rubricMissing: string[];
  expectedMode?: "clarify" | "rewrite" | "brief";
  language?: "zh" | "en";
  /** 翻译目标语言：只用于 translate 的完整性提示。 */
  target?: string;
  /** 显示结构 / 信息层级类任务：允许更长（8 段任务单）。 */
  structure?: boolean;
  /** Trae 激进扩写：要求「总述 + 具体要求如下：+ 编号要求清单」，允许比普通深改更长。 */
  aggressive?: boolean;
}

interface ValidateResult {
  violations: string[];
  warnings: string[];
}

function uniq(list: string[]): string[] {
  return [...new Set(list)];
}

function nonEmptyLines(text: string): string[] {
  return text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}

function listItems(text: string): number {
  return (text.match(/^\s*(?:\d+[.、)．]|[-*•])\s+/gm) ?? []).length;
}

function numberedItems(text: string): number {
  return (text.match(/^\s*[1-5][.、．]/gm) ?? []).length;
}

/** 解析并裁剪 rubric（0–4 的整数）。 */
export function parseRubric(raw: unknown): ParseRubric {
  const src: Dict = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Dict : {};
  const out: Dict = {};
  const missing: string[] = [];
  for (const key of RUBRIC_KEYS) {
    const n = Number(src[key]);
    if (!Number.isFinite(n)) {
      missing.push(key);
      continue;
    }
    out[key] = Math.max(0, Math.min(4, Math.round(n)));
  }
  if (missing.length) return { rubric: null, missing };
  return { rubric: out as Rubric, missing: [] };
}

/** rubric 折算成 0–100 的展示分（仅用于兼容旧字段，不再作为质量承诺）。 */
export function rubricScore(rubric: Rubric | null): number {
  if (!rubric) return 0;
  const sum = RUBRIC_KEYS.reduce((acc, k) => acc + rubric[k], 0);
  return Math.round((sum / (RUBRIC_KEYS.length * 4)) * 100);
}

const PATH_RE = /(?:[A-Za-z]:)?[A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|json|md|css|scss|html|vue|go|rs|java|kt|yaml|yml|toml|sh|bat|ps1)\b/g;
const URL_RE = /https?:\/\/[^\s)）"'，。]+/g;

/** 校验输出；violations 会触发一次修复，warnings 只提示。 */
export function validateCompose(input: ValidateInput): ValidateResult {
  const text = String(input.text ?? "").trim();
  const original = String(input.original ?? "");
  const violations: string[] = [];
  const warnings: string[] = [];

  if (!text) violations.push("输出为空");

  if (/```/.test(text)) violations.push("输出包含代码围栏");
  if (/^\s*#{1,6}\s/m.test(text)) violations.push("输出包含 Markdown 标题");
  if (/优化后如下|以下是优化|改写理由|优化后的指令[:：]/.test(text)) {
    violations.push("输出包含解释性前后缀");
  }

  const style = String(input.style || "");
  if (input.action === "deep" && style !== "clarify") {
    if (input.aggressive) {
      if (Math.max(listItems(text), nonEmptyLines(text).length) < 3) {
        violations.push("Trae 扩写必须输出编号要求清单（至少 3 条）");
      }
    } else if (style === "task") {
      if (numberedItems(text) < 5) violations.push("任务单必须五问各占一行（1.–5.）");
    } else {
      const blocks = text.split(/\n\s*\n/).filter((x) => x.trim()).length;
      const lines = nonEmptyLines(text).length;
      if (!original.includes("\n") && Math.max(blocks, lines) < 3) {
        violations.push("单段输入必须拆成 3–5 段，不能压成一整段");
      }
    }
  }

  // 路由期望：该澄清时不能改写，复杂任务要落到五问任务单。
  if (input.expectedMode === "clarify" && style !== "clarify") {
    violations.push("本轮应澄清，但输出了改写");
  }
  if (input.expectedMode === "brief" && style !== "task") {
    violations.push("本轮应输出五问任务单");
  }
  if (input.expectedMode === "rewrite" && style === "clarify") {
    violations.push("本轮应改写而不是澄清：请按分段扩写，无法确定的信息写进 gaps");
  }
  if (input.language === "en") {
    const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const latin = (text.match(/[a-z]/gi) ?? []).length;
    if (cjk > latin) violations.push("输出语言应为英文");
  }

  if (input.action === "spec") {
    if (nonEmptyLines(text).length < 4) {
      violations.push("规格必须包含目标 / 范围 / 不要动 / 验收四段");
    }
    const need = [
      { re: /目标\s*[:：]/, name: "目标" },
      { re: /(改动范围|范围)\s*[:：]/, name: "改动范围" },
      { re: /(不要动|不要改动|边界)\s*[:：]/, name: "不要动" },
      { re: /(验收标准|验收)\s*[:：]/, name: "验收标准" },
    ];
    const missing = need.filter((x) => !x.re.test(text)).map((x) => x.name);
    if (missing.length) violations.push("规格缺少：" + missing.join("、"));
    if (/(^|\n)\s*(?:目标|改动范围|不要动|验收标准)\s*[:：]\s*(?:原文未说明|未说明|待确认)\s*(?:\n|$)/.test(text)) {
      warnings.push("规格里还有未填写的占位");
    }
  }

  // 轻改的质量护栏：只提示、不拦，避免模型把轻改做成深改或没改到点子上。
  if (input.action === "polish") {
    // 短输入补全对象（如补一个文件名）本来就会变长，给 +60 字的余量。
    if (text.length > Math.max(original.length * 1.8, original.length + 60)) {
      warnings.push("轻改扩写过多，建议改用深度具体化");
    }
    const pending = (text.match(/（待确认/g) ?? []).length;
    if (pending > 1) warnings.push("轻改的待确认超过 1 处");
  }
  if (input.action === "shorten" && text.length >= original.length) {
    warnings.push("精简后没有变短");
  }
  if (input.action === "expand" && text.length < original.length * 1.15) {
    warnings.push("扩写幅度较小，可能没有补出可执行细节");
  }
  if (input.action === "translate" && input.target) {
    const target = input.target.toLowerCase();
    const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const latin = (text.match(/[a-z]/gi) ?? []).length;
    if (/(英文|英语|english|\ben\b)/.test(target) && cjk > latin) {
      warnings.push("译文可能没有翻译完整（中文仍多于英文）");
    }
    if (/(中文|汉语|chinese|\bzh\b)/.test(target) && latin > cjk) {
      warnings.push("译文可能没有翻译完整（英文仍多于中文）");
    }
  }

  // 优化 ≠ 执行：出现执行旁白或模板占位符，说明模型直接做了任务而不是给指令。
  if (input.action === "deep" && style !== "clarify") {
    if (/(^|\n)\s*(我先|下面是我|以下是我|这是为你|以下是为你)/.test(text)) {
      violations.push("输出是执行旁白 / 结果，不是给执行 AI 的指令");
    } else if (/\[待补充\]|【待补充】|\[待填写\]|\[公司名称\]|\[学校名称\]/.test(text)) {
      violations.push("输出是简历 / 模板占位符，不是给执行 AI 的指令");
    }
  }

  // 分段改写必须仍然是指令：单段输入至少要覆盖 3 个指令要素，否则容易写成“给用户的建议”。
  if (input.action === "deep" && style === "trae" && !input.original.includes("\n") && !input.aggressive) {
    const zh = ["目标", "对象", "范围", "交付物", "约束", "验收"];
    const en = ["goal", "scope", "deliverable", "constraint", "acceptance"];
    const hits = Math.max(
      zh.filter((k) => text.includes(k)).length,
      en.filter((k) => text.toLowerCase().includes(k)).length,
    );
    if (hits < 3) {
      warnings.push("缺少指令结构：至少要包含目标 / 对象 / 交付物 / 约束 / 验收中的 3 项");
    }
  }

  const inItems = listItems(original);
  const outItems = listItems(text);
  if (style !== "clarify" && inItems >= 2 && outItems < inItems) {
    violations.push(`分点结构丢失（原文 ${inItems} 项，输出 ${outItems} 项）`);
  }

  if (input.action === "deep" && input.rubricMissing.length) {
    violations.push("缺少 rubric：" + input.rubricMissing.join(","));
  }

  // 事实白名单：路径与 URL 必须能在原文或事实包里找到，否则提示可能编造。
  // 例外：所在分句带“产出 / 新建 / 默认”等创建语义时，是在说“要生成的文件”，不算编造。
  const isArtifact = (p: string): boolean => {
    const i = text.indexOf(p);
    if (i < 0) return false;
    let start = i;
    while (start > 0 && !/[，。；;、\n]/.test(text[start - 1])) start -= 1;
    let end = i + p.length;
    while (end < text.length && !/[，。；;、\n]/.test(text[end])) end += 1;
    return /(输出|产出|生成|创建|新建|写入|保存|放在|存到|默认|交付|产物)/.test(text.slice(start, end));
  };
  const allowed = (original + "\n" + input.facts.join("\n")).toLowerCase();
  const paths = uniq(text.match(PATH_RE) ?? []);
  const badPaths = paths.filter((p) => !allowed.includes(p.toLowerCase()) && !isArtifact(p));
  if (badPaths.length) warnings.push("可能编造的文件/路径：" + badPaths.slice(0, 3).join("、"));
  const urls = uniq(text.match(URL_RE) ?? []);
  const badUrls = urls.filter((u) => !allowed.includes(u.toLowerCase()));
  if (badUrls.length) warnings.push("可能编造的链接：" + badUrls.slice(0, 2).join("、"));

  // 目标保持：原文的关键数字与否定/限制尽量还在。
  const nums = uniq((original.match(/\d{2,}(?:\.\d+)?/g) ?? []));
  const lostNums = nums.filter((n) => !text.includes(n));
  if (lostNums.length) warnings.push("原文数字可能丢失：" + lostNums.slice(0, 3).join("、"));
  const NEG = ["不要", "别", "禁止", "无需", "不能", "不得"];
  if (NEG.some((x) => original.includes(x)) && !NEG.some((x) => text.includes(x))) {
    warnings.push("原文的否定/限制可能丢失");
  }

  // 结构任务要写诊断与方案结论，短输入也可能产出千字任务单；Trae 激进扩写允许展开成完整规格。
  const cap = input.aggressive
    ? Math.max(original.length * 8, 2500)
    : (input.structure ? Math.max(original.length * 3, 1400) : Math.max(original.length * 1.8, original.length + 600));
  if (text.length > cap) {
    warnings.push(input.aggressive
      ? "输出过长，请确认没有注水或扩写成新需求"
      : "输出明显长于原文，请确认没有扩写成新需求");
  }

  return { violations, warnings };
}

/** 修复提示：只修 JSON / 违规项，不重新生成语义。 */
export function buildRepairPrompt(
  raw: string, violations: string[], action: string, original = "", aggressive = false,
): string {
  const schema = action === "deep"
    ? '{"style":"clarify|trae|task","intent":"写作|翻译|代码|提问|闲聊|其他",'
      + '"text":"...","assumptions":["..."],"gaps":["..."],'
      + '"rubric":{"goal_preserved":0,"factual_grounding":0,"actionability":0,'
      + '"structure":0,"voice":0,"clarification_fit":0}}'
    : '{"intent":"写作|翻译|代码|提问|闲聊|其他","text":"...",'
      + '"assumptions":["..."],"gaps":["..."]}';
  const contractBroken = violations.some((v) =>
    v.includes("给执行 AI 的指令") || v.includes("缺少指令结构"));
  return "你是 JSON 修复器。上一次输出不合格。只修复 JSON 结构与下列违规项。\n"
    + (contractBroken
      ? (aggressive
        ? "本次违规是「把任务直接执行了」：text 必须改成给执行 AI 的指令，style 保持 trae，不要改成 clarify；"
          + "采用「1 句总述 + 具体要求如下：+ 编号要求清单（4–8 条）」；"
          + "不要保留代码正文、「我先…」旁白或给用户的建议步骤清单。\n"
        : "本次违规是「把任务直接执行了」：text 必须改成给执行 AI 的指令，"
          + "style 保持原风格（trae / task），不要改成 clarify；"
          + "用 \\n\\n 分成 3–5 段，每段以「目标：」「对象与范围：」「交付物：」"
          + "「约束：」「验收：」开头；不要保留简历模板、大纲、占位符、"
          + "代码正文、「我先…」旁白或给用户的建议步骤清单。\n")
      : (aggressive
        ? "只修复格式与违规项，不改写成澄清、不删减已有要求，保留目标与事实。\n"
        : "不改写语义、不新增事实、不扩写内容。\n"))
    + "违规项：\n" + violations.map((v) => "- " + v).join("\n") + "\n"
    + "输出要求：严格输出一个 JSON 对象，不要 Markdown 围栏，不要解释。\n"
    + "字段：" + schema + "\n"
    + (original ? "原文：\n" + original.slice(0, 4000) + "\n" : "")
    + "上一次输出：\n" + raw.slice(0, 6000);
}

/** 行级变更摘要：只报数量，不重复正文。 */
export function diffStats(original: string, text: string): { added: number; removed: number } {
  const a = new Set(original.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  const b = new Set(text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  let added = 0;
  for (const line of b) if (!a.has(line)) added += 1;
  // 单段输入本来就会被重写，不把原文那一行算成「删减」。
  let removed = 0;
  if (a.size >= 2) {
    for (const line of a) if (!b.has(line)) removed += 1;
  }
  return { added, removed };
}
