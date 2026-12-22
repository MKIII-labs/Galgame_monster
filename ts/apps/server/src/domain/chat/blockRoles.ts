/**
 * 服务端 block 语义：给 text block 标注 narration / answer。
 *
 * 判定不是「后面还有没有过程块」，而是以最后一次 finish 为交付边界：
 * - finish 前紧邻、同一步骤的连续正文 + finish 之后的收尾文字 = answer；
 * - 更早的重复总结稿、引导旁白 = narration。
 *
 * 之前只往后看：finish 后的收尾 reasoning 会把刚交付的正文反向判成旁白，
 * 长报告因此被收进过程折叠。规则版本写进 rv，前端只信任 rv >= 2 的 role，
 * 旧消息自动回退到前端重算。
 */
type Dict = Record<string, unknown>;
export const ROLE_RULE_VERSION = 7;
const FINISH_TOOL_NAMES = new Set(["finish", "done", "complete", "finished",
  "task_done", "task_complete", "finish_task", "agent_finish", ]);
// 验收 / 复核发生在交付之后，不算「又继续干活」。
const REVIEW_TOOL_NAMES = new Set(["acceptance"]);
function toolNameAt(blocks: Dict[], tools: Dict[], index: number): string {
  const b = blocks[index];
  if (!b || b["kind"] !== "tool") return "";
  const t = tools[Number(b["i"])];
  return t ? String(t["tool"] ?? "") : "";
}
function isFinishName(name: string): boolean {
  return FINISH_TOOL_NAMES.has(name);
}
/**
 * 终态 finish 的下标：最后一次 finish 之后不再有生产类工具。
 * 验收 / 复核工具允许排在后面（交付后的核对阶段）。
 * 若 finish 后模型又读文件 / 改代码 / 跑命令，说明它并未真正收尾，返回 -1。
 */
function terminalFinishIndex(blocks: Dict[], tools: Dict[]): number {
  let last = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    if (isFinishName(toolNameAt(blocks, tools, i))) last = i;
  }
  if (last < 0) return -1;
  for (let i = last + 1; i < blocks.length; i += 1) {
    const name = toolNameAt(blocks, tools, i);
    if (!name) continue;
    if (isFinishName(name) || REVIEW_TOOL_NAMES.has(name)) continue;
    return -1;
  }
  return last;
}
/** 收尾 / 复核 / 元描述开场：这类短文本即使落在 finish 边界，也不该当成第二份正文。 */
const META_TAIL_RE = new RegExp("^(?:#{1,3}\\s*(?:完成|已完成|交付完成|收尾)\\s*\\n+)?"
  + "(?:任务已(?:经)?(?:收尾|完成)|计划已(?:完整)?交付|决策建议已完整给出|"
  + "报告已交付|交付完成|验收项已全部通过|本轮已完成并交付|所有交付都已完成|"
  + "复核(?:结论(?:是|[:：])?|通过|未通过)|已(?:经)?在(?:回复)?正文(?:中)?(?:直接)?交付|已直接(?:在回复)?(?:正文)?交付)",);
