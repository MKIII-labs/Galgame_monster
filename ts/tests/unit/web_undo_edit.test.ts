/**
 * 撤回 / 修改走查发现的三处问题（2026-12-14）：
 * 1) 同一条回滚弹窗被撤回 / 修改 / 切换版本复用，标题必须跟着语义走；
 * 2) 生成中点「撤回」不能静默返回，要给与「修改」一致的提示；
 * 3) 多客户端时服务端 current 被另一端切走，本端当前会话不能因为 messages:null 被清空。
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

interface FakeEl {
  id: string;
  className: string;
  textContent: string;
  innerHTML: string;
  children: FakeEl[];
  classList: {
    add: (c: string) => void;
    remove: (c: string) => void;
    contains: (c: string) => boolean;
    toggle: (c: string, on?: boolean) => void;
  };
  onclick: (() => void) | null;
  appendChild: (c: FakeEl) => FakeEl;
  addEventListener: () => void;
  removeEventListener: () => void;
  focus: () => void;
}

function makeEl(id = ""): FakeEl {
  const classes = new Set<string>();
  const el: FakeEl = {
    id,
    className: "",
    textContent: "",
    innerHTML: "",
    children: [],
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => { if (on === false) classes.delete(c); else classes.add(c); },
    },
    onclick: null,
    appendChild(c) { el.children.push(c); return c; },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
  };
  classes.add("hidden");
  return el;
}

interface Ops {
  rollbackConfirm: (o: unknown) => Promise<boolean>;
  rollbackMessage: (i: number, o?: unknown) => Promise<void>;
  toast: string[];
  apiCalls: string[];
}

function loadOps(opts: { streaming: boolean; els: Record<string, FakeEl> }): Ops {
  const src = readFileSync(new URL("../../../web/stream/message-ops.js", import.meta.url), "utf8");
  const toast: string[] = [];
  const apiCalls: string[] = [];
  const $ = (sel: string) => opts.els[sel] || null;
  const fn = new Function(
    "window", "document", "$", "isStreaming", "toast", "curSession", "state", "api",
    src + "\nreturn { rollbackConfirm, rollbackMessage };",
  );
  const mod = fn(
    {},
    { createElement: () => makeEl(), addEventListener() {}, removeEventListener() {} },
    $,
    () => opts.streaming,
    (m: string) => toast.push(m),
    () => null,
    { sessions: { current: "s1", sessions: [] } },
    async (p: string) => { apiCalls.push(p); return {}; },
  ) as { rollbackConfirm: Ops["rollbackConfirm"]; rollbackMessage: Ops["rollbackMessage"] };
  return { ...mod, toast, apiCalls };
}

function modalEls(): Record<string, FakeEl> {
  return {
    "#rollback-modal": makeEl("rollback-modal"),
    "#rb-lead": makeEl("rb-lead"),
    "#rb-sub": makeEl("rb-sub"),
    "#rb-files": makeEl("rb-files"),
    "#rb-ok": makeEl("rb-ok"),
    "#rb-cancel": makeEl("rb-cancel"),
    "#rb-close": makeEl("rb-close"),
    "#rb-title": makeEl("rb-title"),
  };
}

describe("回滚弹窗标题跟着语义走", () => {
  test("修改场景不再写「回滚确认」", async () => {
    const els = modalEls();
    const ops = loadOps({ streaming: false, els });
    const p = ops.rollbackConfirm({
      title: "修改这条消息并重新生成？",
      modalTitle: "修改并重新生成",
      sub: "会移除它之后的 1 条回复并重新生成。",
      files: [],
    });
    expect(els["#rb-title"].textContent).toBe("修改并重新生成");
    expect(els["#rb-lead"].textContent).toBe("修改这条消息并重新生成？");
    els["#rb-cancel"].onclick?.();
    expect(await p).toBe(false);
  });

  test("撤回场景显示「撤回确认」", async () => {
    const els = modalEls();
    const ops = loadOps({ streaming: false, els });
    const p = ops.rollbackConfirm({ title: "撤回这条消息？", modalTitle: "撤回确认", files: [] });
    expect(els["#rb-title"].textContent).toBe("撤回确认");
    els["#rb-ok"].onclick?.();
    expect(await p).toBe(true);
  });
});

describe("生成中撤回要有反馈", () => {
  test("流式期间提示并保持会话不动", async () => {
    const ops = loadOps({ streaming: true, els: modalEls() });
    await ops.rollbackMessage(0);
    expect(ops.toast.length).toBe(1);
    expect(ops.toast[0]).toContain("等这轮结束再撤回");
    expect(ops.apiCalls.length).toBe(0);
  });
});

describe("多客户端时当前会话消息不被置空", () => {
  function loadCore() {
    const src = readFileSync(new URL("../../../web/core.js", import.meta.url), "utf8");
    const fn = new Function(
      "window", "document", "localStorage", "Notification", "navigator",
      src + "\nreturn { applySessionsPayload, state };",
    );
    const win = { __TOKEN__: "", addEventListener() {} };
    const doc = { addEventListener() {}, documentElement: { classList: { add() {}, remove() {} } } };
    const store = { getItem: () => null, setItem() {}, removeItem() {} };
    return fn(win, doc, store, undefined, {}) as {
      applySessionsPayload: (p: unknown, o?: unknown) => { current: string; sessions: Array<{ id: string; messages: unknown }> };
      state: { sessions: unknown; msgCache?: Record<string, unknown> };
    };
  }

  test("messages:null 的当前会话保留本地已加载消息", () => {
    const core = loadCore();
    core.state.sessions = {
      current: "s1",
      sessions: [{ id: "s1", messages: [{ role: "user", content: "a" }], msg_loaded_start: 0, msg_total: 1 }],
    };
    const out = core.applySessionsPayload({
      current: "s2",
      sessions: [
        { id: "s1", messages: null, msg_total: 1 },
        { id: "s2", messages: [{ role: "user", content: "b" }], msg_total: 1 },
      ],
    });
    const s1 = out.sessions.find((s) => s.id === "s1") as { messages: unknown[] };
    expect(Array.isArray(s1.messages)).toBe(true);
    expect(s1.messages.length).toBe(1);
    expect(out.current).toBe("s1");
  });

  test("正常带消息的载荷仍然覆盖", () => {
    const core = loadCore();
    core.state.sessions = {
      current: "s1",
      sessions: [{ id: "s1", messages: [{ role: "user", content: "old" }], msg_loaded_start: 0, msg_total: 1 }],
    };
    const out = core.applySessionsPayload({
      current: "s1",
      sessions: [{ id: "s1", messages: [{ role: "user", content: "new" }], msg_total: 1 }],
    });
    const s1 = out.sessions.find((s) => s.id === "s1") as { messages: Array<{ content: string }> };
    expect(s1.messages[0].content).toBe("new");
  });
});
