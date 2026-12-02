/**
 * 设置中心接口验证（TS 单侧）：
 * /api/settings 的 current / validate / save / history / diff / rollback。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/settings-api.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "settings-api-token";

const tmpRoot = mkdtempSync(resolve(tmpdir(), "gm-settings-api-"));
const dataDir = resolve(tmpRoot, "data");
mkdirSync(dataDir, { recursive: true });

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  theme: "light",
  chat_api_key: "sk-a",
  chat_presets: { p1: { url: "https://x/v1", api_key: "sk-p1", model: "m" } },
}), "utf8");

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
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function savedConfig(): Dict {
  try {
    return JSON.parse(readFileSync(resolve(dataDir, "config.json"), "utf8")) as Dict;
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  const cur = await post(base, { op: "current" });
  check("读取当前配置", cur["ok"] === true && cur["version"] === 2
    && cur["level"] === "advanced"
    && (cur["config"] as Dict)?.["theme"] === "light", JSON.stringify(cur));

  const valBad = await post(base, { op: "validate", config: { settings_level: "weird" } });
  check("校验非法值", valBad["ok"] === false
    && ((valBad["errors"] as Dict[]) ?? []).some((e) => e["key"] === "settings_level"),
    JSON.stringify(valBad));

  const valOk = await post(base, { op: "validate", config: { chat_context_limit: 200000 } });
  check("校验合法值", valOk["ok"] === true
    && ((valOk["errors"] as unknown[]) ?? []).length === 0, JSON.stringify(valOk));

  const saveBad = await post(base, { op: "save", patch: { chat_context_limit: -5 } });
  check("保存非法值 400", saveBad["__status"] === 400 && saveBad["ok"] === false
    && String(saveBad["error"]).includes("chat_context_limit"), JSON.stringify(saveBad));
  check("非法保存未落盘", savedConfig()["chat_context_limit"] === undefined,
    JSON.stringify(savedConfig()));

  const save1 = await post(base, { op: "save", patch: { theme: "dark", chat_context_limit: 64000 } });
  const hid1 = String(save1["history_id"] ?? "");
  check("保存改动", save1["ok"] === true && Boolean(hid1)
    && JSON.stringify(save1["changed"]) === JSON.stringify(["theme", "chat_context_limit"]),
    JSON.stringify(save1));
  check("配置已写盘", savedConfig()["theme"] === "dark", JSON.stringify(savedConfig()));

  const noop = await post(base, { op: "save", patch: { theme: "dark" } });
  check("无改动不产生历史", noop["ok"] === true && noop["history_id"] === ""
    && ((noop["changed"] as unknown[]) ?? []).length === 0, JSON.stringify(noop));

  const hist = await post(base, { op: "history" });
  const items = (hist["items"] as Dict[]) ?? [];
  check("历史列表", hist["ok"] === true && hist["limit"] === 50 && items.length === 1
    && items[0]?.["id"] === hid1 && Array.isArray(items[0]?.["changed"])
    && !("config" in (items[0] ?? {})), JSON.stringify(hist));

  const dif = await post(base, { op: "diff", id: hid1 });
  const rows = ((dif["diff"] as Dict)?.["changed"] as Dict[]) ?? [];
  const themeRow = rows.find((r) => r["key"] === "theme") ?? {};
  check("历史差异", dif["ok"] === true && rows.length === 2
    && themeRow["before"] === "light" && themeRow["after"] === "dark",
    JSON.stringify(dif));

  const difMiss = await post(base, { op: "diff", id: "nope" });
  check("差异版本不存在 404", difMiss["__status"] === 404, JSON.stringify(difMiss));

  // 快照里密钥应是 ***，回滚时沿用当前密钥
  const histFile = resolve(dataDir, "settings_history", hid1 + ".json");
  const snap = JSON.parse(readFileSync(histFile, "utf8")) as { config?: Dict };
  check("历史快照脱敏", snap.config?.["chat_api_key"] === "***"
    && ((snap.config?.["chat_presets"] as Dict)?.["p1"] as Dict)?.["api_key"] === "***",
    JSON.stringify(snap.config?.["chat_presets"]));

  await post(base, { op: "save", patch: { chat_api_key: "sk-b" } });
  const rb = await post(base, { op: "rollback", id: hid1 });
  const rbChanged = ((rb["changed"] as string[]) ?? []).slice().sort();
  check("回滚成功", rb["ok"] === true
    && JSON.stringify(rbChanged) === JSON.stringify(["chat_context_limit", "theme"]),
    JSON.stringify(rb));
  const cfg = savedConfig();
  check("回滚后配置", cfg["theme"] === "light" && cfg["chat_context_limit"] === 1000000,
    JSON.stringify({ theme: cfg["theme"], limit: cfg["chat_context_limit"] }));
  check("回滚沿用当前密钥", cfg["chat_api_key"] === "sk-b", String(cfg["chat_api_key"]));

  const hist2 = await post(base, { op: "history" });
  check("回滚也留历史", (((hist2["items"] as Dict[]) ?? []).length) === 3,
    JSON.stringify((hist2["items"] as Dict[])?.length));

  const bad = await post(base, { op: "nope" });
  check("未知操作 400", bad["__status"] === 400
    && bad["ok"] === false && String(bad["error"]).includes("未知操作"), JSON.stringify(bad));

  if (failures.length) {
    console.log("FAIL settings-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   settings-api");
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
