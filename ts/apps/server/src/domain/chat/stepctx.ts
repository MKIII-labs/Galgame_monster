/** 步骤上下文里的「等用户拍板」判定：对齐 app/stepctx.py 的 _pending_decision。 */

const DECISION_ASK_RE =
  /要不要|是否需要|是否|需要我|要我|你想|你希望|你倾向|选哪|哪个|哪种|哪一套|可以吗|行吗|确认一下/;
const DECISION_CONTINUE_HINT = ["继续", "下一步", "接着"];
const DECISION_SECTION_RE =
  /需要你(?:决定|确认|拍板|选择)|等你(?:确认|决定|拍板|选择)|请你(?:决定|确认|拍板|选择)|你来(?:决定|定|选|拍板)|由你(?:决定|定|选)|按你的来|选一个|三选一|二选一/;
const HANDOFF_RE = /你直接说|按你的来|你来定|你拍板|等你(?:确认|决定|拍板)/;
const DECISION_CHOICE_RE = /(?:^|\n)\s*\d+[.、]\s|备选|选项|方案\s*[A-Za-z1-9]/m;

/** 结尾是否是「等你拍板」的决策问句。 */
export function pendingDecision(text: unknown, width = 160): boolean {
  const lines = String(text ?? "")
    .split(/\r\n|\r|\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!lines.length) return false;
  const tail = lines[lines.length - 1];
  if (tail.length <= width && /[?？]\s*$/.test(tail)) {
    if (DECISION_CONTINUE_HINT.some((k) => tail.includes(k))) return false;
    if (DECISION_ASK_RE.test(tail)) return true;
    if (tail.includes("还是") && /选|哪个|用|方案|版本/.test(tail)) return true;
  }
  let block = lines.slice(-10).join("\n");
  if (block.length > 1000) block = block.slice(-1000);
  if (!(DECISION_SECTION_RE.test(block) || HANDOFF_RE.test(block))) return false;
  const hasQuestion = /[?？]/.test(block);
  const hasChoices = DECISION_CHOICE_RE.test(block);
  return hasQuestion || hasChoices;
}
