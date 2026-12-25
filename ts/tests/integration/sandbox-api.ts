/**
 * /api/sandbox/* 端到端验证（TS 单侧）：目录树 / 读写 / 冲突 / 图片 / 新建改名删除 / 搜索。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/sandbox-api.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "sandbox-api-token";
const SID = "s_sandbox";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-sandbox-api-"));
const dataDir = resolve(tmpRoot, "data");
const sandbox = resolve(tmpRoot, "sandbox");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(sandbox, "sub"), { recursive: true });

const write = (rel: string, obj: unknown): void => {
  const path = resolve(dataDir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(obj, null, 2), "utf8");
};

writeFileSync(resolve(sandbox, "a.txt"), "hello\nworld\n", "utf8");
writeFileSync(resolve(sandbox, "sub", "b.md"), "# 标题\n", "utf8");
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
writeFileSync(resolve(sandbox, "img.png"), png);

write("config.json", { chat_context_limit: 128000, hybrid_mode: "off" });
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: SID, order: [SID], deleted: [], saved_at: 1 });
write("session_store/" + SID + ".json", {
  saved_at: 1,
  session: {
    id: SID, title: "沙箱", updated_at: 1, messages: [],
    memory: { nodes: [], edges: [] }, sandbox, kb_ids: [],
    scene: "general", agent_enabled: true, approval_mode: "ai",
  },
});

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
  stdout: "pipe",
  stderr: "inherit",
});

async function waitPort(): Promise<number> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, ...body }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

/** 订阅 /api/events，等初始快照到达后执行 action，等待一条 sandbox_tree 推送。 */
async function waitTreeEvent(base: string, action: () => void, timeoutMs = 5000): Promise<Dict | null> {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/events`, {
    headers: { "X-Auth-Token": TOKEN }, signal: ctrl.signal,
  });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let triggered = false;
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      const timer = setTimeout(() => ctrl.abort(), remaining);
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        clearTimeout(timer);
        return null;
      }
      clearTimeout(timer);
      if (chunk.done) return null;
      buf += dec.decode(chunk.value, { stream: true });
      if (!triggered && buf.includes("session_pending_snapshot")) {
        triggered = true;
        action();
      }
      let idx = buf.indexOf("\n\n");
      while (idx >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = frame.split("\n").find((l) => l.startsWith("data: "));
        if (line) {
          try {
            const obj = JSON.parse(line.slice(6)) as Dict;
            if (obj["type"] === "sandbox_tree") return obj;
          } catch {
            /* ignore */
          }
        }
        idx = buf.indexOf("\n\n");
      }
    }
  } finally {
    try {
      ctrl.abort();
    } catch {
      /* ignore */
    }
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const chk = await post(base, "/api/sandbox/check", { path: sandbox });
  check("check 目录存在", chk["ok"] === true && chk["path"] === sandbox, JSON.stringify(chk));
  const bad = await post(base, "/api/sandbox/check", { path: resolve(tmpRoot, "nope") });
  check("check 目录不存在", bad["ok"] === false && bad["error"] === "目录不存在", JSON.stringify(bad));

  const tr = await post(base, "/api/sandbox/tree", {});
  const tree = (tr["tree"] ?? {}) as Dict;
  const names = ((tree["children"] ?? []) as Dict[]).map((x) => x["name"]);
  check("tree 返回目录结构", tr["ok"] === true && names.includes("a.txt") && names.includes("sub"),
    JSON.stringify(names));
  check("tree 是懒加载（子目录不内嵌 children）",
    ((tree["children"] ?? []) as Dict[]).every((x) => !("children" in x)), JSON.stringify(tree));
  check("tree 返回修订号", typeof tr["rev"] === "number", JSON.stringify(tr["rev"]));
  const trSub = await post(base, "/api/sandbox/tree", { path: "sub" });
  const subTree = (trSub["tree"] ?? {}) as Dict;
  const subNames = ((subTree["children"] ?? []) as Dict[]).map((x) => x["name"]);
  check("tree 支持按目录懒加载", trSub["ok"] === true && subTree["path"] === "sub"
    && subNames.includes("b.md"), JSON.stringify(trSub));
  const trBad = await post(base, "/api/sandbox/tree", { path: "../" });
  check("tree 越界路径报错", trBad["ok"] === false, JSON.stringify(trBad));
  const fl = await post(base, "/api/sandbox/files", {});
  const flFiles = (fl["files"] ?? []) as string[];
  check("files 返回扁平文件列表", fl["ok"] === true && flFiles.includes("a.txt")
    && flFiles.includes("sub/b.md"), JSON.stringify(fl));

  const file = await post(base, "/api/sandbox/file", { path: "a.txt" });
  check("读取文本", file["ok"] === true && file["text"] === "hello\nworld\n"
    && file["encoding"] === "utf-8", JSON.stringify(file));

  const saved = await post(base, "/api/sandbox/save", { path: "a.txt", content: "改过\n" });
  check("保存文本", saved["ok"] === true && saved["path"] === "a.txt", JSON.stringify(saved));
  const reread = await post(base, "/api/sandbox/file", { path: "a.txt" });
  check("保存后读回", reread["text"] === "改过\n", String(reread["text"]));

  const conflict = await post(base, "/api/sandbox/save", {
    path: "a.txt", content: "冲突", base_mtime: 0,
  });
  check("mtime 冲突不覆盖", conflict["ok"] === false && conflict["conflict"] === true,
    JSON.stringify(conflict));

  const raw = await fetch(`${base}/api/sandbox/raw`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, path: "img.png" }),
  });
  check("图片 Content-Type", String(raw.headers.get("Content-Type")) === "image/png",
    String(raw.headers.get("Content-Type")));
  const rawBytes = new Uint8Array(await raw.arrayBuffer());
  check("图片字节一致", rawBytes.length === png.length && rawBytes[0] === 0x89,
    `${rawBytes.length}`);

  const mk = await post(base, "/api/sandbox/new", { path: "dir1", dir: true });
  check("新建目录", mk["ok"] === true, JSON.stringify(mk));
  const mkf = await post(base, "/api/sandbox/new", { path: "dir1/f.txt" });
  check("新建文件", mkf["ok"] === true, JSON.stringify(mkf));
  const dup = await post(base, "/api/sandbox/new", { path: "dir1/f.txt" });
  check("重复新建报错", dup["ok"] === false && String(dup["error"]).startsWith("已存在"),
    JSON.stringify(dup));

  const rn = await post(base, "/api/sandbox/rename", { path: "dir1/f.txt", name: "g.txt" });
  check("重命名", rn["ok"] === true, JSON.stringify(rn));
  const badRn = await post(base, "/api/sandbox/rename", { path: "dir1/g.txt", name: "a/b" });
  check("非法名称报错", badRn["ok"] === false, JSON.stringify(badRn));

  const del = await post(base, "/api/sandbox/delete", { path: "dir1", recursive: true });
  check("删除目录", del["ok"] === true, JSON.stringify(del));
  const delRoot = await post(base, "/api/sandbox/delete", { path: "." });
  check("不能删根目录", delRoot["ok"] === false, JSON.stringify(delRoot));

  const se = await post(base, "/api/sandbox/search", { pattern: "hello|改过" });
  check("搜索文本", se["ok"] === true && String(se["text"]).includes("改过"),
    JSON.stringify(se));
  const seBad = await post(base, "/api/sandbox/search", { pattern: "" });
  check("空搜索报错", seBad["ok"] === false, JSON.stringify(seBad));

  // ---- move / copy ----
  writeFileSync(resolve(sandbox, "mv.txt"), "mv\n", "utf8");
  const mv = await post(base, "/api/sandbox/move", { from: "mv.txt", to: "sub" });
  check("move 返回新路径", mv["ok"] === true && mv["path"] === "sub/mv.txt", JSON.stringify(mv));
  check("move 文件已移动", existsSync(resolve(sandbox, "sub", "mv.txt"))
    && !existsSync(resolve(sandbox, "mv.txt")));
  const tr2 = await post(base, "/api/sandbox/tree", {});
  const top2 = ((tr2["tree"] as Dict)["children"] as Dict[]).map((x) => x["name"]);
  check("move 后目录树已刷新", !top2.includes("mv.txt"), JSON.stringify(top2));

  writeFileSync(resolve(sandbox, "dupe.txt"), "a\n", "utf8");
  writeFileSync(resolve(sandbox, "sub", "dupe.txt"), "b\n", "utf8");
  const mvDup = await post(base, "/api/sandbox/move", { from: "sub/dupe.txt", to: "." });
  check("move 目标重名 409", mvDup["ok"] === false && mvDup["__status"] === 409,
    JSON.stringify(mvDup));
  const mvSelf = await post(base, "/api/sandbox/move", { from: "sub/mv.txt", to: "sub" });
  check("move 同目录不变", mvSelf["ok"] === true && mvSelf["unchanged"] === true,
    JSON.stringify(mvSelf));
  mkdirSync(resolve(sandbox, "d1", "inner"), { recursive: true });
  const mvSub = await post(base, "/api/sandbox/move", { from: "d1", to: "d1/inner" });
  check("move 目录进自身子目录报错", mvSub["ok"] === false, JSON.stringify(mvSub));

  const cp = await post(base, "/api/sandbox/copy", { from: "a.txt", to: "sub" });
  check("copy 新路径", cp["ok"] === true && cp["path"] === "sub/a.txt"
    && cp["renamed"] === false, JSON.stringify(cp));
  check("copy 内容一致", existsSync(resolve(sandbox, "sub", "a.txt"))
    && readFileSync(resolve(sandbox, "sub", "a.txt"), "utf8") === "改过\n");
  const cp2 = await post(base, "/api/sandbox/copy", { from: "a.txt", to: "sub" });
  check("copy 重名自动改名", cp2["ok"] === true && cp2["path"] === "sub/a copy.txt"
    && cp2["renamed"] === true, JSON.stringify(cp2));
  const cpRoot = await post(base, "/api/sandbox/copy", { from: ".", to: "sub" });
  check("copy 根目录报错", cpRoot["ok"] === false, JSON.stringify(cpRoot));
  const cpSub = await post(base, "/api/sandbox/copy", { from: "d1", to: "d1/inner" });
  check("copy 目录进自身子目录报错", cpSub["ok"] === false, JSON.stringify(cpSub));

  // ---- Phase 3：IDE 写路径全部登记 ChangeSet（save/new/rename/delete/move/copy） ----
  const chgRes = await fetch(`${base}/api/changes?session_id=${SID}&limit=50`, {
    headers: { "X-Auth-Token": TOKEN },
  });
  const chgBody = await chgRes.json() as Dict;
  const chgRows = (chgBody["changes"] as Dict[]) ?? [];
  const fileInTool = (tool: string, rel: string): Dict | undefined => {
    for (const c of chgRows) {
      if (c["tool"] !== tool) continue;
      const hit = (((c["files"] as Dict[]) ?? []).find((f) => f["rel_path"] === rel));
      if (hit) return hit;
    }
    return undefined;
  };
  check("IDE save 产生 ChangeSet", Boolean(saved["token"])
    && Boolean(fileInTool("save", "a.txt")), JSON.stringify(fileInTool("save", "a.txt")));
  check("IDE new 产生 ChangeSet", Boolean(mkf["token"])
    && fileInTool("new", "dir1/f.txt")?.["op"] === "add", JSON.stringify(fileInTool("new", "dir1/f.txt")));
  check("IDE rename 产生 rename ChangeSet", Boolean(rn["token"])
    && fileInTool("rename", "dir1/g.txt")?.["op"] === "rename",
  JSON.stringify(fileInTool("rename", "dir1/g.txt")));
  check("IDE delete 递归目录产生 ChangeSet", Boolean(del["token"])
    && fileInTool("delete", "dir1/g.txt")?.["op"] === "delete",
  JSON.stringify(fileInTool("delete", "dir1/g.txt")));
  check("IDE move 产生 rename ChangeSet", Boolean(mv["token"])
    && fileInTool("move", "sub/mv.txt")?.["op"] === "rename",
  JSON.stringify(fileInTool("move", "sub/mv.txt")));
  check("IDE copy 产生 add ChangeSet", Boolean(cp["token"])
    && fileInTool("copy", "sub/a.txt")?.["op"] === "add",
  JSON.stringify(fileInTool("copy", "sub/a.txt")));

  // ---- session_agent ----
  const sa = await post(base, "/api/session/agent", {
    id: SID, agent_enabled: false, approval_mode: "full",
  });
  const saSess = ((sa["sessions"] as Dict)?.["sessions"] as Dict[] ?? [])[0] ?? {};
  check("session_agent 成功", sa["ok"] === true
    && saSess["agent_enabled"] === false && saSess["approval_mode"] === "full",
    JSON.stringify(sa));
  check("session_agent 返回 context", sa["context"] !== undefined, JSON.stringify(sa["context"]));
  const saBad = await post(base, "/api/session/agent", {
    id: SID, sandbox: resolve(tmpRoot, "nope"),
  });
  check("session_agent 沙箱不存在 400", saBad["__status"] === 400, JSON.stringify(saBad));
  const saNo = await post(base, "/api/session/agent", { id: "nope" });
  check("session_agent 会话不存在 404", saNo["__status"] === 404, JSON.stringify(saNo));

  // ---- 规则 / 预设 ----
  const rl = await post(base, "/api/agent/rules", {});
  const presets = (rl["presets"] ?? []) as Dict[];
  check("rules 返回路径与预设", rl["ok"] === true
    && rl["path"] === resolve(sandbox, ".gm", "agent-rules.json")
    && rl["exists"] === false
    && String(rl["global_path"]).endsWith("agent-rules.json")
    && presets.length === 3 && presets[0]?.["id"] === "standard",
  JSON.stringify({ path: rl["path"], presets: presets.map((x) => x["id"]) }));
  const ap = await post(base, "/api/agent/rules_preset", { preset: "standard" });
  check("预设写入全局规则", ap["ok"] === true
    && existsSync(resolve(dataDir, "agent-rules.json")), JSON.stringify(ap));
  const rl2 = await post(base, "/api/agent/rules", {});
  const gr = (rl2["global_rules"] ?? {}) as Dict;
  check("rules 读到全局规则", rl2["global_exists"] === true
    && ((gr["allow"] ?? []) as unknown[]).includes("docs/**"),
  JSON.stringify(rl2["global_rules"]));
  const apBad = await post(base, "/api/agent/rules_preset", { preset: "nope" });
  check("未知预设 400", apBad["__status"] === 400, JSON.stringify(apBad));
  const cl = await post(base, "/api/agent/rules_preset", { preset: "clear" });
  check("清空全局规则并备份", cl["ok"] === true && cl["cleared"] === true
    && !existsSync(resolve(dataDir, "agent-rules.json"))
    && String(cl["backup"]).includes(".bak"), JSON.stringify(cl));

  // ---- VS Code 只读导入 ----
  const vs = await post(base, "/api/vscode/import", {});
  const vsPaths = (vs["paths"] ?? {}) as Dict;
  check("vscode import 结构", vs["ok"] === true
    && typeof ((vs["settings"] ?? {}) as Dict)["_count"] === "number"
    && Array.isArray(vs["extensions"])
    && typeof vsPaths["settings"] === "string"
    && typeof vsPaths["keybindings"] === "string"
    && typeof vsPaths["extensions"] === "string",
  JSON.stringify(vs).slice(0, 300));

  // ---- IDE 内联补全（路由层：上下文 / 限流 / 配置缺失） ----
  const icNoCtx = await post(base, "/api/ide/complete", {});
  check("complete 缺上下文 400", icNoCtx["__status"] === 400
    && icNoCtx["error"] === "没有上下文", JSON.stringify(icNoCtx));
  const ic1 = await post(base, "/api/ide/complete", {
    path: "a.py", language: "python", prefix: "print(", suffix: ")",
  });
  check("complete 未配置轻量模型", ic1["ok"] === false && ic1["error"] === "未配置轻量模型"
    && Array.isArray(ic1["texts"]), JSON.stringify(ic1));
  const ic2 = await post(base, "/api/ide/complete", {
    path: "a.py", language: "python", prefix: "print(", suffix: ")",
  });
  check("complete 限流 429", ic2["__status"] === 429
    && ic2["error"] === "请求过于频繁", JSON.stringify(ic2));

  // ---- AI 审阅（路由层：无改动 / 非仓库） ----
  const rvAi = await post(base, "/api/ide/review", { scope: "ai", items: [] });
  check("review 无改动 400", rvAi["__status"] === 400
    && String(rvAi["error"]).includes("没有可审查"), JSON.stringify(rvAi));
  const rvGit = await post(base, "/api/ide/review", { scope: "git" });
  check("review 非仓库 400", rvGit["__status"] === 400, JSON.stringify(rvGit));

  // ---- Git 面板（路由层：非仓库 / 二次确认 / 非法动作） ----
  const gs = await post(base, "/api/git/status", {});
  check("git status 非仓库", gs["ok"] === false && gs["repo"] === false, JSON.stringify(gs));
  const gst = await post(base, "/api/git/stage", { path: "a.txt" });
  check("git stage 非仓库 400", gst["__status"] === 400, JSON.stringify(gst));
  const gcl = await post(base, "/api/git/clean", {});
  check("git clean 需确认 400", gcl["__status"] === 400
    && String(gcl["error"]).includes("二次确认"), JSON.stringify(gcl));
  const grs = await post(base, "/api/git/reset", { mode: "hard" });
  check("git reset hard 需确认 400", grs["__status"] === 400
    && String(grs["error"]).includes("输入确认"), JSON.stringify(grs));
  const gb = await post(base, "/api/git/branch", { action: "nope" });
  check("git branch 非法动作 400", gb["__status"] === 400, JSON.stringify(gb));

  const noSess = await post(base, "/api/sandbox/tree", { session_id: "nope" });
  check("会话不存在 404", noSess["__status"] === 404, JSON.stringify(noSess));

  // ---- watcher：外部创建文件后推送 sandbox_tree 事件，并失效受影响目录缓存 ----
  const ev = await waitTreeEvent(base, () => {
    writeFileSync(resolve(sandbox, "watched.txt"), "watch\n", "utf8");
  });
  check("watcher 推送 sandbox_tree 事件", !!ev && ev["root"] === sandbox
    && Array.isArray(ev["dirs"]) && (ev["dirs"] as string[]).includes("")
    && Array.isArray(ev["changed"]) && (ev["changed"] as string[]).includes("watched.txt"),
  JSON.stringify(ev));
  const trWatch = await post(base, "/api/sandbox/tree", {});
  const watchNames = ((trWatch["tree"] as Dict)["children"] as Dict[]).map((x) => x["name"]);
  check("watcher 事件后目录树缓存已失效", watchNames.includes("watched.txt"),
    JSON.stringify(watchNames));

  if (failures.length) {
    console.log("FAIL sandbox-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   sandbox-api");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
