/**
 * 插件管理 / MCP 测试连接 / 右键菜单接口验证。
 *
 * 右键菜单只用 HKCU 下的临时测试键（Software\GalgameMonsterTsTest），
 * 不会碰真实的 Directory\shell 挂载点。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/plugins-api.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { strToU8, zipSync } from "fflate";
import { ROOT } from "../../packages/shared/src/paths.ts";
import {
  installContextMenu, uninstallContextMenu, winContextMenuStatus,
} from "../../apps/server/src/domain/winContextMenu.ts";

type Dict = Record<string, unknown>;

const TOKEN = "plugins-api-token";
const SID = "s_plugins_api";
const TEST_ROOT = "Software\\GalgameMonsterTsTest\\Classes";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-plugins-api-"));
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });

// 目录包
const pkgSrc = resolve(tmpRoot, "plugin-src");
mkdirSync(pkgSrc, { recursive: true });
writeFileSync(resolve(pkgSrc, "plugin.json"), JSON.stringify({
  id: "demo_plug", name: "演示插件", description: "用于测试的插件",
  version: "1.2.3", author: "tester", permissions: ["read"], entry: "plugin.py",
}, null, 2), "utf8");
writeFileSync(resolve(pkgSrc, "plugin.py"), '"""演示插件：第一行描述。"""\n\nVALUE = 1\n', "utf8");
writeFileSync(resolve(pkgSrc, "README.md"), "# 演示\n\n说明文字。\n", "utf8");
// 单文件插件
writeFileSync(resolve(tmpRoot, "single.py"), '"""单文件插件描述。"""\n', "utf8");
// zip（多包一层目录）
writeFileSync(resolve(tmpRoot, "ok.zip"), Buffer.from(zipSync({
  "zipped/plugin.json": strToU8(JSON.stringify({ id: "zipped", name: "压缩包插件", entry: "plugin.py" })),
  "zipped/plugin.py": strToU8('"""zip 插件。"""\n'),
})));
// 越界 zip
writeFileSync(resolve(tmpRoot, "evil.zip"), Buffer.from(zipSync({
  "../evil.py": strToU8("print(1)\n"),
})));

// MCP stdio 桩
const mcpStub = resolve(tmpRoot, "mcp_stub.js");
writeFileSync(mcpStub, [
  "const readline = require('readline');",
  "const rl = readline.createInterface({ input: process.stdin });",
  "rl.on('line', (line) => {",
  "  let msg; try { msg = JSON.parse(line); } catch { return; }",
  "  if (msg.id === undefined) return;",
  "  let result = {};",
  "  if (msg.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stub', version: '1' } };",
  "  else if (msg.method === 'tools/list') result = { tools: [{ name: 'alpha' }, { name: 'beta' }] };",
  "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');",
  "});",
  "",
].join("\n"), "utf8");

// MCP HTTP 桩
const httpStub = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.json() as Dict;
    if (body["id"] === undefined) return new Response("", { status: 202 });
    const method = String(body["method"] ?? "");
    const result = method === "tools/list"
      ? { tools: [{ name: "gamma" }] }
      : { protocolVersion: "2025-06-18", capabilities: {} };
    return Response.json({ jsonrpc: "2.0", id: body["id"], result });
  },
});

writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000,
  mcp_servers: [{ name: "fs", command: "node", enabled: true }],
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
      id: SID, title: "插件", updated_at: 1, messages: [],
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

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---- 插件列表 / 总开关 ----
  const empty = await post(base, "/api/plugins", { op: "list" });
  check("初始插件列表", empty["ok"] === true
    && ((empty["plugins"] as Dict)?.["plugins"] as unknown[]).length === 0
    && (empty["plugins"] as Dict)?.["enabled"] === false
    && Array.isArray(empty["catalog"]) && (empty["catalog"] as unknown[]).length === 0,
    JSON.stringify(empty));

  const master = await post(base, "/api/plugins", { op: "master", enabled: true });
  check("插件总开关", master["ok"] === true
    && (master["plugins"] as Dict)?.["enabled"] === true
    && String(master["note"]).includes("重启应用后生效"), JSON.stringify(master));

  // ---- 目录包安装 / 详情 / 启停 ----
  const installed = await post(base, "/api/plugins", { op: "install", source: "path", path: pkgSrc });
  check("安装目录包", installed["ok"] === true && installed["id"] === "demo_plug"
    && String(installed["note"]).includes("已安装 demo_plug"), JSON.stringify(installed));
  const rows = ((installed["plugins"] as Dict)?.["plugins"] as Dict[]) ?? [];
  const demo = rows.find((r) => r["id"] === "demo_plug") ?? {};
  check("插件条目字段", demo["name"] === "演示插件" && demo["version"] === "1.2.3"
    && demo["author"] === "tester" && demo["kind"] === "package"
    && demo["status"] === "pending" && demo["enabled"] === true
    && String(demo["entry"]).endsWith("plugin.py")
    && String(demo["path"]).includes("plugins"), JSON.stringify(demo));

  const det = await post(base, "/api/plugins", { op: "detail", id: "demo_plug" });
  const ditem = (det["item"] as Dict) ?? {};
  check("插件详情", det["ok"] === true && String(ditem["readme"]).includes("说明文字")
    && (ditem["files"] as string[]).includes("README.md"), JSON.stringify(det));

  const missing = await post(base, "/api/plugins", { op: "detail", id: "nope" });
  check("详情不存在 400", missing["__status"] === 400
    && missing["error"] === "没有这个插件", JSON.stringify(missing));

  const off = await post(base, "/api/plugins", { op: "toggle", id: "demo_plug", enabled: false });
  const offRow = (((off["plugins"] as Dict)?.["plugins"] as Dict[]) ?? [])
    .find((r) => r["id"] === "demo_plug") ?? {};
  check("停用插件", off["ok"] === true && offRow["enabled"] === false
    && offRow["status"] === "disabled", JSON.stringify(off));

  const badToggle = await post(base, "/api/plugins", { op: "toggle", id: "坏 id", enabled: true });
  check("非法 id", badToggle["__status"] === 400
    && badToggle["error"] === "插件 id 不合法", JSON.stringify(badToggle));

  const dup = await post(base, "/api/plugins", { op: "install", source: "path", path: pkgSrc });
  check("重复安装 400", dup["__status"] === 400
    && String(dup["error"]).includes("已经安装过同名插件"), JSON.stringify(dup));

  // ---- 单文件 / zip / 错误源 ----
  const file = await post(base, "/api/plugins", {
    op: "install", source: "path", path: resolve(tmpRoot, "single.py"),
  });
  check("安装单文件", file["ok"] === true && file["id"] === "single", JSON.stringify(file));

  const zipped = await post(base, "/api/plugins", {
    op: "install", source: "zip", path: resolve(tmpRoot, "ok.zip"),
  });
  check("安装 zip", zipped["ok"] === true && zipped["id"] === "zipped", JSON.stringify(zipped));

  const evil = await post(base, "/api/plugins", {
    op: "install", source: "zip", path: resolve(tmpRoot, "evil.zip"),
  });
  check("越界 zip 400", evil["__status"] === 400
    && String(evil["error"]).includes("越界路径"), JSON.stringify(evil));

  const badUrl = await post(base, "/api/plugins", {
    op: "install", source: "url", url: "http://example.com/p.zip",
  });
  check("非 https 下载地址", badUrl["__status"] === 400
    && String(badUrl["error"]).includes("https"), JSON.stringify(badUrl));

  const badSource = await post(base, "/api/plugins", { op: "install", source: "ftp" });
  check("未知安装方式", badSource["__status"] === 400
    && String(badSource["error"]).includes("未知安装方式"), JSON.stringify(badSource));

  const badOp = await post(base, "/api/plugins", { op: "whatever" });
  check("未知操作", badOp["__status"] === 400
    && String(badOp["error"]).includes("未知操作"), JSON.stringify(badOp));

  // ---- 卸载 ----
  const removed = await post(base, "/api/plugins", { op: "uninstall", id: "demo_plug" });
  const afterRows = ((removed["plugins"] as Dict)?.["plugins"] as Dict[]) ?? [];
  check("卸载插件", removed["ok"] === true
    && !afterRows.some((r) => r["id"] === "demo_plug"), JSON.stringify(removed));
  check("插件目录删除", !existsSync(resolve(dataDir, "plugins", "demo_plug")), "目录仍在");

  const removeMissing = await post(base, "/api/plugins", { op: "uninstall", id: "demo_plug" });
  check("卸载不存在的插件", removeMissing["__status"] === 400
    && removeMissing["error"] === "没有安装这个插件", JSON.stringify(removeMissing));

  // ---- MCP 开关 ----
  const mcpList = await post(base, "/api/plugins", { op: "list" });
  const mcp = (mcpList["mcp"] as Dict) ?? {};
  const servers = (mcp["servers"] as Dict[]) ?? [];
  check("MCP 摘要", mcp["enabled"] === false && mcp["tool_mode"] === "lazy"
    && servers.length === 1 && servers[0]?.["name"] === "fs", JSON.stringify(mcp));

  const mcpMaster = await post(base, "/api/plugins", { op: "mcp_master", enabled: true });
  check("MCP 总开关", (mcpMaster["mcp"] as Dict)?.["enabled"] === true, JSON.stringify(mcpMaster));

  const mcpOff = await post(base, "/api/plugins", { op: "mcp_toggle", name: "fs", enabled: false });
  const mcpServers = ((mcpOff["mcp"] as Dict)?.["servers"] as Dict[]) ?? [];
  check("MCP 单服务开关", mcpOff["ok"] === true && mcpServers[0]?.["enabled"] === false,
    JSON.stringify(mcpOff));

  const mcpBad = await post(base, "/api/plugins", { op: "mcp_toggle", name: "nope", enabled: true });
  check("MCP 服务不存在", mcpBad["__status"] === 400
    && mcpBad["error"] === "没有这个 MCP 服务器", JSON.stringify(mcpBad));

  // ---- MCP 测试连接 ----
  const stdio = await post(base, "/api/mcp/test", {
    server: { transport: "stdio", command: "node", args: [mcpStub] },
  });
  check("MCP stdio 测试", stdio["ok"] === true
    && String(stdio["text"]).includes("发现 2 个工具")
    && String(stdio["text"]).includes("alpha、beta"), JSON.stringify(stdio));

  const http = await post(base, "/api/mcp/test", {
    server: { transport: "http", url: `http://127.0.0.1:${httpStub.port}/mcp` },
  });
  check("MCP http 测试", http["ok"] === true
    && String(http["text"]).includes("发现 1 个工具：gamma"), JSON.stringify(http));

  const broken = await post(base, "/api/mcp/test", {
    server: { transport: "stdio", command: "gm-no-such-command-xyz" },
  });
  check("MCP 启动失败", broken["ok"] === false
    && String(broken["text"]).length > 0, JSON.stringify(broken));

  // ---- 右键菜单（临时测试键） ----
  const statusRoute = await post(base, "/api/app/context-menu", { action: "status" });
  check("右键菜单状态接口", statusRoute["ok"] === true
    && statusRoute["message"] === "当前状态"
    && typeof (statusRoute["status"] as Dict)?.["supported"] === "boolean",
    JSON.stringify(statusRoute));

  if (process.platform === "win32") {
    try {
      const before = winContextMenuStatus(TEST_ROOT);
      check("临时键初始未注册", before.installed === false, JSON.stringify(before));
      const [ok, msg] = installContextMenu("", TEST_ROOT);
      check("写入临时右键菜单", ok === true && msg === "已注册", msg);
      const after = winContextMenuStatus(TEST_ROOT);
      check("临时键已注册", after.installed === true
        && String(after.command).includes("main.py")
        && String(after.command).includes("--open"), JSON.stringify(after));
      const [rok, rmsg] = uninstallContextMenu(TEST_ROOT);
      check("移除临时右键菜单", rok === true && rmsg === "已移除", rmsg);
      const final = winContextMenuStatus(TEST_ROOT);
      check("临时键已清空", final.installed === false, JSON.stringify(final));
    } finally {
      uninstallContextMenu(TEST_ROOT);
      // 顺手清掉测试用的父键，避免在 HKCU 里留空目录
      spawnSync("reg", ["delete", "HKCU\\Software\\GalgameMonsterTsTest", "/f"], {
        windowsHide: true, stdio: "ignore",
      });
    }
  }

  if (failures.length) {
    console.log("FAIL plugins-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   plugins-api");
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
    httpStub.stop(true);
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
