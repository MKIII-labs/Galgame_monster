/**
 * 数据层单测：JSON 缓存、事件重建、笔记索引、会话聚合与精简。
 * 全部在临时目录里跑，不碰真实 data/。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-ts-test-"));
process.env.GM_DATA_DIR = dataDir;
const root = join(dataDir, "..", "gm-ts-test-root");
process.env.GM_ROOT = root;

afterAll(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 上 SQLite WAL 句柄偶尔还没释放，临时目录残留不影响测试结果 */
  }
});

// ---------------- events ----------------

test("events: rebuild 覆盖增量 / patch / truncate", async () => {
  const sdir = join(dataDir, "sessions", "s_evt");
  mkdirSync(sdir, { recursive: true });
  const lines = [
    { ts: 100, type: "session/baseline", session: { id: "s_evt", title: "T", messages: [{ role: "user", content: "hi" }] } },
    { ts: 200, type: "message/append", index: 1, message: { role: "assistant", content: "a" } },
    { ts: 300, type: "message/append_content", index: 1, text: "bc" },
    { ts: 400, type: "message/append_blocks", index: 1, blocks: [{ kind: "text", text: "x" }] },
    { ts: 500, type: "message/append_block_text", index: 1, bi: 0, text: "y" },
    { ts: 600, type: "message/patch", index: 1, fields: { usage: { prompt: 1 } } },
  ];
  writeFileSync(join(sdir, "events.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const ev = await import("../../apps/server/src/domain/events.ts");
  expect(ev.latestTs("s_evt")).toBe(600);

  const s = ev.rebuild("s_evt") as Record<string, unknown>;
  expect(s["id"]).toBe("s_evt");
  expect(s["title"]).toBe("T");
  const msgs = s["messages"] as Array<Record<string, unknown>>;
  expect(msgs.length).toBe(2);
  expect(msgs[1]["content"]).toBe("abc");
  expect((msgs[1]["blocks"] as Array<Record<string, unknown>>)[0]["text"]).toBe("xy");
  expect((msgs[1]["usage"] as Record<string, unknown>)["prompt"]).toBe(1);

  const ev2 = await import("../../apps/server/src/domain/events.ts");
  const path2 = ev2.eventPathOf("s_evt");
  const trunc = [
    { ts: 700, type: "message/truncate", keep: 1 },
  ];
  writeFileSync(path2, lines.map((l) => JSON.stringify(l)).join("\n") + "\n"
    + trunc.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const s2 = ev.rebuild("s_evt") as Record<string, unknown>;
  expect((s2["messages"] as unknown[]).length).toBe(1);
});

// ---------------- notes ----------------

test("notes: tree 目录优先 / graph 幽灵节点 / backlinks / search", async () => {
  const notesDir = join(dataDir, "notes");
  mkdirSync(join(notesDir, "sub"), { recursive: true });
  writeFileSync(join(notesDir, "a.md"), "hello [[b]] [[ghost]]\n");
  writeFileSync(join(notesDir, "b.md"), "see [[a|alias]]\n");
  writeFileSync(join(notesDir, "sub", "c.md"), "# c\nhello world\n");
  writeFileSync(join(notesDir, "skip.txt"), "not a note\n");

  const notes = await import("../../apps/server/src/domain/notes.ts");

  const tree = notes.listTree();
  expect(tree[0]["type"]).toBe("dir");
  expect(tree.filter((n) => n.type === "file").map((n) => n.name)).toEqual(["a", "b"]);

  const g = notes.graph();
  const ids = g.nodes.map((n) => n.id);
  expect(ids).toContain("a.md");
  expect(ids).toContain("b.md");
  expect(ids).toContain("sub/c.md");
  expect(ids).toContain("missing:ghost");
  expect(g.edges.length).toBe(3); // a→b, a→ghost, b→a

  const back = notes.backlinks("a.md");
  expect(back.map((x) => x.path)).toEqual(["b.md"]);
  expect(back[0]["snippet"]).toBe("see [[a|alias]]");

  const hits = notes.search("hello");
  expect(hits.map((h) => `${h.path}:${h.line}`)).toEqual(["a.md:1", "sub/c.md:2"]);

  expect(notes.readNote("../a.md")).toBeNull();
  expect(notes.readNote("a.md")).toBe("hello [[b]] [[ghost]]\n");

  // 标签与附件（rich 图谱）：frontmatter + 正文标签；忽略代码/标题/纯数字；.md 之外文件仅被引用时成节点
  const md = "---\ntags: [alpha, beta]\n---\n正文 #gamma #中文标签 `#code` #123\n```\n#fence\n```\n# 标题\n";
  expect(notes.tagsOf(md)).toEqual(["alpha", "beta", "gamma", "中文标签"]);
  expect(notes.tagsOf("\uFEFF---\ntags: [bom-tag]\n---\n正文\n")).toEqual(["bom-tag"]);
  writeFileSync(join(notesDir, "tagged.md"), md);
  writeFileSync(join(notesDir, "links.md"), "![[pic.png]] [[tagged]]\n");
  writeFileSync(join(notesDir, "pic.png"), "png");
  const rich = notes.graph({ rich: true, text: true });
  const byId = new Map(rich.nodes.map((n) => [n.id, n]));
  expect(byId.get("tagged.md")?.["kind"]).toBe("note");
  expect(byId.get("tagged.md")?.["tags"]).toEqual(["alpha", "beta", "gamma", "中文标签"]);
  expect(String(byId.get("tagged.md")?.["text"])).toContain("#gamma");
  expect(byId.get("tag:#gamma")?.["kind"]).toBe("tag");
  expect(byId.get("pic.png")?.["kind"]).toBe("attachment");
  expect(rich.edges.some((e) => e.from === "links.md" && e.to === "pic.png" && e.kind === "attachment")).toBe(true);
  expect(rich.edges.some((e) => e.from === "tagged.md" && e.to === "tag:#gamma" && e.kind === "tag")).toBe(true);
  expect(Number(byId.get("tagged.md")?.["created"])).toBeGreaterThan(0);
  expect(notes.graph({ rich: true }).nodes.find((n) => n.id === "tagged.md")?.["text"]).toBeUndefined();
  // 非 rich 默认图谱保持旧的轻量结构（不混入标签/附件节点）
  const lean = notes.graph();
  expect(lean.nodes.find((n) => n.id === "pic.png")).toBeUndefined();
  expect(lean.edges.some((e) => e["kind"] !== undefined)).toBe(false);
});

// ---------------- sessions ----------------

test("sessions: 索引加载 / current 侧车 / 精简窗口", async () => {
  const storeDir = join(dataDir, "session_store");
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(join(dataDir, "sessions"), { recursive: true });
  const msgs = Array.from({ length: 5 }, (_, i) => ({ role: "user", content: `m${i}` }));
  writeFileSync(
    join(storeDir, "s_abc.json"),
    JSON.stringify({ saved_at: 10, session: { id: "s_abc", title: "T", updated_at: 5, messages: msgs } }),
  );
  writeFileSync(
    join(storeDir, "s_def.json"),
    JSON.stringify({ saved_at: 10, session: { id: "s_def", title: "P", updated_at: 4, pinned: true, messages: [] } }),
  );
  writeFileSync(
    join(dataDir, "sessions", "index.json"),
    JSON.stringify({ current: "s_abc", order: ["s_abc", "s_def"], deleted: [], saved_at: 10 }),
  );
  writeFileSync(
    join(dataDir, "config.json"),
    JSON.stringify({ chat_payload_msg_window: 2 }),
  );

  const sessions = await import("../../apps/server/src/domain/sessions.ts");
  sessions.resetCache();

  const data = sessions.loadSessions();
  expect(data.current).toBe("s_abc");
  expect(data.sessions.map((s) => s.id).sort()).toEqual(["s_abc", "s_def"]);
  const abc = data.sessions.find((s) => s.id === "s_abc")!;
  expect(abc.use_profile).toBe(true);
  expect(abc.memory).toEqual({ nodes: [], edges: [], families: [], layout_mode: "stable", layout_version: 1 });

  const slim = sessions.slimSessions(data, 2);
  expect(slim.sessions[0].id).toBe("s_def"); // 置顶在前
  const abcSlim = slim.sessions.find((s) => s.id === "s_abc")!;
  expect(abcSlim.msg_total).toBe(5);
  expect(abcSlim.msg_start).toBe(3);
  expect(abcSlim.messages?.length).toBe(2);
  expect((abcSlim.messages as Array<Record<string, unknown>>)[0]["content"]).toBe("m3");
  expect(slim.sessions.find((s) => s.id === "s_def")!.messages).toBeNull();

  // current 侧车优先（只在指向存在的会话时生效）
  writeFileSync(join(dataDir, "current_session.json"), JSON.stringify({ id: "s_def" }));
  sessions.resetCache();
  expect(sessions.loadSessions().current).toBe("s_def");
  writeFileSync(join(dataDir, "current_session.json"), JSON.stringify({ id: "s_missing" }));
  sessions.resetCache();
  expect(sessions.loadSessions().current).toBe("s_abc");

  const [key, name] = sessions.sandboxGroup("D:/Proj/");
  expect(key).toBe("d:\\proj");
  expect(name).toBe("Proj");
});

test("sessions: startupRecover 把 _progress 标成可继续", async () => {
  const storeDir = join(dataDir, "session_store");
  mkdirSync(storeDir, { recursive: true });
  const msgs = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "部分输出", _progress: true },
  ];
  writeFileSync(
    join(storeDir, "s_prog.json"),
    JSON.stringify({ saved_at: 20, session: { id: "s_prog", title: "P", updated_at: 20, messages: msgs } }),
  );
  writeFileSync(
    join(dataDir, "sessions", "index.json"),
    JSON.stringify({ current: "s_prog", order: ["s_prog"], deleted: [], saved_at: 20 }),
  );

  const sessions = await import("../../apps/server/src/domain/sessions.ts");
  sessions.resetCache();
  const rec = sessions.startupRecover();
  expect(rec.marked).toBeGreaterThanOrEqual(1);

  sessions.resetCache();
  const row = sessions.loadSessions().sessions.find((s) => s.id === "s_prog")!;
  expect(row.resume_pending).toBe(true);
  const last = (row.messages as Array<Record<string, unknown>>)[
    (row.messages as Array<Record<string, unknown>>).length - 1
  ];
  expect(last["_progress"]).toBeUndefined();
  expect(last["interrupted"]).toBe(true);
  expect((last["end_reason"] as Record<string, unknown>)["action"]).toBe("resume");
});

// ---------------- events diff（写入增量） ----------------

test("events: diff 生成创建 / 元数据 / 追加 / 替换 / 截断事件", async () => {
  const ev = await import("../../apps/server/src/domain/events.ts");
  const base = { id: "s1", title: "T", updated_at: 1, messages: [] as unknown[] };

  expect(ev.diff(null, base)).toEqual([
    ["session/created", { session: { id: "s1", title: "T", created_at: null, updated_at: 1 } }],
  ]);
  expect(ev.diff(base, { ...base, title: "T2" })).toEqual([
    ["session/meta", { fields: { title: "T2" } }],
  ]);
  expect(ev.diff(base, { ...base, messages: [{ role: "user", content: "a" }] })).toEqual([
    ["message/append", { index: 0, message: { role: "user", content: "a" } }],
  ]);

  const m1 = { role: "assistant", content: "a" };
  const withOne = { ...base, messages: [m1] };
  expect(ev.diff(withOne, { ...base, messages: [{ ...m1, content: "ab" }] })).toEqual([
    ["message/append_content", { index: 0, text: "b" }],
  ]);
  expect(ev.diff(withOne, { ...base, messages: [{ ...m1, content: "z" }] })).toEqual([
    ["message/replace", { index: 0, message: { role: "assistant", content: "z" } }],
  ]);
  expect(ev.diff(withOne, { ...base, messages: [m1, m1] })).toEqual([
    ["message/append", { index: 1, message: m1 }],
  ]);
  expect(ev.diff({ ...base, messages: [m1, m1] }, withOne)).toEqual([
    ["message/truncate", { keep: 1 }],
  ]);
  expect(ev.diff(withOne, { ...base, messages: [m1] })).toEqual([]);
});

// ---------------- 设置校验 / 脱敏 ----------------

test("settings: validatePatch 与 redact 对齐 Python", async () => {
  const st = await import("../../apps/server/src/domain/settings.ts");
  expect(st.validatePatch({})).toEqual([]);
  expect(st.validatePatch({ chat_context_limit: -5 }))
    .toEqual([{ key: "chat_context_limit", message: "不能小于 0" }]);
  expect(st.validatePatch({ chat_context_limit: 1.5 }))
    .toEqual([{ key: "chat_context_limit", message: "必须是整数" }]);
  expect(st.validatePatch({ settings_level: "weird" }))
    .toEqual([{ key: "settings_level", message: "只能是：basic / advanced / expert" }]);
  expect(st.validatePatch({ chat_model: true }))
    .toEqual([{ key: "chat_model", message: "必须是字符串" }]);
  expect(st.validatePatch({ chat_think_enabled: "maybe" }))
    .toEqual([{ key: "chat_think_enabled", message: "必须是布尔值" }]);
  expect(st.validatePatch({ unused_key: { a: 1 } })).toEqual([]);

  expect(st.redact({
    chat_api_key: "x",
    search_api_key: "",
    nested: { api_key: "y", keep: 1 },
    list: [{ sessdata: "z" }],
  })).toEqual({
    chat_api_key: "***",
    search_api_key: "",
    nested: { api_key: "***", keep: 1 },
    list: [{ sessdata: "***" }],
  });
});

// ---------------- json ----------------

test("json: 写入后立刻可读，外部改动按 mtime 失效", async () => {
  const json = await import("../../packages/shared/src/json.ts");
  const p = join(dataDir, "cache.json");
  json.writeJson(p, { a: 1 });
  expect(json.readJson<Record<string, unknown> | null>(p, null)).toEqual({ a: 1 });

  writeFileSync(p, JSON.stringify({ a: 2 }));
  const future = new Date(Date.now() + 2000);
  // mtime 精度不足时用 utimes 保证变化
  const { utimesSync } = await import("node:fs");
  utimesSync(p, future, future);
  expect(json.readJson<Record<string, unknown> | null>(p, null)).toEqual({ a: 2 });

  expect(json.cloneContainers({ x: [1, { y: 2 }] })).toEqual({ x: [1, { y: 2 }] });
});

// ---------------- notes 写入 ----------------

test("notes: 新建 / 保存 / 改名改写双链 / 移动 / 删除", async () => {
  const notes = await import("../../apps/server/src/domain/notes.ts");

  expect(notes.createNote("w/a.md", "hello [[b]]\n")[0]).toBe(true);
  expect(notes.createNote("w/b.md", "b\n")[0]).toBe(true);
  expect(notes.createNote("w/a.md")).toEqual([false, "w/a.md"]);
  expect(notes.writeNote("w/a.md", "x")).toBe(true);
  expect(notes.readNote("w/a.md")).toBe("x");

  // 双链改写：a.md 里的 [[c]] 随 c.md → d.md 更新
  expect(notes.writeNote("w/a.md", "[[c]]\n")).toBe(true);
  expect(notes.renamePath("w/b.md", "c")).toEqual([true, "w/c.md"]);
  expect(notes.readNote("w/a.md")).toBe("[[c]]\n");
  expect(notes.renamePath("w/c.md", "d")).toEqual([true, "w/d.md"]);
  expect(notes.readNote("w/a.md")).toBe("[[d]]\n");

  expect(notes.movePath("w/d.md", "")).toEqual([true, "d.md"]);
  expect(notes.readNote("d.md")).toBe("b\n");
  expect(notes.deleteNote("d.md")).toBe(true);
  expect(notes.readNote("d.md")).toBeNull();

  expect(notes.createFolder("w/inner")).toEqual([true, "w/inner"]);
  expect(notes.deleteFolder("w/inner")).toBe(true);

  expect(notes.writeNote("../evil.md", "x")).toBe(false);
  expect(notes.cleanName('a/b:c*?"<>|')).toBe("abc");
});

// ---------------- 批注迁移（SQLite） ----------------

test("anno: 改名迁移与删除清理 notes: 前缀", async () => {
  const { Database } = await import("bun:sqlite");
  const dbPath = join(dataDir, "assistant.db");
  const db = new Database(dbPath);
  db.run("CREATE TABLE annotations (id TEXT PRIMARY KEY, doc_key TEXT, doc_type TEXT)");
  db.run("CREATE TABLE documents (doc_key TEXT PRIMARY KEY)");
  db.run("INSERT INTO annotations VALUES ('a1','notes:w/c.md','md')");
  db.run("INSERT INTO annotations VALUES ('a2','notes:w/sub/x.md','md')");
  db.run("INSERT INTO annotations VALUES ('a3','other.pdf','pdf')");
  db.run("INSERT INTO documents VALUES ('notes:w/c.md')");
  db.close();

  const anno = await import("../../apps/server/src/domain/anno.ts");
  expect(anno.remapNoteKeys("w/c.md", "w/d.md")).toBe(2);

  const db2 = new Database(dbPath);
  expect(db2.query("SELECT id, doc_key FROM annotations ORDER BY id").all()).toEqual([
    { id: "a1", doc_key: "notes:w/d.md" },
    { id: "a2", doc_key: "notes:w/sub/x.md" },
    { id: "a3", doc_key: "other.pdf" },
  ]);
  expect(db2.query("SELECT doc_key FROM documents").all()).toEqual([{ doc_key: "notes:w/d.md" }]);
  db2.close();

  expect(anno.dropNoteKeys("w", true)).toBe(3);
  const db3 = new Database(dbPath);
  expect(db3.query("SELECT id FROM annotations").all()).toEqual([{ id: "a3" }]);
  expect(db3.query("SELECT doc_key FROM documents").all()).toEqual([]);
  db3.close();
});

test("events: 非白名单消息字段（附件 / 引用）也会进入 patch 事件", async () => {
  const ev = await import("../../apps/server/src/domain/events.ts");
  const base = { id: "s1", title: "T", updated_at: 1, messages: [] as unknown[] };
  const m = { role: "user", content: "看图" };
  const withOne = { ...base, messages: [m] };
  const changed = {
    ...base,
    messages: [{ ...m, images: [{ mime: "image/png", name: "a.png" }], refs: [{ path: "x" }] }],
  };
  expect(ev.diff(withOne, changed)).toEqual([
    ["message/patch", {
      index: 0,
      fields: {
        images: [{ mime: "image/png", name: "a.png" }],
        refs: [{ path: "x" }],
      },
    }],
  ]);
});

test("events: record 补齐基线（LAST 缺失但磁盘已有事件）且会话级字段改动不再被采样漏掉", async () => {
  const ev = await import("../../apps/server/src/domain/events.ts");
  // 1) 会话级字段（pinned）变化必须落事件（旧 sig 抽样会直接 return 0）
  const s1 = { id: "s_rec_pin", title: "T", updated_at: 1, messages: [] as unknown[], pinned: false };
  expect(ev.record(s1)).toBeGreaterThan(0);
  expect(ev.record({ ...s1, pinned: true })).toBeGreaterThan(0);
  expect((ev.rebuild("s_rec_pin") as Record<string, unknown>)["pinned"]).toBe(true);

  // 2) LAST 里没有该会话、但磁盘已有旧事件：不能静默返回 0，要补一条完整基线
  const sid = "s_rec_lost_last";
  mkdirSync(join(dataDir, "sessions", sid), { recursive: true });
  writeFileSync(join(ev.eventPathOf(sid)), JSON.stringify({
    ts: 1, type: "session/baseline", session: { id: sid, title: "old", messages: [{ role: "user", content: "old" }] },
  }) + "\n");
  const snap = { id: sid, title: "new", updated_at: 2, messages: [{ role: "user", content: "new" }] };
  expect(ev.record(snap)).toBeGreaterThan(0);
  const rebuilt = ev.rebuild(sid) as Record<string, unknown>;
  expect(rebuilt["title"]).toBe("new");
  expect((rebuilt["messages"] as Array<Record<string, unknown>>)[0]["content"]).toBe("new");
});

test("events: recordTail 增量写末尾进度快照，重建与后续 record 一致", async () => {
  const ev = await import("../../apps/server/src/domain/events.ts");
  const sid = "s_tail_progress";
  const live: Record<string, unknown> = {
    id: sid, title: "T", updated_at: 1, messages: [{ role: "user", content: "q" }],
  };
  expect(ev.record(live)).toBeGreaterThan(0);
  const msgs = live["messages"] as Array<Record<string, unknown>>;
  // 追加第一份 _progress
  msgs.push({ role: "assistant", content: "p1", _progress: true, blocks: [{ kind: "text", text: "p1" }] });
  expect(ev.recordTail(live, 1)).toBeGreaterThan(0);
  // 同位置替换：只写增量事件，不重复追加一条消息
  msgs[1] = { role: "assistant", content: "p1p2", _progress: true, blocks: [{ kind: "text", text: "p1p2" }] };
  expect(ev.recordTail(live, 1)).toBeGreaterThan(0);
  const rebuilt = ev.rebuild(sid) as Record<string, unknown>;
  const rmsgs = rebuilt["messages"] as Array<Record<string, unknown>>;
  expect(rmsgs.length).toBe(2);
  expect(rmsgs[1]["content"]).toBe("p1p2");
  expect((rmsgs[1]["blocks"] as Array<Record<string, unknown>>)[0]["text"]).toBe("p1p2");
  expect(rmsgs[1]["_progress"]).toBe(true);

  // 后续普通 record（收尾去掉 _progress）仍能基于 LAST 正确 diff
  msgs[1] = { role: "assistant", content: "p1p2", done_at: 2 };
  expect(ev.record(live)).toBeGreaterThan(0);
  const final = ev.rebuild(sid) as Record<string, unknown>;
  const fmsgs = final["messages"] as Array<Record<string, unknown>>;
  expect(fmsgs[1]["content"]).toBe("p1p2");
  expect(fmsgs[1]["_progress"]).toBeUndefined();
  expect(fmsgs[1]["done_at"]).toBe(2);

  // 不适用时返回 null（LAST 缺失 / 下标不连续）
  expect(ev.recordTail({ id: "s_tail_unknown", messages: [{ role: "user", content: "x" }] }, 0)).toBeNull();
  expect(ev.recordTail(live, 9)).toBeNull();
});

test("events: rebuild 无 session/created 时用 sid 兜底 id", async () => {
  const ev = await import("../../apps/server/src/domain/events.ts");
  const sid = "s_evt_noid";
  mkdirSync(join(dataDir, "sessions", sid), { recursive: true });
  writeFileSync(join(ev.eventPathOf(sid)), JSON.stringify({
    ts: 1, type: "message/append", index: 0, message: { role: "user", content: "hi" },
  }) + "\n");
  const s = ev.rebuild(sid) as Record<string, unknown>;
  expect(s["id"]).toBe(sid);
  expect((s["messages"] as unknown[]).length).toBe(1);
});

test("events: recordSuffix 只增量写末尾收尾变化，重建正确", async () => {
  const ev = await import("../../apps/server/src/domain/events.ts");
  const sid = "s_suffix_finalize";
  const live: Record<string, unknown> = {
    id: sid, title: "T", updated_at: 1,
    messages: [
      { role: "user", content: "q" },
      { role: "assistant", content: "p1", _progress: true, blocks: [{ kind: "text", text: "p1" }] },
    ],
  };
  expect(ev.record(live)).toBeGreaterThan(0);
  const msgs = live["messages"] as Array<Record<string, unknown>>;
  msgs[1] = { role: "assistant", content: "final", done_at: 2, blocks: [{ kind: "text", text: "final" }] };
  live["updated_at"] = 2;
  expect(ev.recordSuffix(live, 1)).toBeGreaterThan(0);
  const r1 = ev.rebuild(sid) as Record<string, unknown>;
  expect(r1["updated_at"]).toBe(2);
  const m1 = (r1["messages"] as Array<Record<string, unknown>>)[1];
  expect(m1["content"]).toBe("final");
  expect(m1["_progress"]).toBeUndefined();

  // 续写收尾：先记 [user, assistant, progress]，再截掉 progress 并修改 assistant
  const live2: Record<string, unknown> = {
    id: "s_suffix_cont", title: "T", updated_at: 1,
    messages: [
      { role: "user", content: "q" },
      { role: "assistant", content: "old" },
      { role: "assistant", content: "old+more", _progress: true },
    ],
  };
  ev.record(live2);
  const m2 = live2["messages"] as Array<Record<string, unknown>>;
  m2[1] = { role: "assistant", content: "old+more", done_at: 3 };
  m2.pop();
  live2["updated_at"] = 3;
  expect(ev.recordSuffix(live2, 1)).toBeGreaterThan(0);
  const r2 = ev.rebuild("s_suffix_cont") as Record<string, unknown>;
  const msgs2 = r2["messages"] as Array<Record<string, unknown>>;
  expect(msgs2.length).toBe(2);
  expect(msgs2[1]["content"]).toBe("old+more");
  expect(msgs2[1]["done_at"]).toBe(3);

  // 不适用时返回 null（LAST 缺失 / 下标越界）
  expect(ev.recordSuffix({ id: "s_suffix_unknown", messages: [] }, 0)).toBeNull();
  expect(ev.recordSuffix(live, 99)).toBeNull();
});
