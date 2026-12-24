/**
 * 跳转窗口上界（web/render.js 的 GM_RENDER.windowEnd）。
 * 浏览器脚本没有模块导出：这里注入一个 window 对象执行，直接测真实实现。
 */
import { describe, expect, test } from "bun:test";

async function loadWindowEnd(): Promise<(o: Record<string, unknown>) => number> {
  const src = await Bun.file(new URL("../../../web/render.js", import.meta.url)).text();
  const win: Record<string, unknown> = {};
  new Function("window", src)(win);
  const api = win.GM_RENDER as { windowEnd: (o: Record<string, unknown>) => number };
  return api.windowEnd;
}

describe("windowEnd", () => {
  test("普通首屏 / 非跳转：画到最新", async () => {
    const windowEnd = await loadWindowEnd();
    expect(windowEnd({ total: 100, start: 88, page: 12 })).toBe(100);
    expect(windowEnd({ total: 2185, start: 0, page: 30 })).toBe(2185);
  });

  test("跳转到很早的消息：只画目标附近一页", async () => {
    const windowEnd = await loadWindowEnd();
    expect(windowEnd({
      expanding: true, forceWindow: true, total: 2185, start: 100, page: 30,
    })).toBe(130);
  });

  test("跳转但剩余不足两页：直接画到最新", async () => {
    const windowEnd = await loadWindowEnd();
    expect(windowEnd({
      expanding: true, forceWindow: true, total: 100, start: 80, page: 30,
    })).toBe(100);
  });

  test("同会话重绘沿用已展开的 end；切会话重置为最新", async () => {
    const windowEnd = await loadWindowEnd();
    expect(windowEnd({ total: 2185, start: 100, prevEnd: 130, sameSid: true })).toBe(130);
    expect(windowEnd({ total: 2185, start: 100, prevEnd: 130, sameSid: false })).toBe(2185);
  });

  test("边界：start 越界 / end 超过 total 时收敛", async () => {
    const windowEnd = await loadWindowEnd();
    expect(windowEnd({ total: 10, start: 99, page: 5 })).toBe(10);
    expect(windowEnd({ total: 10, start: 5, prevEnd: 99, sameSid: true })).toBe(10);
  });

  test("上次窗口已到当时最新：新增消息自动纳入窗口（断流恢复 / 后台回填）", async () => {
    const windowEnd = await loadWindowEnd();
    // 断流恢复前只渲染了 1 条（user），恢复后服务端落库 assistant，total=2
    expect(windowEnd({ total: 2, start: 0, prevEnd: 1, prevTotal: 1, sameSid: true })).toBe(2);
    expect(windowEnd({ total: 101, start: 0, prevEnd: 100, prevTotal: 100, sameSid: true })).toBe(101);
  });

  test("跳转到旧消息后的分页窗口：后续新增消息不会突然拉大窗口", async () => {
    const windowEnd = await loadWindowEnd();
    expect(windowEnd({ total: 1001, start: 100, prevEnd: 130, prevTotal: 1000, sameSid: true })).toBe(130);
  });
});