function isMetaTail(text: unknown): boolean {
  const s = String(text ?? "").trim();
  return Boolean(s) && META_TAIL_RE.test(s);
}
/** 真正承载交付的结构：≥2 个标题 / 表格 / 代码围栏。 */
function isStructuredAnswer(text: unknown): boolean {
  const s = String(text ?? "").trim();
  if (!s) return false;
  const headings = (s.match(/(^|\n)\s{0,3}#{1,6}\s/g) ?? []).length;
  if (headings >= 2) return true;
  if (/(^|\n)\s*\|.*\|\s*(\n|$)/.test(s)) return true;
  return /(^|\n)\s*```/.test(s);
}
/**
 * 阶段性完整回答：非元描述、非结构化的足够长正文。
 * 模型先给出完整结论/回答、之后再调用记忆写入或收尾工具时，
 * 这段回答仍是 answer，不能因为后面还有工具而降级成 narration。
 * 结构化长文与草稿去重由 isSubstantiveText / pickSubstantiveAnswers 负责。
 */
const PHASE_ANSWER_MIN_CHARS = 300;
function isPhaseAnswerText(text: unknown): boolean {
  const s = String(text ?? "").trim();
  if (!s) return false;
  if (isMetaTail(s)) return false;
  if (isStructuredAnswer(s)) return false;
  return s.length >= PHASE_ANSWER_MIN_CHARS;
}
/**
 * 结构化长正文：模型常先写完整答案，再补一段 reasoning / 收尾，最后才 finish。
 * 这类正文离 finish 不近，但明显不是过程旁白；只看 finish 邻接会把整张表 / 整节方案
 * 收进过程折叠。这里用「长度 + 结构」兜底，短旁白仍归过程。
 */
function isSubstantiveText(text: unknown): boolean {
  const s = String(text ?? "").trim();
  if (!s) return false;
  // 只有元描述、没有交付结构的收尾稿不算「正文候选」；S1/S2 的「## 完成」复述走这里。
  if (isMetaTail(s) && !isStructuredAnswer(s)) return false;
  const hasTable = /(^|\n)\s*\|.*\|\s*(\n|$)/.test(s);
  const hasHeading = /(^|\n)\s{0,3}#{1,6}\s/.test(s);
  const hasFence = /(^|\n)\s*```/.test(s);
  if (hasTable && s.length >= 30) return true;
  if (hasHeading && s.length >= 180) return true;
  if (hasFence && s.length >= 500) return true;
  return s.length >= 600;
}
function textLen(text: unknown): number {
  return String(text ?? "").trim().length;
}
/**
 * 在一组相似草稿里挑最完整的一版做代表
 * （长度最大；长度相近时取更靠后的一版，通常是定稿）。
 */
function pickRichestSubstantive(blocks: Dict[], indices: number[]): number {
  let best = indices[0];
  let bestLen = textLen(blocks[best] ? blocks[best]["text"] : "");
  for (const i of indices) {
    const len = textLen(blocks[i] ? blocks[i]["text"] : "");
    if (len > bestLen * 1.05) {
      best = i;
      bestLen = len;
    } else if (len >= bestLen * 0.95 && i > best) {
      best = i;
      bestLen = len;
    }
  }
  return best;
}
// 同一轮多版草稿的合并阈值：实测同一份报告的反复重写相似度 ≥0.45，不同答案通常 <0.40。
const SUBSTANTIVE_DUP_THRESHOLD = 0.45;
function charBigrams(text: unknown): Map<string, number> {
  const t = String(text ?? "").replace(/\s+/g, "");
  const m = new Map<string, number>();
  for (let i = 0; i + 1 < t.length; i += 1) {
    const g = t.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}
/** a 有多大比例被 b 覆盖（字符 bigram 包含度）。 */
function coverage(a: Map<string, number>, b: Map<string, number>): number {
  let sizeA = 0;
  let inter = 0;
  for (const [g, c] of a) {
    sizeA += c;
    const cb = b.get(g);
    if (cb) inter += Math.min(c, cb);
  }
  return sizeA ? inter / sizeA : 0;
}
/**
 * 同一轮里最完整的一份交付：多个结构化长正文通常只是同一份报告的反复重写。
 * 先按相似度聚成同一份报告（草稿链），每组只保留最完整的一版
 * （长度最大；长度相近时取更靠后的一版，通常是定稿），其余作为过程稿收进折叠。
 * 相似度低的是不同答案，各自保留。
 *
 * 例外：finish 边界上的正文（finish 前紧邻同一步骤 + finish 之后收尾）
 * 才是本轮真正的交付，即使更早的旧稿更长也必须让位给边界正文。
 */
function pickSubstantiveAnswers(blocks: Dict[], indices: number[], boundary: Set<number>,): number[] {
  const grams = new Map<number, Map<string, number>>();
  for (const i of indices) grams.set(i, charBigrams(blocks[i] ? blocks[i]["text"] : ""));
  const parent = new Map<number, number>();
  for (const i of indices) parent.set(i, i);
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r) as number;
    while (parent.get(x) !== r) {
      const next = parent.get(x) as number;
      parent.set(x, r);
      x = next;
    }
    return r;
  };
  for (let ai = 0; ai < indices.length; ai += 1) {
    for (let bi = ai + 1; bi < indices.length; bi += 1) {
      const ia = indices[ai];
      const ib = indices[bi];
      const ga = grams.get(ia) as Map<string, number>;
      const gb = grams.get(ib) as Map<string, number>;
      const sim = Math.max(coverage(ga, gb), coverage(gb, ga));
      if (sim >= SUBSTANTIVE_DUP_THRESHOLD) {
        const ra = find(ia);
        const rb = find(ib);
        if (ra !== rb) parent.set(ra, rb);
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (const i of indices) {
    const r = find(i);
    const g = groups.get(r);
    if (g) g.push(i);
    else groups.set(r, [i]);
  }
  const keep: number[] = [];
  for (const members of groups.values()) {
    const finals = members.filter((i) => boundary.has(i));
    // 同一份交付在 finish 边界可能留下多段近似草稿/收尾：只保留最完整的一版，
    // 否则同一轮会出现两份几乎相同的正文（实测 S3 行重合 0.71 / S5 重复 4 个 H2）。
    if (finals.length) keep.push(pickRichestSubstantive(blocks, finals));
    else keep.push(pickRichestSubstantive(blocks, members));
  }
  return keep;
}
/** 没有终态 finish 时的旧位置规则：后面还有过程块就算旁白。 */
function positionalNarration(blocks: Dict[], tools: Dict[], index: number): boolean {
  const step = blocks[index] ? blocks[index]["step"] : undefined;
  for (let i = index + 1; i < blocks.length; i += 1) {
    const n = blocks[i];
    if (!n) continue;
    if (n["kind"] === "reasoning") return true;
    if (n["kind"] === "text") {
      // 同一轮内的多段文本仍视为答案；跨步骤说明是继续执行的旁白。
      if (step != null && n["step"] != null && String(n["step"]) !== String(step)) return true;
      continue;
    }
    if (n["kind"] !== "tool") continue;
    const t = tools[Number(n["i"])];
    if (!t) continue;
    const name = String(t["tool"] ?? "");
    if (name === "ask_user") return false;
    if (isFinishName(name)) continue;
    return true;
  }
  return false;
}
export function annotateBlockRoles(blocks: Dict[], tools: Dict[]): void {
  if (!Array.isArray(blocks) || !blocks.length) return;
  const finish = terminalFinishIndex(blocks, tools);
  const answer = new Set<number>();
  const boundary = new Set<number>();
  if (finish >= 0) {
    // finish 之后的文字属于这次交付的收尾 / 补充。
    for (let i = finish + 1; i < blocks.length; i += 1) {
      if (blocks[i] && blocks[i]["kind"] === "text") {
        answer.add(i);
        boundary.add(i);
      }
    }
    // finish 前紧邻、同一步骤的连续正文才是最终交付；中间隔了 reasoning 就停。
    const finishStep = blocks[finish] ? blocks[finish]["step"] : undefined;
    for (let i = finish - 1; i >= 0; i -= 1) {
      const b = blocks[i];
      if (!b || b["kind"] !== "text") break;
      if (finishStep != null && b["step"] != null && String(b["step"]) !== String(finishStep)) break;
      answer.add(i);
      boundary.add(i);
    }
  }
  // 结构化长正文即使被 reasoning 隔开，也可能是本轮交付；但同一轮的多版草稿只留最完整的一版。
  const substantive: number[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b && b["kind"] === "text" && isSubstantiveText(b["text"])) substantive.push(i);
  }
  const substantiveSet = new Set(substantive);
  if (substantive.length) {
    const keep = pickSubstantiveAnswers(blocks, substantive, boundary);
    for (const i of substantive) answer.delete(i);
    for (const i of keep) answer.add(i);
    // 已有完整交付时，finish 边界上的「任务已收尾 / 计划已完整交付 / 复核结论是」
    // 只是收尾说明，不再占一份正文（S1/S2/S4）。
    const kept = new Set(keep);
    for (const i of Array.from(answer)) {
      const b = blocks[i];
      if (!b || kept.has(i)) continue;
      if (isMetaTail(b["text"]) && !isSubstantiveText(b["text"])) answer.delete(i);
    }
  }
  // 阶段性完整回答：回答后又继续调用工具时，回答本身仍保持 answer。
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b && b["kind"] === "text" && !substantiveSet.has(i) && isPhaseAnswerText(b["text"])) answer.add(i);
  }
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (!b || b["kind"] !== "text") continue;
    let narration: boolean;
    if (answer.has(i)) {
      narration = false;
    } else if (finish >= 0 || substantiveSet.has(i)) {
      narration = true;
    } else {
      narration = positionalNarration(blocks, tools, i);
    }
    b["role"] = narration ? "narration" : "answer";
    b["rv"] = ROLE_RULE_VERSION;
  }
}
