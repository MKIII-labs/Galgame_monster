/**
 * 前端逻辑审计回归（2026-12-20）：折叠头与收尾区共用同一份结束原因失败口径。
 * 浏览器脚本无模块导出，用 vm 在页面相同加载顺序下执行后断言。
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function makeContext(): Record<string, any> {
  const ctx: Record<string, any> = {
    console,
    document: {
      addEventListener() {},
      removeEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  return ctx;
}

function loadScript(ctx: Record<string, unknown>, rel: string): void {
  const file = new URL(`../../../web/${rel}`, import.meta.url);
  vm.runInContext(readFileSync(file, "utf8"), ctx as vm.Context);
}

test("chat-process.js：length / max_rounds / empty 等结束原因与收尾区口径一致", () => {
  const ctx = makeContext();
  loadScript(ctx, "chat-process.js");
  const run = (expr: string) => vm.runInContext(expr, ctx);
  for (const kind of ["length", "max_rounds", "empty"]) {
    expect(run(`END_FAIL_KINDS.includes(${JSON.stringify(kind)})`)).toBe(true);
    expect(run(`foldStatusText(${JSON.stringify(kind)}, true, false)`)).toBe("未完成");
  }
  expect(run('foldStatusText("network", true, false)')).toBe("已中断");
  expect(run('foldStatusText("billing", true, false)')).toBe("余额不足");
  expect(run('foldStatusText("stopped", true, false)')).toBe("已停止");
  expect(run('foldStatusText("paused", true, false)')).toBe("已停止");
  expect(run('foldStatusText("budget", true, false)')).toBe("已停止");
  expect(run('foldStatusText("done", false, false, true)')).toBe("已完成");
  expect(run('foldStatusText("", false, true)')).toBe("进行中");
  expect(run('foldStatusText("done", true, false)')).toBe("失败");
  expect(run("END_STOP_KINDS.includes('stopped') && END_STOP_KINDS.includes('budget')")).toBe(true);
});

test("chat-process.js：运行头优先挂真实过程折叠，不挂继承计划留下的 plan-only 占位卡", () => {
  const ctx = makeContext();
  loadScript(ctx, "chat-process.js");
  const run = (expr: string) => vm.runInContext(expr, ctx);
  const got = run(`(() => {
    const mk = (cls, connected) => ({
      isConnected: connected !== false,
      classList: { contains: (c) => cls.split(' ').includes(c) },
    });
    const plan = mk('process-fold plan-only');
    const f1 = mk('process-fold is-older');
    const f2 = mk('process-fold');
    const wrap = { querySelectorAll: () => [plan, f1, f2] };
    return [
      pickRunEnvelopeFold(wrap, { _flowWrap: null }) === f2,
      pickRunEnvelopeFold(wrap, { _flowWrap: f1 }) === f1,
      pickRunEnvelopeFold({ querySelectorAll: () => [plan] }, { _flowWrap: null }) === plan,
      pickRunEnvelopeFold({ querySelectorAll: () => [mk('process-fold', false), f1] },
        { _flowWrap: mk('process-fold', false) }) === f1,
    ];
  })()`);
  expect(got).toEqual([true, true, true, true]);
});

test("reader/state.js：默认缩放为 100%（actual），旧版存下的 width 缩放不沿用", () => {
  const store: Record<string, string> = {};
  const ctx: Record<string, any> = {
    console,
    localStorage: {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => { store[k] = String(v); },
    },
    document: {
      getElementById() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  loadScript(ctx, "common.js");
  loadScript(ctx, "reader/state.js");
  const RDR = ctx.RDReader;
  // Phase 4B2b 后状态由 createState 按分组创建，偏好挂在 RDR.prefs 上（旧的 RDR.state 单例已移除）
  const st = RDR.createState(null, "left");
  expect(st.rd.zoomMode).toBe("actual");
  expect(RDR.prefs.zoomMode).toBe("actual");
  expect(RDR.prefs.zoom).toBe(1);

  // 旧版本（无 v 字段）：保留字号 / 行距 / 左栏，缩放回到新默认 100%
  store["rd_prefs_v2"] = JSON.stringify({ fs: 20, lh: 2, left: false, zoomMode: "width", zoom: 0.8 });
  RDR.loadPrefs();
  expect(RDR.prefs.fs).toBe(20);
  expect(RDR.prefs.lh).toBe(2);
  expect(RDR.prefs.left).toBe(false);
  expect(RDR.prefs.zoomMode).toBe("actual");
  expect(RDR.prefs.zoom).toBe(1);

  // v3 起用户主动设置的缩放正常沿用
  store["rd_prefs_v2"] = JSON.stringify({ v: 3, fs: 16, zoomMode: "custom", zoom: 1.5 });
  RDR.loadPrefs();
  expect(RDR.prefs.zoomMode).toBe("custom");
  expect(RDR.prefs.zoom).toBe(1.5);

  // 保存后带上版本号
  RDR.savePrefs();
  expect(JSON.parse(store["rd_prefs_v2"]).v).toBe(3);
});
