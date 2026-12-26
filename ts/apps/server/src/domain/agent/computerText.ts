/** Computer Use 的动作摘要（审批卡与工具卡共用）。 */
import { isDict } from "@gm/shared/util";
type Dict = Record<string, unknown>;

export function computerCallText(name: string, argsIn: unknown): string {
  const args: Dict = isDict(argsIn) ? argsIn : {};
  if (name === "computer_open") return "打开网页：" + (args["url"] || "（未指定）");
  if (name === "computer_see") return "查看页面元素";
  if (name === "computer_act") {
    const act = args["action"] || "?";
    const ref = args["ref"];
    const val = args["value"];
    let pos = "";
    if (args["x"] !== null && args["x"] !== undefined && args["y"] !== null && args["y"] !== undefined) {
      pos = ` (${args["x"]},${args["y"]})`;
    }
    let tail = "";
    if (act === "type") tail = ` 输入 ${String(val ?? "").length} 字`;
    else if (act === "press") tail = " 按键 " + (val || "Enter");
    else if (act === "scroll") tail = " " + (val || 600) + " 像素";
    return `操作页面：${act}${ref ? ` [${ref}]` : ""}${pos}${tail}`;
  }
  if (name === "computer_read") return "读取页面：" + (args["kind"] || "console");
  if (name === "computer_shot") return "截图并让视觉模型描述当前页面";
  if (name === "computer_windows") return "列出可操作的桌面窗口";
  if (name === "computer_resize") {
    if (args["reset"]) return "恢复浏览器视口";
    return `设置浏览器视口：${args["width"] ?? "?"}×${args["height"] ?? "?"}`;
  }
  if (name === "computer_tabs") return "浏览器标签页：" + (args["action"] || "list");
  return name;
}
