/**
 * 前端上报的「当前界面」→ 一行动态上下文。
 *
 * 纯函数、不读磁盘：只接受大厅 / 股市的白名单字段，防止把用户文本注入系统提示。
 */
type Dict = Record<string, unknown>;

/** 只保留 ASCII 字母数字与 _ - . :，防止把用户文本注入系统提示。 */
function safeToken(v: unknown, n = 40): string {
  const s = String(v ?? "");
  let out = "";
  for (const ch of s) {
    if (ch.charCodeAt(0) >= 128) continue;
    if (/[A-Za-z0-9_.:-]/.test(ch)) out += ch;
    if (out.length >= n) break;
  }
  return out;
}

/** 把前端上报的当前界面压成一行动态上下文（对齐 prompt_assembly.ui_context_line）。 */
export function uiContextLine(raw: unknown, hall = true): string {
  if (!hall || !raw || typeof raw !== "object" || Array.isArray(raw)) return "";
  const data = raw as Dict;
  if (String(data["mode"] ?? "") !== "hall") return "";
  if (safeToken(data["module"], 24) !== "stock") return "";
  const parts = ["【当前界面】功能大厅 → 模拟股市"];
  const gid = safeToken(data["game_id"], 32);
  const cursor = safeToken(data["cursor_date"], 10);
  const symbol = safeToken(data["symbol"], 12);
  if (gid) parts.push("对局 " + gid);
  if (cursor) parts.push("模拟日 " + cursor);
  if (symbol) parts.push("正在看 " + symbol);
  return parts.join("；")
    + "。回答该模块问题时优先调用模拟股市相关能力；不要反问用户「你在哪一局 / 哪个标的」，"
    + "除非上下文里确实没有这些信息。";
}
