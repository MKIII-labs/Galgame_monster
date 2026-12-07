/**
 * 服务端 block 语义：给 text block 标注 narration / answer。
 *
 * 前端优先读 role，缺失时才回退到位置规则；这里用 step 边界把
 * “纠偏 / 审批 / 重试产生的纯文本轮次”也正确归到过程旁白。
 */
type Dict = Record<string, unknown>;

const FINISH_TOOL_NAMES = new Set([
  "finish", "done", "complete", "finished",
  "task_done", "task_complete", "finish_task", "agent_finish",
]);

export function annotateBlockRoles(blocks: Dict[], tools: Dict[]): void {
  if (!Array.isArray(blocks) || !blocks.length) return;
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (!b || b["kind"] !== "text") continue;
    const step = b["step"];
    let narration = false;
    for (let j = i + 1; j < blocks.length; j += 1) {
      const n = blocks[j];
      if (!n) continue;
      if (n["kind"] === "reasoning") { narration = true; break; }
      if (n["kind"] === "text") {
        // 同一轮内的多段文本仍视为答案；跨步骤说明是继续执行的旁白。
        if (step != null && n["step"] != null && String(n["step"]) !== String(step)) {
          narration = true;
          break;
        }
        continue;
      }
      if (n["kind"] !== "tool") continue;
      const t = tools[Number(n["i"])];
      if (!t) continue;
      const name = String(t["tool"] ?? "");
      if (name === "ask_user") break;
      if (FINISH_TOOL_NAMES.has(name)) continue;
      narration = true;
      break;
    }
    b["role"] = narration ? "narration" : "answer";
  }
}
