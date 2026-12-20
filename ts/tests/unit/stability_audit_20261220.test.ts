/**
 * 2026-12-20 稳定性回归：事件循环阻塞 / 输出内存膨胀 / 任务代际并发 /
 * 常驻事件队列与退订 / 前端恢复循环接管退出 / SSE 异常退出清理。
 */
import { expect, test } from "bun:test";
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { build } from "../../apps/server/src/domain/diffview.ts";
import { OutputCollector } from "../../apps/server/src/domain/agent/exec.ts";
import {
  disposeTreeWatchers, flatFiles, treeDir,
} from "../../apps/server/src/domain/agent/treeService.ts";
import { listDir, searchFiles } from "../../apps/server/src/domain/agent/files.ts";
import { walk } from "../../apps/server/src/domain/agent/sandbox.ts";
import { folderRefs } from "../../apps/server/src/domain/fileref.ts";
import {
  ensureJob, getJob, jobAttach, jobDetach, pushEvent, resetJob,
} from "../../apps/server/src/domain/chat/jobs.ts";
import { stopAffectsCurrent } from "../../apps/server/src/domain/chat/runtime.ts";
import {
  MAX_QUEUE, count as busCount, publish, subscribe, unsubscribe,
} from "../../apps/server/src/domain/eventsBus.ts";

function loadWeb(ctx: Record<string, any>, rel: string): void {
  const file = new URL(`../../../web/${rel}`, import.meta.url);
  vm.runInContext(readFileSync(file, "utf8"), vm.createContext(ctx));
}

// ---------------- diff 预算 ----------------

test("diffview：大量重复行病理输入在预算内退化，不阻塞事件循环", () => {
  const n = 12000;
  const a: string[] = Array.from({ length: n }, (_, i) => (i % 2 ? "b" : "a"));
  const b = a.slice();
  for (let i = Math.floor(n * 0.3); i < Math.floor(n * 0.7); i += 1) {
    b[i] = i % 2 ? "x" : "y";
  }
  const t0 = performance.now();
  const r = build(a.join("\n"), b.join("\n"), 3, false);
  const ms = performance.now() - t0;
  expect(ms).toBeLessThan(3000);
  expect(r.old_total).toBe(n);
  expect(r.new_total).toBe(n);
  expect(r.adds).toBe(4800);
  expect(r.dels).toBe(4800);
  expect(r.hunks.length).toBe(1);
  const h = r.hunks[0];
  expect(h.old_kinds.length).toBe(h.old.length);
  expect(h.new_kinds.length).toBe(h.new.length);
  expect(h.old_start).toBe(h.new_start);

  const st = build(a.join("\n"), b.join("\n"), 3, true);
  expect(st.hunks.length).toBe(0);
  expect(st.adds).toBe(4800);
  expect(st.dels).toBe(4800);
});

test("diffview：正常输入保持精确行级 diff", () => {
  const a = "one\ntwo\nthree\nfour";
  const b = "one\n2\nthree\nfive";
  const r = build(a, b, 2, false);
  expect(r.adds).toBe(2);
  expect(r.dels).toBe(2);
  expect(r.hunks.length).toBe(1);
  const h = r.hunks[0];
  expect(h.old_kinds).toContain("del");
  expect(h.new_kinds).toContain("ins");
  expect(h.old_kinds).toContain("ctx");
  expect(build(a, a, 3, false).adds).toBe(0);
});

// ---------------- IDE 目录树预算 ----------------

