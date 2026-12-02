/**
 * Computer Use · 页面动作（对齐 app/computer/actions.py）。
 *
 * 动作走 CDP 的 Input 域（真实鼠标/键盘事件），不是 JS 的 el.click()：
 *   · 游戏 / canvas / 自绘组件只认真实事件；
 *   · 框架的合成事件链（pointerdown → mousedown → click）也能被正常触发。
 *
 * 只有 <select> 例外：原生下拉是系统弹层，CDP 看不到也点不到，改成设置 value + change。
 */
import * as browser from "./browser.ts";
import * as snapshot from "./snapshot.ts";
import type { ElementInfo } from "./snapshot.ts";
import { CDPError } from "./cdp.ts";
import type { CDP } from "./cdp.ts";

type Dict = Record<string, unknown>;

/** 这些词出现在按钮/链接文字里 → 视为高风险动作，交给审批层每次询问。 */
export const HIGH_RISK_WORDS = [
  "支付", "付款", "购买", "下单", "转账", "汇款", "删除", "卸载",
  "格式化", "重置", "注销", "解绑", "提交", "确认支付", "提交订单",
  "pay", "purchase", "delete", "remove", "unsubscribe", "reset",
];

/** 按键 → [Windows 虚拟键码, code, 文本]。 */
export const KEYS: Record<string, [number, string, string]> = {
  Enter: [13, "Enter", "\r"],
  Tab: [9, "Tab", ""],
  Escape: [27, "Escape", ""],
  Backspace: [8, "Backspace", ""],
  Delete: [46, "Delete", ""],
  Space: [32, "Space", " "],
  ArrowUp: [38, "ArrowUp", ""],
  ArrowDown: [40, "ArrowDown", ""],
  ArrowLeft: [37, "ArrowLeft", ""],
  ArrowRight: [39, "ArrowRight", ""],
  Home: [36, "Home", ""],
  End: [35, "End", ""],
};

const ACTIONS = new Set(["click", "type", "press", "scroll", "hover"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function mouse(
  cdp: CDP, kind: string, x: number, y: number, extra: Dict = {},
): Promise<Dict> {
  return cdp.send(
    "Input.dispatchMouseEvent",
    { type: kind, x: Math.trunc(x), y: Math.trunc(y), ...extra },
    10,
  );
}

async function key(cdp: CDP, name: string): Promise<void> {
  const code = KEYS[name];
  if (!code) {
    throw new CDPError(`不支持的按键：${name}（可用：${Object.keys(KEYS).join("、")}）`);
  }
  const [vk, c, text] = code;
  await cdp.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown", windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk, code: c, key: name,
  }, 10);
  if (text) {
    await cdp.send("Input.dispatchKeyEvent", { type: "char", text }, 10);
  }
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp", windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk, code: c, key: name,
  }, 10);
}

function focusJs(ref: number, clear = false): string {
  return String.raw`
    (function (ref, clear) {
      var el = window.__gm && window.__gm.els[ref];
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (clear && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
        var proto = el.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return document.activeElement === el;
    })(${ref}, ${clear ? "true" : "false"})
    `;
}

/**
 * 动作风险：给审批层用。返回 [risk, 说明]，risk ∈ low / high / deny。
 *
 * 与 Python 版一致：拿不到元素信息时按 low 处理（不阻塞）。TS 侧不能同步
 * 调一次 CDP，所以优先读 snapshot 的最近一次缓存；没有缓存就放行。
 */
export function classify(
  action: unknown, ref: unknown, info?: ElementInfo | null,
): [string, string] {
  const act = String(action ?? "").toLowerCase();
  if (!ACTIONS.has(act)) return ["deny", `未知动作：${act}`];
  if (act === "scroll" || act === "hover") return ["low", ""];
  let target = info ?? null;
  if (!target && ref !== null && ref !== undefined && ref !== "") {
    try {
      target = snapshot.elementCached(ref);
    } catch {
      target = null;
    }
  }
  if (!target) return ["low", ""];
  if (target.pass && act === "type") return ["deny", "密码框禁止填写"];
  const text = String(target.name ?? "").toLowerCase();
  if ((act === "click" || act === "press")
    && HIGH_RISK_WORDS.some((w) => text.includes(w))) {
    return ["high", `目标「${String(target.name ?? "").slice(0, 24)}」看起来会提交订单 / 删除 / 支付`];
  }
  return ["low", ""];
}

