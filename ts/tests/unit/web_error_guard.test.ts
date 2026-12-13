/**
 * 全局错误兜底（web/error-guard.js）：同一异常可能从 click / keydown /
 * unhandledrejection 三个入口各上报一次，栈不同但文案相同，必须只留一张卡。
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

interface FakeEl {
  id: string;
  tagName: string;
  style: Record<string, string>;
  children: FakeEl[];
  textContent: string;
  parentElement: FakeEl | null;
  appendChild(c: FakeEl): FakeEl;
  remove(): void;
  setAttribute(k: string, v: string): void;
  onclick: (() => void) | null;
}

function loadGuard(): { report: (err: unknown, ctx: string) => void; cards: () => FakeEl[] } {
  const byId = new Map<string, FakeEl>();
  const body = makeEl("body");
  const find = (id: string): FakeEl | null => {
    const walk = (e: FakeEl): FakeEl | null => {
      if (e.id === id) return e;
      for (const c of e.children) {
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return byId.get(id) ?? walk(body);
  };
  const doc = {
    body,
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => find(id),
  };
  const win: Record<string, unknown> = { addEventListener: () => {} };
  const src = readFileSync(new URL("../../../web/error-guard.js", import.meta.url), "utf8");
  new Function("window", "document", src)(win, doc);
  const guard = win.gmErrorGuard as { report: (err: unknown, ctx: string) => void };
  return {
    report: (err, ctx) => guard.report(err, ctx),
    cards: () => (find("gm-error-guard")?.children ?? []) as FakeEl[],
  };
}

function makeEl(tag: string): FakeEl {
  const el: FakeEl = {
    id: "",
    tagName: tag,
    style: {},
    children: [],
    textContent: "",
    parentElement: null,
    onclick: null,
    appendChild(c: FakeEl) {
      el.children.push(c);
      c.parentElement = el;
      return c;
    },
    remove() {
      const p = el.parentElement;
      if (p) p.children = p.children.filter((x) => x !== el);
    },
    setAttribute() {},
  };
  return el;
}

describe("error-guard 错误卡去重", () => {
  test("同一文案重复上报只保留一张卡", () => {
    const g = loadGuard();
    g.report(new Error("Cannot read properties of null (reading 'length')"), "动作失败");
    g.report(new Error("Cannot read properties of null (reading 'length')"), "动作失败");
    g.report(new Error("Cannot read properties of null (reading 'length')"), "动作失败");
    expect(g.cards().length).toBe(1);
  });

  test("不同异常各自成卡，最多 3 张", () => {
    const g = loadGuard();
    g.report(new Error("boom-a"), "动作失败");
    g.report(new Error("boom-b"), "动作失败");
    g.report(new Error("boom-c"), "动作失败");
    g.report(new Error("boom-d"), "动作失败");
    expect(g.cards().length).toBe(3);
  });
});
