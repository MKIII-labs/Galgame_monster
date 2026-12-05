/**
 * 设置密钥脱敏回归：
 * - /api/settings?op=current 只返回 ***；
 * - patch 里的 *** 表示保持不变，空字符串表示清除；
 * - presets / search_engine_keys 深合并时保留旧密钥。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/settings-secrets.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;
const TOKEN = "settings-secrets-token";
const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-settings-secrets-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });
const configPath = resolve(dataDir, "config.json");
writeFileSync(configPath, JSON.stringify({
  chat_url: "https://api.example.com",
  chat_model: "m",
  chat_api_key: "sk-chat",
  search_api_key: "sk-search",
  light_api_key: "sk-light",
  search_engine_keys: { firecrawl: "fc-old", youcom: "" },
  chat_presets: {
    one: { url: "https://one.example.com", model: "m1", api_key: "sk-preset-one" },
  },
}), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");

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
    if (m) { reader.releaseLock(); return Number(m[1]); }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}
function cfg(): Dict {
  return JSON.parse(readFileSync(configPath, "utf8")) as Dict;
}
function preset(name: string): Dict {
  return ((cfg()["chat_presets"] as Dict)?.[name] ?? {}) as Dict;
}
function engine(name: string): string {
  return String(((cfg()["search_engine_keys"] as Dict)?.[name]) ?? "");
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  async function post(body: Dict): Promise<Dict> {
    const res = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return await res.json() as Dict;
  }

  const cur = await post({ op: "current" });
  const raw = JSON.stringify(cur);
  check("settings 不含真实 key", !raw.includes("sk-chat") && !raw.includes("sk-search")
    && !raw.includes("sk-light") && !raw.includes("sk-preset-one") && !raw.includes("fc-old"));
  const curCfg = (cur["config"] ?? {}) as Dict;
  check("chat key 脱敏", curCfg["chat_api_key"] === "***", JSON.stringify(curCfg["chat_api_key"]));
  check("engine key 脱敏", ((curCfg["search_engine_keys"] as Dict) ?? {})["firecrawl"] === "***");
  check("preset key 脱敏", (((curCfg["chat_presets"] as Dict) ?? {})["one"] as Dict)["api_key"] === "***");

  let r = await post({ op: "save", patch: { chat_api_key: "***", light_api_key: "***" } });
  check("*** 保存成功", r["ok"] === true, JSON.stringify(r));
  check("*** 保留 chat key", cfg()["chat_api_key"] === "sk-chat", String(cfg()["chat_api_key"]));
  check("*** 保留 light key", cfg()["light_api_key"] === "sk-light", String(cfg()["light_api_key"]));

  r = await post({ op: "save", patch: { search_engine_keys: { firecrawl: "***", youcom: "yc-new" } } });
  check("引擎 *** 保存成功", r["ok"] === true, JSON.stringify(r));
  check("引擎 *** 保留旧 key", engine("firecrawl") === "fc-old", engine("firecrawl"));
  check("引擎新 key 写入", engine("youcom") === "yc-new", engine("youcom"));

  r = await post({ op: "save", patch: {
    chat_presets: {
      one: { url: "https://one.example.com", model: "m1", api_key: "***" },
      two: { url: "https://two.example.com", model: "m2", api_key: "sk-preset-two" },
    },
  } });
  check("预设 *** 保存成功", r["ok"] === true, JSON.stringify(r));
  check("预设 *** 保留旧 key", preset("one")["api_key"] === "sk-preset-one", JSON.stringify(preset("one")));
  check("新预设 key 写入", preset("two")["api_key"] === "sk-preset-two", JSON.stringify(preset("two")));

  r = await post({ op: "save", patch: { chat_api_key: "", search_api_key: "" } });
  check("空字符串保存成功", r["ok"] === true, JSON.stringify(r));
  check("空字符串清除 chat key", cfg()["chat_api_key"] === "", String(cfg()["chat_api_key"]));
  check("空字符串清除 search key", cfg()["search_api_key"] === "", String(cfg()["search_api_key"]));

  if (failures.length) {
    console.log(`FAIL settings-secrets\n  - ${failures.join("\n  - ")}`);
    proc.kill();
    process.exit(1);
  }
  console.log("ok   settings-secrets");
  proc.kill();
  await Bun.sleep(400);
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 交给系统清理 */ }
}

await main();
