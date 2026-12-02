/**
 * 场景 + 打开目录 + 应用信息验证（TS 单侧）：
 * /api/scene、/api/open/path、/api/app/info。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/scene-open.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "scene-open-token";
const SID_A = "s_scene_a";
const SID_B = "s_scene_b";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-scene-open-"));
const dataDir = resolve(tmpRoot, "data");
const dirA = resolve(tmpRoot, "项目甲");
const dirB = resolve(tmpRoot, "项目乙");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(dirA, { recursive: true });
mkdirSync(dirB, { recursive: true });
writeFileSync(resolve(dirA, "readme.txt"), "hi", "utf8");
writeFileSync(resolve(dirB, "x.txt"), "hi", "utf8");

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

write("config.json", { chat_context_limit: 128000, hybrid_mode: "off" });
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: SID_A, order: [SID_A, SID_B], deleted: [], saved_at: 1 });
write("session_store/" + SID_A + ".json", {
  saved_at: 1,
  session: {
    id: SID_A, title: "甲", updated_at: 5, sandbox: dirA,
    messages: [], memory: { nodes: [], edges: [] },
    kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
  },
});
write("session_store/" + SID_B + ".json", {
  saved_at: 1,
  session: {
    id: SID_B, title: "乙", updated_at: 9, sandbox: dirA,
    messages: [], memory: { nodes: [], edges: [] },
    kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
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
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- 场景 ----
  const got = await post(base, "/api/scene", { session_id: SID_A });
  const scenes = (got["scenes"] as Dict[]) ?? [];
  check("读取场景", got["ok"] === true && got["scene"] === "general"
    && scenes.length === 4 && scenes[0]?.["id"] === "general"
    && scenes.some((x) => x["id"] === "office" && x["name"] === "办公"),
    JSON.stringify(got));

  const set = await post(base, "/api/scene", { session_id: SID_A, op: "set", scene: "OFFICE" });
  check("设置场景", set["ok"] === true && set["scene"] === "office", JSON.stringify(set));
  const reread = await post(base, "/api/scene", { session_id: SID_A });
  check("场景已保存", reread["scene"] === "office", JSON.stringify(reread));

  const invalid = await post(base, "/api/scene", { session_id: SID_A, op: "set", scene: "weird" });
  check("非法场景回落通用", invalid["scene"] === "general", JSON.stringify(invalid));

  const miss = await post(base, "/api/scene", { session_id: "nope" });
  check("场景会话不存在 404", miss["__status"] === 404
    && miss["error"] === "会话不存在", JSON.stringify(miss));

  const badOp = await post(base, "/api/scene", { session_id: SID_A, op: "nope" });
  check("场景未知操作 400", badOp["__status"] === 400, JSON.stringify(badOp));

  // ---- 打开目录 ----
  const reuse = await post(base, "/api/open/path", { path: dirA });
  check("复用最近会话", reuse["ok"] === true && reuse["created"] === false
    && reuse["id"] === SID_B && reuse["path"] === dirA, JSON.stringify(reuse));

  const created = await post(base, "/api/open/path", { path: dirB });
  const sessions = (((created["sessions"] as Dict)?.["sessions"]) as Dict[]) ?? [];
  const newId = String(created["id"] ?? "");
  const newRow = sessions.find((s) => s["id"] === newId) ?? {};
  check("新目录建会话", created["ok"] === true && created["created"] === true
    && newId.startsWith("s_") && newRow["title"] === basename(dirB)
    && newRow["sandbox"] === dirB && newRow["agent_enabled"] === true,
    JSON.stringify({ id: newId, row: newRow }));

  const again = await post(base, "/api/open/path", { path: dirB });
  check("再次打开复用", again["ok"] === true && again["created"] === false
    && again["id"] === newId, JSON.stringify(again));

  const fromFile = await post(base, "/api/open/path", { path: resolve(dirB, "x.txt") });
  check("文件取所在目录", fromFile["ok"] === true && fromFile["path"] === dirB,
    JSON.stringify(fromFile));

  const missing = await post(base, "/api/open/path", { path: resolve(tmpRoot, "不存在") });
  check("目录不存在 400", missing["__status"] === 400
    && missing["error"] === "目录不存在", JSON.stringify(missing));

  // ---- 应用信息 ----
  const info = await post(base, "/api/app/info", {});
  check("应用信息", info["ok"] === true && String(info["version"] ?? "").length > 0
    && info["data_dir"] === dataDir && String(info["python"] ?? "").startsWith("bun "),
    JSON.stringify(info));

  if (failures.length) {
    console.log("FAIL scene-open");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   scene-open");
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
