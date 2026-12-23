/**
 * Computer Use · 对外入口（工具面）。
 *
 * 工具面只暴露 6 个，不按「每个动作一个工具」铺开：
 *   computer_open / computer_see / computer_act / computer_read / computer_shot
 *   computer_windows（桌面窗口）
 *
 * 分层：
 *   policy   → 能不能去（域名 / 敏感站点 / 自身界面）
 *   browser  → 有没有浏览器、当前在哪一页
 *   snapshot → 看到什么（结构化优先）
 *   actions  → 做什么（真实输入事件）
 *   trace    → 做过什么（可回放）
 */
import { loadConfig } from "../config.ts";
import { describeShot } from "../vision.ts";
import * as actions from "./actions.ts";
import * as browser from "./browser.ts";
import * as desktop from "./desktop.ts";
import * as policy from "./policy.ts";
import * as shots from "./shots.ts";
import * as snapshot from "./snapshot.ts";
import * as trace from "./trace.ts";
import { isDict } from "@gm/shared/util";
type Dict = Record<string, unknown>;
export const TOOLS = ["computer_open", "computer_see", "computer_act", "computer_read", "computer_shot",
  "computer_windows", "computer_resize", "computer_tabs", ];
/** 目标 → 上次自动截图时间（防抖，避免每一步都花 1600 token）。 */
const lastShot = new Map<string, number>();
const AUTO_SHOT_GAP = 30.0;
let configProvider: (() => Dict) | null = null;
/** 测试可注入配置读取。 */
export function setConfigProvider(fn: (() => Dict) | null): void {
  configProvider = fn;
}
/** 清空自动截图防抖（测试用）。 */
export function resetAutoShot(): void {
  lastShot.clear();
}
function cfg(): Dict {
  try {
    return (configProvider ?? loadConfig)() ?? {};
  } catch {
    return {};
  }
}
function autoShotEnabled(): boolean {
  return Boolean(cfg()["computer_auto_shot"] ?? true);
}
/** 结构化信息是否不够用：没有可交互元素，或画布占了小半屏。纯函数，便于测试。 */
export function poorBrowserStructure(data: unknown): boolean {
  const d = isDict(data) ? data : {};
  if (!Math.trunc(Number(d["count"]) || 0)) return true;
  const vw = Math.trunc(Number(d["vw"]) || 0);
  const vh = Math.trunc(Number(d["vh"]) || 0);
  let area = 0;
  const canvases = Array.isArray(d["canvases"]) ? d["canvases"] : [];
  for (const c of canvases) {
    if (!isDict(c)) continue;
    area += Math.trunc(Number(c["w"]) || 0) * Math.trunc(Number(c["h"]) || 0);
  }
  return Boolean(vw && vh && area / (vw * vh) > 0.4);
}
export function poorDesktopStructure(data: unknown): boolean {
  const d = isDict(data) ? data : {};
  return !Math.trunc(Number(d["count"]) || 0);
}
/** 结构不足时补一张截图（带冷却）。返回要追加的文本或空串。 */
export async function maybeAutoShot(key: string, poor: boolean, shooter: () => string | Promise<string>,): Promise<string> {
  if (!poor || !autoShotEnabled()) return "";
  const now = Date.now() / 1000;
  if (now - Number(lastShot.get(key) ?? 0) < AUTO_SHOT_GAP) return "";
  lastShot.set(key, now);
  let desc = "";
  try {
    desc = await shooter();
  } catch (e) {
    return `\n\n（自动截图失败：${e instanceof Error ? e.message : String(e)}）`;
  }
  if (!desc) return "";
  return "\n\n【结构化信息不足，已自动截图】\n" + desc;
}
export function enabled(): boolean {
  return Boolean(cfg()["computer_enabled"]);
}
/** 动作后如果跳到了未授权站点，立刻停止并说明该怎么申请。 */
async function guardAfter(_urlBefore: string): Promise<string> {
  const url = await browser.currentUrl();
  if (!url) return "";
  const [decision, why] = policy.check(url, null, Boolean(cfg()["computer_browser_unrestricted"]),);
  if (decision === "allow") return "";
  if (decision === "deny") {
    return `\n\n🛑 当前页被安全策略拒绝：${why}。不要再尝试操作这个页面。`;
  }
  return `\n\n⚠️ 当前页 ${url.slice(0, 120)} 未授权：${why}。`
    + "要操作它，请调用 computer_open 让用户确认。";
}
// ============================================================
// 工具实现
// ============================================================
async function openUrl(url: string, sandbox: string | null = null): Promise<string> {
  // 「无限制」开关：不再要求站点白名单；内置禁区 / 设置里的禁止站点 / 自身界面仍拒绝
  const skip = Boolean(cfg()["computer_browser_unrestricted"]);
  const [decision, why] = policy.check(url, sandbox, skip);
  if (decision === "deny") return "❌ " + why;
  if (decision === "ask") {
    return `❌ 站点未授权：${why}。\n`
      + "请调用 computer_open 让我先确认（或由用户在「设置 → 工具与扩展 → 电脑操作 → 桌面 → 允许操作的桌面程序」里加白名单）。";
  }
  let final = "";
  let title = "";
  try {
    await browser.ensure();
    [final, title] = await browser.navigate(url);
  } catch (e) {
    return `❌ 打开失败：${e instanceof Error ? e.message : String(e)}`;
  }
  trace.add("computer_open", { url }, "ok", "", final);
  let text = "";
  let data: snapshot.SnapData | null = null;
  try {
    data = await snapshot.collect(0, 30);
    text = snapshot.render(data, Number(cfg()["computer_snapshot_chars"]) || 4000);
  } catch (e) {
    text = `（快照获取失败：${e instanceof Error ? e.message : String(e)}）`;
  }
  const tail = await maybeAutoShot("browser", poorBrowserStructure(data), () => shot(sandbox),);
  return `已打开：${title || "(无标题)"}（${final}）\n\n${text}${tail}`;
}
interface SeeOptions {
  start?: unknown;
  limit?: unknown;
  sandbox?: string | null;
}
export async function see(opts: SeeOptions = {}): Promise<string> {
  const start = Math.trunc(Number(opts.start) || 0);
  const limit = Math.trunc(Number(opts.limit) || 30);
  let data: snapshot.SnapData | null = null;
  try {
    await browser.ensure();
    data = await snapshot.collect(start, limit);
  } catch (e) {
    return `❌ 获取快照失败：${e instanceof Error ? e.message : String(e)}`;
  }
  const text = snapshot.render(data, Number(cfg()["computer_snapshot_chars"]) || 4000);
  return text + await maybeAutoShot("browser", poorBrowserStructure(data), () => shot(opts.sandbox ?? null),);
}
export async function act(action: unknown, ref: unknown = null, value: unknown = "", clear = false,): Promise<string> {
  try {
    await browser.ensure();
  } catch (e) {
    return `❌ 浏览器不可用：${e instanceof Error ? e.message : String(e)}`;
  }
  const before = await browser.currentUrl();
  const text = await actions.act(action, ref, value, clear);
  trace.add("computer_act", { action, ref, value }, text, before, await browser.currentUrl(),);
  return text + await guardAfter(before);
}
export async function read(kind: unknown = "console", ref: unknown = null): Promise<string> {
  const name = String(kind || "console").toLowerCase();
  if (name === "trace") return trace.recent(12);
  try {
    await browser.ensure();
  } catch (e) {
    return `❌ 浏览器不可用：${e instanceof Error ? e.message : String(e)}`;
  }
  if (name === "url") return (await browser.currentUrl()) || "（当前没有页面）";
  if (name === "value") {
    if (ref === null || ref === undefined || ref === "") return "❌ value 需要 ref（元素编号）";
    try {
      const expr = `(function(){var el=window.__gm&&window.__gm.els[${Math.trunc(Number(ref))}];`
        + "return el?String(el.value===undefined?'':el.value):null;})()";
      const v = await browser.evaluate(expr);
      if (v === null || v === undefined || v === "") return "（空）";
      return `值：${String(v).slice(0, 500)}`;
    } catch (e) {
      return `❌ 读取失败：${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (name === "console") return await consoleText();
  if (name === "network") return await networkText();
  return `❌ 不支持的 kind：${name}（可选 console / network / url / value / trace）`;
}
async function consoleText(): Promise<string> {
  const c = await browser.conn();
  const lines: string[] = [];
  for (const ev of c.events("Runtime.consoleAPICalled", 20)) {
    const kind = String(ev["type"] || "log");
    const parts: string[] = [];
    const args = Array.isArray(ev["args"]) ? ev["args"] : [];
    for (const a of args) {
      if (!isDict(a)) {
        parts.push(String(a ?? ""));
        continue;
      }
      const value = a["value"];
      parts.push(value !== null && value !== undefined
        ? String(value)
        : String(a["description"] ?? a["type"] ?? ""));
    }
    lines.push(`[${kind}] ${parts.join(" ").slice(0, 300)}`);
  }
  for (const ev of c.events("Runtime.exceptionThrown", 8)) {
    const d = isDict(ev["exceptionDetails"]) ? ev["exceptionDetails"] : {};
    const exception = isDict(d["exception"]) ? d["exception"] : {};
    const desc = String(exception["description"] ?? d["text"] ?? "");
    const url = String(d["url"] ?? "");
    const where = ` @ ${url.split("/").pop() ?? ""}:${String(d["lineNumber"] ?? "")}`;
    lines.push(`[error] ${desc.slice(0, 300)}${url ? where : ""}`);
  }
  for (const ev of c.events("Log.entryAdded", 20)) {
    const e = isDict(ev["entry"]) ? ev["entry"] : {};
    if (e["level"] !== "error" && e["level"] !== "warning") continue;
    const url = String(e["url"] ?? "");
    const where = url
      ? `@${url.split("/").pop() ?? ""}:${String(e["lineNumber"] ?? "")}`
      : "";
    lines.push(`[${String(e["level"])}] ${String(e["text"] ?? "").slice(0, 240)} ${where}`);
  }
  if (!lines.length) return "控制台没有错误或警告。";
  return "最近的控制台输出（最多 20 条）：\n" + lines.slice(-20).join("\n");
}
async function networkText(): Promise<string> {
  const c = await browser.conn();
  const reqs = c.events("Network.requestWillBeSent", 40);
  const resps = c.events("Network.responseReceived", 40);
  const status = new Map<unknown, string>();
  for (const ev of resps) {
    const r = isDict(ev["response"]) ? ev["response"] : {};
    status.set(ev["requestId"], `${String(r["status"])} ${String(r["mimeType"] ?? "")}`);
  }
  const lines: string[] = [];
  for (const ev of reqs.slice(-25)) {
    const req = isDict(ev["request"]) ? ev["request"] : {};
    const rid = ev["requestId"];
    lines.push(
      `${String(req["method"] || "GET")} ${String(req["url"] ?? "").slice(0, 160)}`
      + ` → ${status.get(rid) ?? "（无响应）"}`,
    );
  }
  if (!lines.length) return "没有捕获到网络请求（Network 域在页面加载后才开启，可刷新页面试试）。";
  return "最近的请求（最多 25 条）：\n" + lines.join("\n");
}
export async function shot(sandbox: string | null = null): Promise<string> {
  let b64 = "";
  try {
    await browser.ensure();
    b64 = await browser.capturePng();
  } catch (e) {
    return `❌ 截图失败：${e instanceof Error ? e.message : String(e)}`
      + "。页面可能在后台或被遮挡，截图拿不到新帧；改用 computer_see 获取结构化快照。";
  }
  if (!b64) {
    return "❌ 截图失败：浏览器没有返回图像。"
      + "页面可能在后台或被遮挡；改用 computer_see 获取结构化快照。";
  }
  const desc = await describeShot(b64);
  const rel = shots.savePng(b64, sandbox, "page");
  trace.add("computer_shot", {}, "ok", await browser.currentUrl(), await browser.currentUrl());
  const pic = rel ? `\n![实机截图](${rel})` : "";
  return `【截图（${Math.floor(b64.length / 1024)} KB）】${pic}\n${desc}`;
}
// ============================================================
// 统一分发
// ============================================================
async function desktopDispatch(name: string, target: string, args: Dict, sandbox: string | null,): Promise<string> {
  if (name === "computer_windows") {
    try {
      return await desktop.listWindows();
    } catch (e) {
      return `❌ 列出桌面窗口失败：${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (name === "computer_see") {
    const text = await desktop.snapshot(target, args["start"] as number, args["limit"] as number);
    const data = desktop.lastSnapshot(target);
    // 快照本身失败（窗口不存在 / 缺依赖）时不再补截图，否则同一句错误会重复两遍
    if (!data || text.startsWith("❌") || text.startsWith("⚠️")) return text;
    return text + await maybeAutoShot(target, poorDesktopStructure(data), () => desktop.shot(target, String(sandbox ?? "")),
    );
  }
  if (name === "computer_act") {
    const before = desktop.windowTitle(target);
    const text = await desktop.act(target, args["action"], args["ref"], String(args["value"] ?? ""), Boolean(args["clear"]),
      args["x"], args["y"],);
    trace.add("computer_act", {
        target, action: args["action"], ref: args["ref"], x: args["x"], y: args["y"], value: args["value"],
      }, text, before, desktop.windowTitle(target),);
    return text;
  }
  if (name === "computer_read") {
    const kind = String(args["kind"] ?? "console").toLowerCase();
    if (kind === "window") return await desktop.readWindow(target);
    if (kind === "value") return await desktop.readValue(target, args["ref"]);
    if (kind === "trace") return trace.recent(12);
    return `❌ 桌面窗口只支持 kind=window / value / trace（当前：${kind}）`;
  }
  if (name === "computer_shot") return await desktop.shot(target, String(sandbox ?? ""));
  return `❌ 桌面窗口不支持这个工具：${name}`;
}
/** 设置 / 清除视口（响应式、桌面布局验证前先调用）。 */
export async function resize(args: unknown = null): Promise<string> {
  const a = isDict(args) ? args : {};
  try {
    if (a["reset"]) {
      await browser.clearViewport();
      return "已恢复视口：跟随受控窗口实际尺寸。";
    }
    if (a["width"] === undefined || a["width"] === null || a["height"] === undefined || a["height"] === null) {
      return "❌ 需要 width 和 height（或 reset=true 恢复实际尺寸）";
    }
    const v = await browser.setViewport({
      width: a["width"], height: a["height"], dpr: a["device_scale_factor"], mobile: a["mobile"],
    });
    return `视口已设为 ${v.width}×${v.height}（DPR ${v.dpr}${v.mobile ? " · 移动端" : ""}）`
      + `· 实际 ${v.actualWidth}×${v.actualHeight}`;
  } catch (e) {
    return `❌ 设置视口失败：${e instanceof Error ? e.message : String(e)}`;
  }
}
/** 标签页管理（list / new / select / close）。 */
async function tabsOp(action: unknown, args: unknown = null, sandbox: string | null = null,): Promise<string> {
  const a = isDict(args) ? args : {};
  const op = String(action || "list").toLowerCase();
  try {
    if (op === "list") {
      const list = await browser.tabsList();
      if (!list.length) return "受控浏览器还没有打开页面；先 computer_open。";
      return list.map((t, i) => `${i + 1}. ${t.active ? "▶ " : "  "}${t.title || "(无标题)"}`
        + ` · ${t.url} · id=${t.id}`).join("\n");
    }
    if (op === "new") {
      const url = String(a["url"] ?? "").trim();
      // 新建标签同样走 URL 策略（computer_open 之外的第二入口，此前会绕过策略与审批）
      const skip = Boolean(cfg()["computer_browser_unrestricted"]);
      const [decision, why] = policy.check(url, sandbox, skip);
      if (decision === "deny") return "❌ " + why;
      if (decision === "ask") {
        return `❌ 站点未授权：${why}。\n请调用 computer_open 让我先确认。`;
      }
      const t = await browser.tabNew(url);
      trace.add("computer_tabs", { action: "new", url }, "ok", "", t.url);
      return `已新建标签页：${t.title || "(无标题)"} · ${t.url}`;
    }
    if (op === "select") {
      const t = await browser.tabSelect(a["id"] ?? a["index"]);
      return `已切换标签页：${t.title || "(无标题)"} · ${t.url}`;
    }
    if (op === "close") {
      await browser.tabClose(a["id"] ?? a["index"]);
      return "已关闭标签页。";
    }
    return "❌ action 可选 list / new / select / close";
  } catch (e) {
    return `❌ 标签页操作失败：${e instanceof Error ? e.message : String(e)}`;
  }
}
export async function dispatch(name: string, args: unknown = null, sandbox: string | null = null,): Promise<string> {
  const a = isDict(args) ? args : {};
  const target = String(a["target"] ?? "").trim();
  const win = target.startsWith("w");          // w1 / w2 …：桌面窗口编号
  if (name === "computer_windows" || win) return await desktopDispatch(name, target, a, sandbox);
  if (!enabled()) return "⚠️ Computer Use 未开启。请在「设置 → 工具与扩展 → 电脑操作」打开后再试。";
  try {
    if (name === "computer_open") return await openUrl(String(a["url"] ?? "").trim(), sandbox);
    if (name === "computer_see") {
      return await see({ start: a["start"], limit: a["limit"], sandbox });
    }
    if (name === "computer_act") return await act(a["action"], a["ref"], a["value"] ?? "", Boolean(a["clear"]));
    if (name === "computer_read") return await read(a["kind"] ?? "console", a["ref"]);
    if (name === "computer_shot") return await shot(sandbox);
    if (name === "computer_resize") return await resize(a);
    if (name === "computer_tabs") return await tabsOp(a["action"], a, sandbox);
  } catch (e) {
    return `❌ Computer Use 出错：${e instanceof Error ? e.message : String(e)}`;
  }
  return `❌ 未知的 Computer 工具：${name}`;
}
/**
 * 审批前的预判：返回 [decision, reason, host]。
 *
 * unrestricted（完全放权）：站点白名单 / 高危动作不再询问，但内置金融禁区、
 * 设置里的禁止站点、本项目界面仍然拒绝（见 policy.check）。
 */
export function judge(name: string, args: unknown = null, sandbox: unknown = null, unrestricted = false,
): [string, string, string] {
  const a = isDict(args) ? args : {};
  const target = String(a["target"] ?? "").trim();
  if (name === "computer_windows" || target.startsWith("w")) {
    const [decision, why] = desktop.judge(name, a, unrestricted);
    return [decision, why, ""];
  }
  if (!enabled()) return ["deny", "Computer Use 未开启", ""];
  if (name === "computer_resize") return ["allow", "", ""];
  if (name === "computer_tabs") {
    if (String(a["action"] ?? "list").toLowerCase() !== "new") return ["allow", "", ""];
    const url = String(a["url"] ?? "").trim();
    const skip = Boolean(unrestricted) || Boolean(cfg()["computer_browser_unrestricted"]);
    const [decision, why] = policy.check(url, sandbox, skip);
    return [decision, why, policy.hostOf(url)];
  }
  if (name === "computer_open") {
    const url = String(a["url"] ?? "").trim();
    const skip = Boolean(unrestricted) || Boolean(cfg()["computer_browser_unrestricted"]);
    const [decision, why] = policy.check(url, sandbox, skip);
    return [decision, why, policy.hostOf(url)];
  }
  if (name === "computer_act") {
    const [risk, why] = actions.classify(a["action"], a["ref"]);
    if (risk === "deny") return ["deny", why, ""];
    if (risk === "high" && !unrestricted) return ["ask", why, ""];
    return ["allow", "", ""];
  }
  return ["allow", "", ""];
}
