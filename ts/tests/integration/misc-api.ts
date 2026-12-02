/**
 * 杂项接口验证（TS 单侧）：/api/compose、/api/market、/api/storage/maintenance、
 * /api/health、/api/open/folder 的错误分支。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/misc-api.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "misc-api-token";
const SID = "s_misc";
const ORPHAN = "s_orphan";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-misc-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });

function write(rel: string, obj: unknown): void {
  const p = resolve(dataDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2), "utf8");
}

const SNAP = {
  id: SID,
  title: "维护测试",
  updated_at: 1,
  messages: [{ role: "user", content: "x" }],
  memory: { nodes: [], edges: [] },
  kb_ids: [], use_memory: true, use_profile: true, ai_write: true,
};

write("config.json", { chat_context_limit: 128000, hybrid_mode: "off" });
write("user_profile.json", { rules: [] });
write("sessions/index.json", { current: SID, order: [SID], deleted: [], saved_at: 100 });
write("session_store/" + SID + ".json", { saved_at: 100, session: SNAP });

// 造一个 64KB 以上的事件文件：baseline 之后全是空追加（ts 早于 saved_at，属于可压缩历史）
const lines: string[] = [JSON.stringify({ ts: 1, seq: 1, type: "session/baseline", session: SNAP })];
for (let i = 0; i < 6000; i += 1) {
  lines.push(JSON.stringify({ ts: 2, seq: 2 + i, type: "message/append_content", index: 0, text: "" }));
}
const evDir = resolve(dataDir, "sessions", SID);
mkdirSync(evDir, { recursive: true });
writeFileSync(resolve(evDir, "events.jsonl"), lines.join("\n") + "\n", "utf8");

// 孤儿事件目录：最后一条事件早于聚合 saved_at，可清理
const orphDir = resolve(dataDir, "sessions", ORPHAN);
mkdirSync(orphDir, { recursive: true });
writeFileSync(
  resolve(orphDir, "events.jsonl"),
  JSON.stringify({ ts: 1, seq: 1, type: "session/created", session: { id: ORPHAN } }) + "\n",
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
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function get(base: string, path: string): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    headers: { "X-Auth-Token": TOKEN },
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- compose（不配置密钥，只覆盖校验与降级）----
  const empty = await post(base, "/api/compose", { text: "  " });
  check("空输入", empty["ok"] === false && empty["error"] === "empty"
    && empty["message"] === "输入内容为空", JSON.stringify(empty));
  const badAction = await post(base, "/api/compose", { text: "改一下", action: "nope" });
  check("不支持的动作", badAction["ok"] === false && badAction["error"] === "bad_action",
    JSON.stringify(badAction));
  const noKey = await post(base, "/api/compose", { text: "改一下", action: "polish" });
  check("没有密钥", noKey["ok"] === false && noKey["error"] === "no_key", JSON.stringify(noKey));
  const translate = await post(base, "/api/compose", {
    text: "你好", action: "translate", target_lang: "日文",
  });
  check("翻译没密钥", translate["ok"] === false && translate["error"] === "no_key",
    JSON.stringify(translate));

  // ---- market ----
  const official = await post(base, "/api/market", { op: "official" });
  check("随包插件索引", official["ok"] === true && official["source"] === "local"
    && Array.isArray(official["items"]), JSON.stringify(official));
  const marketBad = await post(base, "/api/market", { op: "nope" });
  check("市场未知操作 400", marketBad["__status"] === 400, JSON.stringify(marketBad));

  // ---- storage/maintenance（预演）----
  const beforeSize = statSync(resolve(evDir, "events.jsonl")).size;
  const dry = await post(base, "/api/storage/maintenance", { apply: false });
  const events = (dry["events"] as Dict) ?? {};
  const orph = (dry["orphans"] as Dict) ?? {};
  check("维护预演", dry["ok"] === true && dry["apply"] === false
    && events["candidates"] === 1 && Number(events["before"] ?? 0) === beforeSize
    && Number(events["after"] ?? 0) < beforeSize
    && Number(events["saved"] ?? 0) === 0
    && orph["count"] === 1 && Number(orph["bytes"] ?? 0) > 0,
    JSON.stringify({ events, orph }));

  // ---- storage/maintenance（执行）----
  const applied = await post(base, "/api/storage/maintenance", { apply: true });
  const backup = String(applied["backup"] ?? "");
  check("维护执行", applied["ok"] === true && applied["done"] === 1
    && applied["moved"] === 1 && backup.includes("event_prune_backup")
    && existsSync(backup), JSON.stringify(applied));
  const afterSize = statSync(resolve(evDir, "events.jsonl")).size;
  check("事件已压缩", afterSize < 64 * 1024 && afterSize < beforeSize,
    `${beforeSize} -> ${afterSize}`);
  const rewritten = readFileSync(resolve(evDir, "events.jsonl"), "utf8");
  check("写回基线", rewritten.includes("session/baseline")
    && !rewritten.includes("message/append_content"), rewritten.slice(0, 120));
  check("孤儿目录已移走", !existsSync(orphDir));
  check("备份文件存在", existsSync(resolve(backup, SID + "-events.jsonl")));

  // ---- health ----
  const health = await get(base, "/api/health");
  check("健康指标", health["ok"] === true
    && ((health["storage"] as Dict)?.["sessions"]) === 1
    && ((health["runtime"] as Dict)?.["active_streams"]) === 0
    && JSON.stringify(health["timing"]) === "{}", JSON.stringify(health));

  // ---- open/folder（只测错误分支，避免真的弹出资源管理器）----
  const noPath = await post(base, "/api/open/folder", { path: "" });
  check("缺路径 400", noPath["__status"] === 400
    && noPath["error"] === "缺少目录路径", JSON.stringify(noPath));
  const notFound = await post(base, "/api/open/folder", { path: resolve(tmpRoot, "nope") });
  check("目录不存在 404", notFound["__status"] === 404
    && notFound["error"] === "目录不存在", JSON.stringify(notFound));
  const notSandbox = await post(base, "/api/open/folder", { path: tmpRoot });
  check("非沙箱目录 403", notSandbox["__status"] === 403
    && notSandbox["error"] === "只能打开当前会话用过的目录", JSON.stringify(notSandbox));

  // ---- window/theme（没有应用窗口时返回 ok:false，但不能报错）----
  const theme = await post(base, "/api/window/theme", { theme: "dark", bg: "#101010" });
  check("窗口标题栏配色", theme["__status"] === 200
    && typeof theme["ok"] === "boolean", JSON.stringify(theme));
  const themeEmpty = await post(base, "/api/window/theme", {});
  check("窗口配色缺参数", themeEmpty["__status"] === 200
    && typeof themeEmpty["ok"] === "boolean", JSON.stringify(themeEmpty));

  if (failures.length) {
    console.log("FAIL misc-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   misc-api");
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
