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

export const ROLE_RULE_VERSION = 3;

const FINISH_TOOL_NAMES = new Set([
  "finish", "done", "complete", "finished",
  "task_done", "task_complete", "finish_task", "agent_finish",
]);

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

/**
 * 结构化长正文：模型常先写完整答案，再补一段 reasoning / 收尾，最后才 finish。
 * 这类正文离 finish 不近，但明显不是过程旁白；只看 finish 邻接会把整张表 / 整节方案
 * 收进过程折叠。这里用「长度 + 结构」兜底，短旁白仍归过程。
 */
function isSubstantiveText(text: unknown): boolean {
  const s = String(text ?? "").trim();
  if (!s) return false;
  const hasTable = /(^|\n)\s*\|.*\|\s*(\n|$)/.test(s);
  const hasHeading = /(^|\n)\s{0,3}#{1,6}\s/.test(s);
  const hasFence = /(^|\n)\s*```/.test(s);
  if (hasTable && s.length >= 30) return true;
  if (hasHeading && s.length >= 180) return true;
  if (hasFence && s.length >= 500) return true;
  return s.length >= 600;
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
      if (step != null && n["step"] != null && String(n["step"]) !== String(step)) {
        return true;
      }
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
  if (finish >= 0) {
    // finish 之后的文字属于这次交付的收尾 / 补充。
    for (let i = finish + 1; i < blocks.length; i += 1) {
      if (blocks[i] && blocks[i]["kind"] === "text") answer.add(i);
    }
    // finish 前紧邻、同一步骤的连续正文才是最终交付；中间隔了 reasoning 就停。
    const finishStep = blocks[finish] ? blocks[finish]["step"] : undefined;
    for (let i = finish - 1; i >= 0; i -= 1) {
      const b = blocks[i];
      if (!b || b["kind"] !== "text") break;
      if (finishStep != null && b["step"] != null
          && String(b["step"]) !== String(finishStep)) break;
      answer.add(i);
    }
    // 结构化长正文即使被 reasoning 隔开，也属于本轮交付，不应收进过程折叠。
    for (let i = 0; i < finish; i += 1) {
      const b = blocks[i];
      if (b && b["kind"] === "text" && isSubstantiveText(b["text"])) answer.add(i);
    }
  }
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (!b || b["kind"] !== "text") continue;
    const narration = finish >= 0 ? !answer.has(i) : positionalNarration(blocks, tools, i);
    b["role"] = narration ? "narration" : "answer";
    b["rv"] = ROLE_RULE_VERSION;
  }
}
