/**
 * 账户余额接口验证（TS 单侧）：DeepSeek / 搜索服务商 / 通用兜底 / 未配置与失败。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/balance-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "balance-token";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-balance-"));
const dataDir = resolve(tmpRoot, "data");
const configPath = resolve(dataDir, "config.json");
mkdirSync(dataDir, { recursive: true });

const stub = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/deepseek") {
      return Response.json({
        is_available: true,
        balance_infos: [{
          currency: "CNY", total_balance: "10.00",
          granted_balance: "1.00", topped_up_balance: "9.00",
        }],
      });
    }
    if (path === "/bocha") {
      return Response.json({ success: true, data: { remaining: "5.5" } });
    }
    if (path === "/generic") return Response.json({ total_balance: "42" });
    return new Response("boom", { status: 500 });
  },
});

function writeConfig(patch: Dict): void {
  writeFileSync(configPath, JSON.stringify(patch, null, 2), "utf8");
}

writeConfig({
  chat_api_key: "k",
  chat_balance_url: `http://127.0.0.1:${stub.port}/deepseek`,
  search_provider: "bocha",
  search_api_key: "s",
  search_balance_url: `http://127.0.0.1:${stub.port}/bocha`,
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

async function post(base: string, path: string, body: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  return await res.json() as Dict;
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  const ds = await post(base, "/api/balance", { provider: "chat" });
  const dsItems = (ds["items"] as Dict[]) ?? [];
  check("DeepSeek 余额", ds["ok"] === true && ds["supported"] === true
    && dsItems.length === 1 && dsItems[0]["label"] === "CNY"
    && dsItems[0]["total"] === "10.00" && dsItems[0]["granted"] === "1.00"
    && ds["is_available"] === true && !("raw" in ds), JSON.stringify(ds).slice(0, 300));

  const search = await post(base, "/api/balance", { provider: "search" });
  const searchItems = (search["items"] as Dict[]) ?? [];
  check("搜索服务商余额", search["ok"] === true
    && searchItems[0]?.["total"] === "5.5 元" && search["is_available"] === true,
  JSON.stringify(search).slice(0, 300));

  const vision = await post(base, "/api/balance", { provider: "vision" });
  check("未内置余额接口", vision["ok"] === false && vision["supported"] === false
    && String(vision["error"]).includes("未内置余额查询"), JSON.stringify(vision));

  writeConfig({ chat_api_key: "k", chat_balance_url: `http://127.0.0.1:${stub.port}/generic` });
  const generic = await post(base, "/api/balance", { provider: "chat" });
  const genericItems = (generic["items"] as Dict[]) ?? [];
  check("通用兜底字段", generic["ok"] === true
    && genericItems[0]?.["label"] === "total_balance"
    && genericItems[0]?.["total"] === "42", JSON.stringify(generic));

  writeConfig({ chat_api_key: "k", chat_balance_url: `http://127.0.0.1:${stub.port}/fail` });
  const fail = await post(base, "/api/balance", { provider: "chat" });
  check("查询失败", fail["ok"] === false && fail["supported"] === true
    && String(fail["error"]).includes("查询失败"), JSON.stringify(fail));

  writeConfig({ chat_api_key: "", chat_balance_url: `http://127.0.0.1:${stub.port}/deepseek` });
  const noKey = await post(base, "/api/balance", { provider: "chat" });
  check("未配置密钥", noKey["ok"] === false && noKey["supported"] === true
    && noKey["error"] === "尚未配置 API 密钥", JSON.stringify(noKey));

  writeConfig({ search_provider: "auto", search_api_key: "" });
  const auto = await post(base, "/api/balance", { provider: "search" });
  check("自动模式无统一余额", auto["ok"] === false
    && String(auto["error"]).includes("自动模式"), JSON.stringify(auto));

  const defaultProvider = await post(base, "/api/balance");
  check("默认查询聊天通道", defaultProvider["ok"] === false
    && defaultProvider["error"] === "尚未配置 API 密钥", JSON.stringify(defaultProvider));

  if (failures.length) {
    console.log("FAIL balance-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   balance-api");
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
    stub.stop(true);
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
