/**
 * IDE 调试器（Node/CDP）+ 代码库索引（关键词）接口验证。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/debug-codeindex-api.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "debug-ci-token";
const SID = "s_debug_ci";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-debug-ci-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(resolve(box, "lib"), { recursive: true });

writeFileSync(resolve(box, "app.js"), [
  "const x = 1;",
  "function add(a, b) { return a + b; }",
  "console.log(add(x, 2));",
  "",
].join("\n"), "utf8");
writeFileSync(resolve(box, "lib/util.ts"), [
  "export function toolGroupOpen(name: string): boolean {",
  "  return name.startsWith('tool_');",
  "}",
  "",
  "export function closeToolGroup(name: string): void {",
  "  console.log(name);",
  "}",
  "",
].join("\n"), "utf8");
writeFileSync(resolve(box, "main.py"), "print('hi')\n", "utf8");
writeFileSync(resolve(tmpRoot, "outside.js"), "console.log(1);\n", "utf8");

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000, codeindex_enabled: true,
}, null, 2), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }, null, 2), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }, null, 2),
  "utf8",
);
writeFileSync(
  resolve(dataDir, "session_store", `${SID}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID, title: "IDE", updated_at: 1, messages: [],
      use_memory: false, use_profile: false, scene: "general",
      sandbox: box, agent_enabled: true, approval_mode: "full",
    },
  }, null, 2),
  "utf8",
);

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
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function pollState(base: string): Promise<Dict> {
  const deadline = Date.now() + 15_000;
  let last: Dict = {};
  while (Date.now() < deadline) {
    last = await post(base, "/api/debug/state", {});
    if (last["paused"] === true) return last;
    await Bun.sleep(150);
  }
  return last;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---- 调试器：无会话 ----
  const idle = await post(base, "/api/debug/state", {});
  check("空状态", idle["ok"] === true && idle["running"] === false
    && idle["paused"] === false && (idle["frames"] as unknown[]).length === 0
    && idle["language"] === "", JSON.stringify(idle));

  const noSess = await post(base, "/api/debug/action", { action: "next" });
  check("无会话动作", noSess["ok"] === false
    && noSess["error"] === "没有进行中的调试会话", JSON.stringify(noSess));

  // ---- 调试器：Node ----
  const outside = await post(base, "/api/debug/start", { program: "../outside.js" });
  check("程序越界 400", outside["__status"] === 400
    && String(outside["error"]).includes("程序必须位于沙箱内"), JSON.stringify(outside));

  const missing = await post(base, "/api/debug/start", { program: "nope.js" });
  check("程序不存在 400", missing["__status"] === 400
    && String(missing["error"]).includes("程序必须位于沙箱内"), JSON.stringify(missing));

  const started = await post(base, "/api/debug/start", {
    program: "app.js", breakpoints: { "app.js": [2] },
  });
  check("启动 Node 调试", started["ok"] === true && started["language"] === "node"
    && started["program"] === "app.js", JSON.stringify(started));

  if (started["ok"] === true) {
    const paused = await pollState(base);
    const frames = (paused["frames"] as Dict[]) ?? [];
    check("断点命中", paused["ok"] === true && paused["paused"] === true
      && paused["running"] === true && frames.length >= 1
      && frames[0]?.["path"] === "app.js" && Number(frames[0]?.["line"]) === 2,
      JSON.stringify({ paused, frames }));

    const evaluated = await post(base, "/api/debug/evaluate", { expression: "1+1" });
    check("求值", evaluated["ok"] === true && evaluated["value"] === "2",
      JSON.stringify(evaluated));

    const bps = await post(base, "/api/debug/breakpoints", {
      breakpoints: { "app.js": [1, 3] },
    });
    check("更新断点", bps["ok"] === true, JSON.stringify(bps));

    const nexted = await post(base, "/api/debug/action", { action: "next" });
    check("单步", nexted["ok"] === true, JSON.stringify(nexted));

    const cont = await post(base, "/api/debug/action", { action: "continue" });
    check("继续", cont["ok"] === true, JSON.stringify(cont));

    const stopped = await post(base, "/api/debug/stop", {});
    check("停止调试", stopped["ok"] === true, JSON.stringify(stopped));
    const after = await post(base, "/api/debug/state", {});
    check("停止后不再运行", after["running"] === false
      && after["paused"] === false, JSON.stringify(after));
  }

  // Python：本机没有 debugpy 时返回安装提示；装了则能启动（随后停掉）
  const py = await post(base, "/api/debug/start", { program: "main.py" });
  if (py["ok"] === true) {
    check("Python 调试启动", py["language"] === "python", JSON.stringify(py));
    await post(base, "/api/debug/stop", {});
  } else {
    check("debugpy 未安装提示", py["__status"] === 400
      && String(py["error"]).includes("debugpy"), JSON.stringify(py));
  }

  // ---- 代码库索引 ----
  const status0 = await post(base, "/api/codeindex/status", {});
  check("索引初始状态", status0["ok"] === true && status0["state"] === "idle"
    && status0["model_ready"] === false
    && (status0["limits"] as Dict)?.["enabled"] === true, JSON.stringify(status0));

  const rebuilt = await post(base, "/api/codeindex/reindex", { background: false });
  check("同步重建索引", rebuilt["ok"] === true && rebuilt["state"] === "ready"
    && Number(rebuilt["files"]) >= 3 && Number(rebuilt["chunks"]) >= 2,
    JSON.stringify(rebuilt));

  const status1 = await post(base, "/api/codeindex/status", {});
  check("索引就绪状态", status1["state"] === "ready" && Number(status1["files"]) >= 3,
    JSON.stringify(status1));

  const hit = await post(base, "/api/codeindex/search", { query: "toolGroupOpen" });
  const items = (hit["items"] as Dict[]) ?? [];
  check("关键词检索", hit["ok"] === true && hit["fallback"] === true
    && items.length >= 1 && items[0]?.["path"] === "lib/util.ts"
    && items[0]?.["symbol"] === "toolGroupOpen" && items[0]?.["keyword"] === true
    && String(items[0]?.["snippet"]).includes("toolGroupOpen"), JSON.stringify(hit));

  const noQuery = await post(base, "/api/codeindex/search", { query: "  " });
  check("缺 query 400", noQuery["__status"] === 400
    && noQuery["error"] === "缺少 query", JSON.stringify(noQuery));

  const none = await post(base, "/api/codeindex/search", { query: "zzzz_not_exist_qqq" });
  check("无命中", none["ok"] === true
    && ((none["items"] as unknown[]) ?? []).length === 0, JSON.stringify(none));

  const bg = await post(base, "/api/codeindex/reindex", {});
  check("后台重建", bg["ok"] === true
    && ["running", "ready"].includes(String(bg["state"])), JSON.stringify(bg));
  const deadline = Date.now() + 20_000;
  let final: Dict = bg;
  while (Date.now() < deadline && final["state"] === "running") {
    await Bun.sleep(200);
    final = await post(base, "/api/codeindex/status", {});
  }
  check("后台重建完成", final["state"] === "ready"
    && Number(final["files"]) >= 3, JSON.stringify(final));

  const idxDir = resolve(dataDir, "codeindex");
  let cacheFiles = 0;
  try {
    cacheFiles = readdirSync(idxDir).filter((n) => n.endsWith(".json")).length;
  } catch {
    cacheFiles = 0;
  }
  check("索引落盘", cacheFiles === 1 && existsSync(idxDir), String(cacheFiles));

  if (failures.length) {
    console.log("FAIL debug-codeindex-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   debug-codeindex-api");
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
