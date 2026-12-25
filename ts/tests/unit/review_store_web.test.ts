/**
 * 前端 ReviewStore（web/ide-review-store.js）行为回归：
 * v1→v2 迁移、订阅/偏好、持久化、settle/hunk API 编排与旧接口回退、开关关闭回退。
 * 用 Node/Bun 里的轻量 mock 执行浏览器脚本（不依赖真实 DOM）。
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SRC = readFileSync(resolve(import.meta.dir, "../../../web/ide-review-store.js"), "utf8");
type Dict = Record<string, unknown>;

interface LoadOpts {
  storage?: Record<string, string>;
  api?: (path: string, body: unknown, opts: unknown) => Promise<unknown>;
  workspaceReview?: Dict;
}
function loadStore(opts: LoadOpts = {}) {
  const mem = new Map<string, string>(Object.entries(opts.storage || {}));
  const localStorage = {
    getItem: (k: string) => (mem.has(k) ? String(mem.get(k)) : null),
    setItem: (k: string, v: unknown) => { mem.set(String(k), String(v)); },
    removeItem: (k: string) => { mem.delete(String(k)); },
  };
  const state: Dict = {
    sessions: { current: "sid1" },
    ideReview: [], ideReviewPending: [], ideReviewIdx: 0, ideSettledTokens: {},
  };
  const calls: Array<{ path: string; body: unknown; opts: unknown }> = [];
  const api = (path: string, body?: unknown, o?: unknown) => {
    calls.push({ path, body, opts: o });
    if (opts.api) return opts.api(path, body, o);
    if (path === "/api/changes/flags") {
      return Promise.resolve({ ok: true, changeStoreV2: true, diffViewerV2: true, reviewStoreV2: true });
    }
    return Promise.resolve({ ok: true });
  };
  const win: Dict = {
    GMIDE: {
      workspace: { get: () => ({ review: opts.workspaceReview || { items: [], pending: [], settled: {} } }) },
    },
    addEventListener() { /* noop */ },
  };
  const fn = new Function("window", "localStorage", "state", "api", "setTimeout", "clearTimeout", SRC);
  fn(win, localStorage, state, api, setTimeout, clearTimeout);
  const gmide = win["GMIDE"] as Dict;
  return {
    store: gmide["reviewStore"] as Dict,
    flags: gmide["flags"] as Dict,
    state: state as { ideReview: Dict[]; ideReviewPending: Dict[]; ideReviewIdx: number; ideSettledTokens: Dict },
    mem,
    calls,
    flushCalls: (path: string) => calls.filter((c) => c.path === path && c.path !== "/api/changes/flags"),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("ReviewStore: workspace v1 → v2 迁移、对象引用去重、订阅与偏好持久化", async () => {
  const v1Item = { path: "a.txt", tokens: ["t1"], baseToken: "t1", name: "edit_file", sid: "sid1", adds: 2, dels: 1 };
  const v1Pending = Object.assign({}, v1Item);
  const { store, state, mem } = loadStore({
    workspaceReview: { items: [v1Item], pending: [v1Pending], settled: { t0: "accepted" } },
  });
  const seen: string[] = [];
  const off = (store["subscribe"] as (fn: (e: Dict) => void) => () => void)((e) => { seen.push(String(e["reason"])); });
  expect((store["restore"] as () => boolean)()).toBe(true);
  const rs = store["state"] as () => { items: Dict[]; pending: Dict[]; settled: Dict; prefs: Dict; restored: boolean };
  const st = rs();
  expect(st.items.length).toBe(1);
  expect(st.pending.length).toBe(1);
  // v1 pending 与 items 是同一对象的两次拷贝：迁移后应恢复为同一引用，避免队列重复
  expect(st.pending[0]).toBe(st.items[0]);
  expect(st.settled["t0"]).toBe("accepted");
  expect(state.ideReview[0]).toBe(st.items[0]);
  expect(seen).toContain("restore");
  // 迁移后写入 v2（v1 数据保留在 workspace）
  const raw = JSON.parse(String(mem.get("gm.ide.review.v2")));
  expect(raw.version).toBe(2);
  expect(raw.migrated_from_v1).toBe(true);
  expect(raw.items.length).toBe(1);
  // 偏好与订阅
  (store["setPrefs"] as (p: Dict) => void)({ side: "split", ignoreWhitespace: true });
  expect(rs().prefs["side"]).toBe("split");
  expect(rs().prefs["ignoreWhitespace"]).toBe(true);
  expect(seen).toContain("prefs");
  (store["markSettled"] as (t: string[], l: string) => void)(["t1"], "accepted");
  expect(state.ideSettledTokens["t1"]).toBe("accepted");
  (store["forgetToken"] as (t: string) => void)("t1");
  expect(rs().items.length).toBe(0);
  off();
  await tick();
});

test("ReviewStore: settleItem 走 v2，版本/磁盘锁随请求发送；CHANGE_NOT_FOUND 回退旧接口", async () => {
  const responses: Array<{ path: string; body: Dict | null }> = [];
  const { store, calls } = loadStore({
    api: (path, body) => {
      responses.push({ path, body: (body as Dict) || null });
      if (path === "/api/changes/settle") {
        const b = (body || {}) as Dict;
        if (b["session_id"] === "fallback-sid") {
          const err = Object.assign(new Error("change not found"), { status: 404, code: "CHANGE_NOT_FOUND", body: { code: "CHANGE_NOT_FOUND" } });
          return Promise.reject(err);
        }
        return Promise.resolve({ ok: true, done: 1 });
      }
      if (path === "/api/agent/accept") return Promise.resolve({ ok: true, done: 1 });
      return Promise.resolve({ ok: true });
    },
  });
  const item = {
    path: "a.txt", tokens: ["t1"], baseToken: "t1", sid: "sid1",
    changeId: "chg_1", fileId: "cf_1", version: 4, diskSha: "d".repeat(40),
  };
  const res = await (store["settleItem"] as (it: Dict, a: string) => Promise<Dict>)(item, "reject");
  expect(res["ok"]).toBe(true);
  expect(res["via"]).toBe("v2");
  const settleCall = responses.find((r) => r.path === "/api/changes/settle");
  const body = settleCall!.body!;
  expect(body["action"]).toBe("reject");
  expect(body["change_id"]).toBe("chg_1");
  expect(body["tokens"]).toEqual(["t1"]);
  expect(body["expected_version"]).toBe(4);
  expect(body["expected_sha"]).toBe("d".repeat(40));
  expect(typeof body["op_id"]).toBe("string");

  // 旧记录（服务端找不到 change）→ 自动回退 /api/agent/accept
  const oldItem = { path: "b.txt", tokens: ["t_old"], baseToken: "t_old", sid: "fallback-sid" };
  const res2 = await (store["settleItem"] as (it: Dict, a: string) => Promise<Dict>)(oldItem, "accept");
  expect(res2["ok"]).toBe(true);
  expect(res2["via"]).toBe("legacy");
  expect(responses.filter((r) => r.path === "/api/agent/accept").length).toBe(1);
  void calls;
});

test("ReviewStore: 版本冲突（非回退错误）不降级旧接口；开关关闭直走旧接口", async () => {
  const { store, calls } = loadStore({
    api: (_path) => {
      if (_path === "/api/changes/settle") {
        const err = Object.assign(new Error("变更已被其他操作更新，请刷新审阅视图后重试"), {
          status: 409, code: "VERSION_CONFLICT", body: { code: "VERSION_CONFLICT" },
        });
        return Promise.reject(err);
      }
      return Promise.resolve({ ok: true });
    },
  });
  const item = { path: "a.txt", tokens: ["t1"], baseToken: "t1", sid: "sid1", changeId: "chg_1", version: 1 };
  const res = await (store["settleItem"] as (it: Dict, a: string) => Promise<Dict>)(item, "accept");
  expect(res["ok"]).toBe(false);
  expect(res["code"]).toBe("VERSION_CONFLICT");
  expect(/刷新/.test(String(res["error"]))).toBe(true);
  expect(calls.filter((c) => c.path === "/api/agent/accept").length).toBe(0);

  // 开关关闭：直接从旧接口开始
  const offCase = loadStore({
    storage: { "gm.flags": JSON.stringify({ reviewStoreV2: false, diffViewerV2: false }) },
    api: () => Promise.resolve({ ok: true }),
  });
  expect(offCase.flags["reviewStoreV2"]).toBe(false);
  const item2 = { path: "a.txt", tokens: ["t2"], baseToken: "t2", sid: "sid1", changeId: "chg_2", version: 1 };
  const res2 = await (offCase.store["settleItem"] as (it: Dict, a: string) => Promise<Dict>)(item2, "accept");
  expect(res2["ok"]).toBe(true);
  expect(res2["via"]).toBe("legacy");
  expect(offCase.flushCalls("/api/changes/settle").length).toBe(0);
  expect(offCase.flushCalls("/api/agent/accept").length).toBe(1);
});

test("ReviewStore: hunk accept/reject 编排、字段更新与旧接口回退", async () => {
  const seen: Array<{ path: string; body: Dict | null }> = [];
  const { store } = loadStore({
    api: (path, body) => {
      seen.push({ path, body: (body as Dict) || null });
      if (path === "/api/changes/hunks") {
        const b = (body || {}) as Dict;
        if (b["action"] === "reject") {
          if (b["change_id"] === "chg_rej_missing") {
            const err = Object.assign(new Error("找不到这个变更文件"), {
              status: 404, code: "CHANGE_NOT_FOUND", body: { code: "CHANGE_NOT_FOUND" },
            });
            return Promise.reject(err);
          }
          return Promise.resolve({ ok: true, changed: 1, version: 6, disk_sha: "e".repeat(40), new_sha: "f".repeat(40), token: "a_new" });
        }
        return Promise.resolve({ ok: true, version: 5, action: "accept" });
      }
      if (path === "/api/sandbox/revert_hunks") return Promise.resolve({ ok: true, changed: 1, token: "a_lg" });
      return Promise.resolve({ ok: true });
    },
  });
  const item: Dict = {
    path: "a.txt", tokens: ["t1"], baseToken: "t1", sid: "sid1",
    changeId: "chg_1", fileId: "cf_1", version: 4, diskSha: "d".repeat(40), newSha: "n".repeat(40),
  };
  const acc = await (store["acceptHunk"] as (it: Dict, hi: number, o: Dict) => Promise<Dict>)(item, 1, { context: 7 });
  expect(acc["ok"]).toBe(true);
  expect(acc["via"]).toBe("v2");
  expect((item["kept"] as Dict)[1]).toBe(true);
  expect(item["version"]).toBe(5);
  const accBody = seen.find((s) => s.path === "/api/changes/hunks")!.body!;
  expect(accBody["hunks"]).toEqual([1]);
  expect(accBody["action"]).toBe("accept");
  expect(accBody["context"]).toBe(7);

  const rej = await (store["rejectHunk"] as (it: Dict, hi: number, o: Dict) => Promise<Dict>)(item, 0, { context: 7 });
  expect(rej["ok"]).toBe(true);
  expect(rej["via"]).toBe("v2");
  expect(item["kept"]).toEqual({});
  expect(item["version"]).toBe(6);
  expect(item["diskSha"]).toBe("e".repeat(40));
  expect(item["newSha"]).toBe("f".repeat(40));
  const rejBody = seen.filter((s) => s.path === "/api/changes/hunks").pop()!.body!;
  expect(rejBody["action"]).toBe("reject");
  expect(rejBody["expected_sha"]).toBe("d".repeat(40));
  expect(rejBody["version"]).toBe(5);
  expect(rejBody["op_id"]).toBeTruthy();

  // v2 找不到变更 → 回退 /api/sandbox/revert_hunks
  const oldItem = {
    path: "b.txt", tokens: ["t_old"], baseToken: "t_old", sid: "sid1",
    changeId: "chg_rej_missing", fileId: "cf_missing", version: 1, diskSha: "s", newSha: "oldsha",
  };
  const rej2 = await (store["rejectHunk"] as (it: Dict, hi: number, o: Dict) => Promise<Dict>)(oldItem, 2, { context: 3 });
  expect(rej2["ok"]).toBe(true);
  expect(rej2["via"]).toBe("legacy");
  const legacyBody = seen.find((s) => s.path === "/api/sandbox/revert_hunks")?.body as Dict;
  expect(legacyBody["undo"]).toBe("t_old");
  expect(legacyBody["hunks"]).toEqual([2]);
  expect(legacyBody["sha"]).toBe("oldsha");
});

test("ReviewStore: settleBatch 校验/回退与 ackExpired", async () => {
  const seen: Array<{ path: string; body: Dict | null }> = [];
  const { store } = loadStore({
    api: (path, body) => {
      seen.push({ path, body: (body as Dict) || null });
      if (path === "/api/changes/settle") {
        const b = (body || {}) as Dict;
        const toks = Array.isArray(b["tokens"]) ? b["tokens"] : [];
        if (toks.includes("tz")) {
          const err = Object.assign(new Error("找不到变更"), { status: 404, code: "CHANGE_NOT_FOUND", body: { code: "CHANGE_NOT_FOUND" } });
          return Promise.reject(err);
        }
        return Promise.resolve({ ok: true, done: 2 });
      }
      if (path === "/api/agent/undo") return Promise.resolve({ ok: true, done: 2 });
      if (path === "/api/changes/ack-expired") return Promise.resolve({ ok: true, done: 1 });
      return Promise.resolve({ ok: true });
    },
  });
  const items = [
    { path: "a.txt", tokens: ["t1"], baseToken: "t1", sid: "sid1", changeId: "chg_1", version: 2 },
    { path: "b.txt", tokens: ["t2"], baseToken: "t2", sid: "sid1", changeId: "chg_2", version: 3 },
    { path: "c.txt", tokens: ["t3"], baseToken: "t3", sid: "sid1", expired: true },
  ];
  const res = await (store["settleBatch"] as (its: Dict[], a: string, o: Dict) => Promise<Dict>)(items, "reject", {});
  expect(res["ok"]).toBe(true);
  expect(res["via"]).toBe("v2");
  const body = seen.find((s) => s.path === "/api/changes/settle")!.body!;
  expect(body["tokens"]).toEqual(["t1", "t2"]);
  expect(body["action"]).toBe("reject");
  expect(body["expected_versions"]).toEqual({ chg_1: 2, chg_2: 3 });

  // 旧条目集合 → 回退 /api/agent/undo（整批）
  const oldItems = [{ path: "z.txt", tokens: ["tz"], baseToken: "tz", sid: "sid_old" }];
  const res2 = await (store["settleBatch"] as (its: Dict[], a: string, o: Dict) => Promise<Dict>)(oldItems, "reject", {});
  expect(res2["ok"]).toBe(true);
  expect(res2["via"]).toBe("legacy");
  expect(seen.filter((s) => s.path === "/api/agent/undo").length).toBe(1);

  // 全过期批次
  const empty = await (store["settleBatch"] as (its: Dict[], a: string, o: Dict) => Promise<Dict>)(items.slice(2), "reject", {});
  expect(empty["ok"]).toBe(false);
  expect(empty["empty"]).toBe(true);

  await (store["ackExpired"] as (it: Dict) => Promise<Dict>)({ path: "a.txt", changeId: "chg_1", tokens: ["t1"], sid: "sid1" });
  const ackBody = seen.find((s) => s.path === "/api/changes/ack-expired")!.body!;
  expect(ackBody["change_id"]).toBe("chg_1");
  expect(ackBody["op_id"]).toBeTruthy();
});