// 防护红线：禁止重新给 IDE 目录树加回全局 2000 / 单目录 300 之类上限，也禁止隐藏 .gm-tmp。
test("treeService.treeDir：按目录懒加载不设条目/单目录上限，.gm-tmp 与全部子目录都完整返回", async () => {
  const root = mkdtempSync(join(tmpdir(), "gm-tree-full-"));
  try {
    mkdirSync(join(root, ".gm-tmp"));
    for (let i = 0; i < 120; i += 1) {
      writeFileSync(join(root, ".gm-tmp", `t${i}.txt`), "x");
    }
    mkdirSync(join(root, "big"));
    // 超过旧全局上限 2000 和旧单目录上限 300，防止任何截断逻辑被悄悄加回来
    for (let i = 0; i < 2100; i += 1) {
      writeFileSync(join(root, "big", `f${String(i).padStart(4, "0")}.txt`), "x");
    }
    mkdirSync(join(root, "sibling"));
    writeFileSync(join(root, "sibling", "keep.md"), "ok");
    writeFileSync(join(root, "root.md"), "root");

    const t = await treeDir(root);
    const children = (t["children"] as Array<Record<string, unknown>>) ?? [];
    const names = children.map((n) => String(n["name"]));
    expect(names).toContain(".gm-tmp");
    expect(names).toContain("root.md");
    // 根目录只返回直接子项（懒加载），子目录内容要展开时单独请求
    expect(children.every((n) => !("children" in n))).toBe(true);
    expect(t["truncated"]).toBe(false);

    const tmp = await treeDir(root, ".gm-tmp");
    expect(((tmp["children"] as unknown[]) ?? []).length).toBe(120);
    const big = await treeDir(root, "big");
    expect(((big["children"] as unknown[]) ?? []).length).toBe(2100);
    const sib = await treeDir(root, "sibling");
    const sibKids = (sib["children"] as Array<Record<string, unknown>>) ?? [];
    expect(sibKids.some((c) => c["name"] === "keep.md")).toBe(true);
  } finally {
    disposeTreeWatchers(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("treeService.flatFiles：异步扁平文件列表与 depth 限制", async () => {
  const root = mkdtempSync(join(tmpdir(), "gm-tree-flat-"));
  try {
    mkdirSync(join(root, ".gm-tmp"));
    writeFileSync(join(root, ".gm-tmp", "t.txt"), "x");
    mkdirSync(join(root, "a", "b", "c", "d", "e"), { recursive: true });
    writeFileSync(join(root, "a", "1.txt"), "x");
    writeFileSync(join(root, "a", "b", "c", "d", "e", "deep.txt"), "x");
    const all = await flatFiles(root, 0);
    expect(all).toContain(".gm-tmp/t.txt");
    expect(all).toContain("a/1.txt");
    expect(all).toContain("a/b/c/d/e/deep.txt");
    const shallow = await flatFiles(root, 2);
    expect(shallow).toContain("a/1.txt");
    expect(shallow).not.toContain("a/b/c/d/e/deep.txt");
  } finally {
    disposeTreeWatchers(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("沙箱文件统一可见：.gm-tmp 在 walk / list_dir / search_files / folderRefs 中都不被隐藏", () => {
  const root = mkdtempSync(join(tmpdir(), "gm-visible-tmp-"));
  try {
    mkdirSync(join(root, ".gm-tmp"));
    writeFileSync(join(root, ".gm-tmp", "temp.txt"), "needle-temp");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "keep.txt"), "needle-sub");
    writeFileSync(join(root, "real.md"), "needle-real");

    const visited: string[] = [];
    for (const entry of walk(root)) {
      visited.push(...entry.dirs);
      for (const f of entry.files) visited.push(f);
    }
    expect(visited).toContain(".gm-tmp");

    const listed = listDir(root, {}).text;
    expect(listed).toContain(".gm-tmp");
    expect(listed).toContain("real.md");

    const searched = searchFiles(root, { pattern: "needle" }).text;
    expect(searched).toContain(".gm-tmp/temp.txt");
    expect(searched).toContain("real.md");
    expect(searched).toContain("sub/keep.txt");

    const refs = folderRefs(root, "", 12, 20000);
    expect(refs.some((r) => String(r["path"]).includes(".gm-tmp/temp.txt"))).toBe(true);
    expect(refs.some((r) => String(r["path"]) === "real.md")).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------- 子进程输出收集 ----------------

test("OutputCollector：小输出原样保留，大输出只保留头尾且有界", () => {
  const small = new OutputCollector();
  small.push("hello ");
  small.push("world");
  expect(small.length).toBe(11);
  expect(small.text()).toBe("hello world");

  const total = 1_000_000;
  const big = new OutputCollector();
  const full = ("0123456789abcdef".repeat(total / 16));
  for (let i = 0; i < full.length; i += 8192) big.push(full.slice(i, i + 8192));
  const text = big.text();
  expect(big.length).toBe(total);
  expect(text.length).toBeLessThan(22000);
  expect(text.startsWith(full.slice(0, OutputCollector.HEAD_MAX))).toBe(true);
  expect(text.endsWith(full.slice(-OutputCollector.TAIL_MAX))).toBe(true);
  const omitted = total - OutputCollector.HEAD_MAX - OutputCollector.TAIL_MAX;
  expect(text).toContain(`中间省略 ${omitted} 字`);
});

// ---------------- 任务代际并发 ----------------

test("jobs：resetJob 递增代际，旧连接的 attach/detach 不影响新一轮", () => {
  const sid = "s_stability_job";
  const job = ensureJob(sid);
  resetJob(job);
  const gen1 = job.gen;
  expect(jobAttach(job, gen1)).toBe(true);
  expect(job.clients).toBe(1);
  pushEvent(job, { type: "delta", text: "old" });
  expect(job.events.length).toBe(1);

  resetJob(job);
  expect(job.gen).toBe(gen1 + 1);
  expect(job.events.length).toBe(0);
  expect(job.seq).toBe(0);
  expect(job.clients).toBe(0);
  // 旧轮次连接的迟到 attach / detach 必须被忽略
  expect(jobAttach(job, gen1)).toBe(false);
  jobDetach(job, gen1);
  expect(job.clients).toBe(0);

  expect(jobAttach(job)).toBe(true);
  expect(job.clients).toBe(1);
  pushEvent(job, { type: "delta", text: "new" });
  expect(job.events.length).toBe(1);
  jobDetach(job);
  expect(job.clients).toBe(0);
  expect(getJob(sid)).toBe(job);
});

test("stop：带 turn_id 的迟到停止不作用于当前轮，空 turn_id 保持旧行为", () => {
  expect(stopAffectsCurrent({ found: false, pending: false }, "turn-old")).toBe(false);
  expect(stopAffectsCurrent({ found: true, pending: false }, "turn-new")).toBe(true);
  expect(stopAffectsCurrent({ found: false, pending: true }, "turn-pending")).toBe(true);
  expect(stopAffectsCurrent({ found: false, pending: false }, "")).toBe(true);
  expect(stopAffectsCurrent({ found: false, pending: false }, undefined)).toBe(true);
});

// ---------------- 常驻事件队列 ----------------

test("eventsBus：订阅队列有上限，退订后不再累计", () => {
  const before = busCount();
  const sub = subscribe();
  for (let i = 0; i < MAX_QUEUE + 50; i += 1) publish({ type: "evt", i });
  expect(sub.queue.length).toBe(MAX_QUEUE);
  expect(sub.queue[0]["i"]).toBe(50);
  expect(sub.queue[sub.queue.length - 1]["i"]).toBe(MAX_QUEUE + 49);
  expect(busCount()).toBe(before + 1);
  unsubscribe(sub);
  publish({ type: "after" });
  expect(sub.queue.length).toBe(MAX_QUEUE);
  expect(busCount()).toBe(before);
});

// ---------------- 前端恢复循环 / SSE ----------------

test("recover.js：taken-over 后恢复循环立刻退出，不继续轮询覆盖实时行", async () => {
  let calls = 0;
  const ctx: Record<string, any> = {
    console,
    setTimeout,
    clearTimeout,
    state: { streamingSids: { s1: true }, sessions: { current: "s1", sessions: [] } },
    refreshStreamingUI() {},
    gmObsLog() {},
    renderSessions() {},
    renderMessages() {},
    toast() {},
    notifyChatDone() {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  loadWeb(ctx, "stream/recover.js");
  // 覆盖脚本内定义的等待函数：模拟首次等待就收到「已被接管」
  vm.runInContext(`waitJobThenRefresh = async () => {
    globalThis.__calls = (globalThis.__calls || 0) + 1;
    return { ok: false, reason: 'taken-over' };
  };`, ctx);
  await vm.runInContext("keepRecovering('s1', new Error('net'), 5, false)", ctx);
  calls = ctx.__calls || 0;
  expect(calls).toBe(1);
  expect(ctx.state.streamingSids.s1).toBe(true);
  expect(vm.runInContext("_recoverLoops.size", ctx)).toBe(0);
});

test("common.js readSSE：回调抛错也会取消底层 reader；正常读完不误取消", async () => {
  const ctx: Record<string, any> = {
    console,
    TextDecoder,
    TextEncoder,
    document: { querySelector() { return null; }, querySelectorAll() { return []; } },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  loadWeb(ctx, "common.js");
  const readSSE = ctx.readSSE as (
    res: unknown,
    onEvent: (obj: Record<string, unknown>) => unknown,
    opts?: Record<string, unknown>,
  ) => Promise<void>;
  const enc = new TextEncoder();

  let cancelled = 0;
  let reads = 0;
  const reader = {
    async read() {
      reads += 1;
      if (reads === 1) return { done: false, value: enc.encode('data: {"type":"x"}\n\n') };
      return { done: true, value: undefined };
    },
    cancel() { cancelled += 1; return Promise.resolve(); },
    releaseLock() {},
  };
  const res = { body: { getReader: () => reader } };

  let err: unknown = null;
  try {
    await readSSE(res, () => { throw new Error("boom"); });
  } catch (e) {
    err = e;
  }
  expect((err as Error)?.message).toBe("boom");
  expect(cancelled).toBeGreaterThan(0);

  cancelled = 0;
  reads = 0;
  const seen: unknown[] = [];
  await readSSE(res, (obj) => { seen.push(obj["type"]); });
  expect(seen).toEqual(["x"]);
  expect(cancelled).toBe(0);
});

test("common.js readSSE：流被 abort 后 cancel 返回 rejected Promise 不再冒成未处理异常", async () => {
  const ctx: Record<string, any> = {
    console,
    TextDecoder,
    TextEncoder,
    document: { querySelector() { return null; }, querySelectorAll() { return []; } },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  loadWeb(ctx, "common.js");
  const readSSE = ctx.readSSE as (
    res: unknown,
    onEvent: (obj: Record<string, unknown>) => unknown,
  ) => Promise<void>;
  const abortErr = () => new DOMException("signal is aborted without reason", "AbortError");
  const reader = {
    read() { return Promise.reject(abortErr()); },
    cancel() { return Promise.reject(abortErr()); },
    releaseLock() {},
  };
  const res = { body: { getReader: () => reader } };
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  let err: unknown = null;
  try {
    await readSSE(res, () => {});
  } catch (e) {
    err = e;
  }
  await Bun.sleep(10);
  process.off("unhandledRejection", onUnhandled);
  expect((err as Error)?.name).toBe("AbortError");
  expect(unhandled).toBe(0);
});
