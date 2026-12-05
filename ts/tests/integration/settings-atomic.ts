/**
 * 设置原子保存：/api/settings op=save_all 一次写 config + profile；
 * 配置校验失败时不能把 profile 写进去。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/settings-atomic.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "settings-atomic-token";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-settings-atomic-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({ theme: "light" }), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ manual: "old" }), "utf8");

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

async function post(base: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return await res.json() as Dict;
}

function readJson(name: string): Dict {
  return JSON.parse(readFileSync(resolve(dataDir, name), "utf8")) as Dict;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const ok = await post(base, {
    op: "save_all",
    config: { theme: "dark", chat_context_limit: 64000 },
    profile: { manual: "new", rules: [{ text: "规则一", enabled: true }] },
  });
  check("save_all 成功", ok["ok"] === true, JSON.stringify(ok));
  const cfg = readJson("config.json");
  const profile = readJson("user_profile.json");
  check("配置已写入", cfg["theme"] === "dark" && cfg["chat_context_limit"] === 64000,
    JSON.stringify(cfg));
  check("用户规则已写入", profile["manual"] === "new"
    && Array.isArray(profile["rules"]) && profile["rules"].length === 1,
  JSON.stringify(profile));

  const bad = await post(base, {
    op: "save_all",
    config: { chat_context_limit: -5 },
    profile: { manual: "should-not-save" },
  });
  check("非法配置被拒绝", bad["ok"] === false, JSON.stringify(bad));
  check("失败时不写用户规则", readJson("user_profile.json")["manual"] === "new",
    JSON.stringify(readJson("user_profile.json")));

  // 并发保存：串行队列必须把四个不同的键都合并进去，不能互相覆盖
  const concurrent = await Promise.all([
    post(base, { op: "save", config: { ide_ai_complete: false } }),
    post(base, { op: "save", config: { agent_auto_continue: 1 } }),
    post(base, { op: "save", config: { ide_autosave: "afterDelay" } }),
    post(base, { op: "save", config: { ui_mode: "ide" } }),
  ]);
  check("并发保存全部成功", concurrent.every((r) => r["ok"] === true),
    JSON.stringify(concurrent));
  const merged = readJson("config.json");
  check("并发保存无丢失",
    merged["ide_ai_complete"] === false
    && merged["agent_auto_continue"] === 1
    && merged["ide_autosave"] === "afterDelay"
    && merged["ui_mode"] === "ide",
    JSON.stringify({
      ai: merged["ide_ai_complete"], auto: merged["agent_auto_continue"],
      save: merged["ide_autosave"], mode: merged["ui_mode"],
    }));

  if (failures.length) {
    console.log("FAIL settings-atomic");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   settings-atomic");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try { proc.kill(); } catch { /* ignore */ }
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

void main();