/** 动作后的紧凑反馈：URL 变化 + 前几个元素（省掉一次 see 往返）。 */
async function brief(urlBefore: string): Promise<string> {
  const urlAfter = await browser.currentUrl();
  const moved = Boolean(urlBefore) && urlAfter !== urlBefore;
  if (moved) {
    try {
      await browser.waitLoaded(8);
    } catch {
      /* 加载失败不阻塞反馈 */
    }
  }
  const head = moved
    ? `页面已跳转 → ${urlAfter}`
    : `页面未跳转（${urlAfter || "?"}）`;
  try {
    const data = await snapshot.collect(0, 10);
    return `${head}\n\n${snapshot.render(data, 1400)}`;
  } catch (e) {
    return `${head}\n\n（快照获取失败：${errText(e)}）`;
  }
}

/** 执行一个动作，返回给模型看的文本。 */
export async function act(
  action: unknown, ref: unknown = null, value: unknown = "", clear = false,
): Promise<string> {
  const actName = String(action ?? "").toLowerCase();
  if (!ACTIONS.has(actName)) {
    return `❌ 不支持的动作：${String(action)}（可选 click / type / press / scroll / hover）`;
  }
  const cdp = await browser.conn();
  const before = await browser.currentUrl();
  try {
    if (actName === "click" || actName === "hover") {
      if (ref === null || ref === undefined || ref === "") {
        return `❌ ${actName} 需要 ref（先调用 computer_see 拿元素编号）`;
      }
      const info = await snapshot.element(ref);
      if (!info) {
        return `❌ 编号 ${String(ref)} 已失效（页面可能已跳转）。请重新 computer_see 取新编号。`;
      }
      if (info.disabled) {
        return `❌ [${String(ref)}]「${info.name}」是禁用状态，点不了。`;
      }
      if (actName === "hover") {
        await mouse(cdp, "mouseMoved", info.x, info.y);
        return `已悬停 [${String(ref)}]「${info.name}」。\n\n${await brief(before)}`;
      }
      if (info.tag === "select") {
        return `❌ [${String(ref)}] 是下拉框，click 无效。`
          + "请用 type 并给出 value（可选项见 computer_see 的 options）。";
      }
      await mouse(cdp, "mouseMoved", info.x, info.y);
      await mouse(cdp, "mousePressed", info.x, info.y, { button: "left", clickCount: 1 });
      await mouse(cdp, "mouseReleased", info.x, info.y, { button: "left", clickCount: 1 });
      return `已点击 [${String(ref)}]「${info.name}」。\n\n${await brief(before)}`;
    }

    if (actName === "type") {
      if (ref === null || ref === undefined || ref === "") return "❌ type 需要 ref";
      const info = await snapshot.element(ref);
      if (!info) return `❌ 编号 ${String(ref)} 已失效，请重新 computer_see。`;
      if (info.pass) return `❌ [${String(ref)}] 是密码框：按安全策略不读取、不填写。`;
      if (info.disabled) return `❌ [${String(ref)}] 是禁用状态，无法输入。`;
      if (info.tag === "select") {
        const options = info.options ?? [];
        const want = String(value);
        const hit = options.some((o) => String(o.v) === want || String(o.t) === want);
        if (!hit) {
          const avail = options.map((o) => `${o.t}（${o.v}）`).join(" / ");
          return `❌ 下拉框没有选项「${want}」。可用：${avail}`;
        }
        const expr = String.raw`
                  (function (ref, v) {
                    var el = window.__gm.els[ref];
                    el.value = v;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    return el.value;
                  })(${Math.trunc(Number(ref))}, ${JSON.stringify(want)})
                `;
        await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true });
        return `已选择 [${String(ref)}] → ${want}\n\n${await brief(before)}`;
      }
      const ok = await browser.evaluate(focusJs(Math.trunc(Number(ref)), clear));
      if (!ok) return `❌ 无法聚焦 [${String(ref)}]（可能被遮挡）。`;
      const text = String(value ?? "");
      await cdp.send("Input.insertText", { text }, 10);
      return `已在 [${String(ref)}]「${info.name}」输入 ${text.length} 个字符。\n\n${await brief(before)}`;
    }

    if (actName === "press") {
      if (ref !== null && ref !== undefined && ref !== "") {
        await browser.evaluate(focusJs(Math.trunc(Number(ref))));
      }
      const name = String(value || "Enter");
      await key(cdp, name);
      return `已按键 ${name}。\n\n${await brief(before)}`;
    }

    // scroll
    let dy = Math.trunc(Number(value) || 0);
    if (!dy) dy = 600;
    const vw = Math.trunc(Number(await browser.evaluate("innerWidth")) || 1280);
    const vh = Math.trunc(Number(await browser.evaluate("innerHeight")) || 800);
    await mouse(cdp, "mouseWheel", vw / 2, vh / 2, { deltaX: 0, deltaY: dy });
    await sleep(200);
    return `已向下滚动 ${dy} 像素。\n\n${await brief(before)}`;
  } catch (e) {
    if (e instanceof CDPError) return `❌ 操作失败：${e.message}`;
    throw e;
  }
}
