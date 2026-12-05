/**
 * 前端终端请求契约：clear / interrupt 必须带 session_id。
 *
 * 后端已经强制终端归属（api/ide.ts:termOwned），前端漏传会让中断按钮静默失效。
 * 这里直接加载浏览器脚本，用桩 api 捕获真实请求体，避免只测后端而漏掉契约。
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

type Call = { path: string; body: Record<string, unknown> };
type Ctx = {
  ideTermClear: (st: unknown) => void;
  ideTermInterrupt: (st: unknown) => void;
};

const src = readFileSync(resolve(import.meta.dir, "../../../web/ide-term.js"), "utf8");

function load(): { ctx: Ctx; calls: Call[] } {
  const calls: Call[] = [];
  const sandbox: Record<string, unknown> = {
    api: (path: string, body: Record<string, unknown>) => {
      calls.push({ path, body });
      return Promise.resolve({ ok: true });
    },
    $: () => null,
    document: { addEventListener() {}, removeEventListener() {}, documentElement: {} },
    window: {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return { ctx: sandbox as unknown as Ctx, calls };
}

test("终端清屏请求携带 session_id", () => {
  const { ctx, calls } = load();
  ctx.ideTermClear({ tid: "t_1", sid: "s_1", term: { clear() {} } });
  expect(calls).toHaveLength(1);
  expect(calls[0].path).toBe("/api/ide/term/clear");
  expect(calls[0].body).toEqual({ tid: "t_1", session_id: "s_1" });
});

test("终端中断请求携带 session_id", () => {
  const { ctx, calls } = load();
  ctx.ideTermInterrupt({ tid: "t_2", sid: "s_2" });
  expect(calls).toHaveLength(1);
  expect(calls[0].path).toBe("/api/ide/term/interrupt");
  expect(calls[0].body).toEqual({ tid: "t_2", session_id: "s_2" });
});
