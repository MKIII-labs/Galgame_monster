/**
 * MCP 客户端：命名 / 配置过滤 / stdio 握手 / 工具分页 / 调用 / 资源 / 熔断 / 重连 / HTTP。
 * 文件名单以 util_ 开头，保证在 core.test.ts 之后加载（core 在模块加载时设置 GM_DATA_DIR）。
 * 全部用本地 mock server：不联网、不安装任何东西。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

const ownDataDir = process.env.GM_DATA_DIR ? "" : mkdtempSync(join(tmpdir(), "gm-mcp-test-"));
if (ownDataDir) process.env.GM_DATA_DIR = ownDataDir;
const DATA = process.env.GM_DATA_DIR as string;

const { CONFIG_FILE, writeJson } = await import("../../packages/shared/src/index.ts");
const mcp = await import("../../apps/server/src/domain/mcp.ts");

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

const MOCK_SCRIPT = join(DATA, "mcp_mock_server.mjs");

const ROWS: unknown[] = [
  { name: "mock", transport: "stdio", command: process.execPath, args: [MOCK_SCRIPT], readonly_tools: ["read_*"] },
  { name: "dead", transport: "stdio", command: process.execPath, args: ["-e", "process.exit(1)"] },
  { name: "http1", transport: "http", url: "http://127.0.0.1:1/mcp" },
  { name: "off", command: process.execPath, enabled: false },
  { name: "  ", command: process.execPath },
  { name: "nocmd", transport: "stdio" },
  { name: "nourl", transport: "http" },
  { name: "autohttp", url: "http://127.0.0.1:2/mcp" },
  "not-a-dict",
];

let savedConfig: string | null = null;
/** 前序用例可能在 afterAll 里删掉了自己的临时数据目录，这里按需重建 */
let createdDataDir = false;

/** 写配置并清空 MCP 连接池 / 配置缓存。 */
function configure(extra: Dict = {}): Promise<void> {
  writeJson(CONFIG_FILE, {
    mcp_enabled: true,
    mcp_tool_mode: "lazy",
    mcp_timeout: 10,
    mcp_servers: ROWS,
    ...extra,
  });
  return mcp.reset();
}

const MOCK_CODE = String.raw`
let buf = "";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const page1 = [
  { name: "echo", description: "回声", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "fail", description: "总是失败的结果", inputSchema: { type: "object", properties: {} } },
  { name: "structured", description: "只给结构化内容", inputSchema: { type: "object", properties: {} } },
];
const page2 = [
  { name: "read_file", description: "读取文件（只读）", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "boom", description: "服务端错误", inputSchema: { type: "object", properties: {} } },
];
function handle(msg) {
  const id = msg.id;
  if (id === undefined || id === null) return;
  const p = msg.params || {};
  const method = msg.method;
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true }, resources: {} } } });
  }
  if (method === "tools/list") {
    if (p.cursor === "p2") return send({ jsonrpc: "2.0", id, result: { tools: page2 } });
    return send({ jsonrpc: "2.0", id, result: { tools: page1, nextCursor: "p2" } });
  }
  if (method === "tools/call") {
    const name = p.name;
    const args = p.arguments || {};
    if (name === "echo") {
      return send({ jsonrpc: "2.0", id, result: { content: [
        { type: "text", text: "E:" + (args.text || "") },
        { type: "image", mimeType: "image/png", data: "AAA" },
        { type: "resource", resource: { uri: "res://x", text: "R" } },
      ] } });
    }
    if (name === "fail") return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "bad" }] } });
    if (name === "structured") return send({ jsonrpc: "2.0", id, result: { structuredContent: { ok: 1 } } });
    if (name === "read_file") return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "FILE" }] } });
    if (name === "boom") return send({ jsonrpc: "2.0", id, error: { code: -32000, message: "boom" } });
    return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool" } });
  }
  if (method === "resources/list") {
    return send({ jsonrpc: "2.0", id, result: { resources: [{ uri: "file:///a", name: "A", mimeType: "text/plain", description: "资源 说明" }] } });
  }
  if (method === "resources/read") {
    return send({ jsonrpc: "2.0", id, result: { contents: [
      { uri: "res://x", mimeType: "text/plain", text: "hello" },
      { uri: "res://bin", mimeType: "application/octet-stream", blob: "AAAA" },
      { uri: "res://empty" },
    ] } });
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});
`;

beforeAll(() => {
  if (!existsSync(DATA)) {
    mkdirSync(DATA, { recursive: true });
    createdDataDir = true;
  }
  savedConfig = null;
  try {
    savedConfig = readFileSync(CONFIG_FILE, "utf8");
  } catch {
    savedConfig = null;
  }
  writeFileSync(MOCK_SCRIPT, MOCK_CODE, "utf8");
});

afterAll(async () => {
  await mcp.reset();
  if (savedConfig === null) rmSync(CONFIG_FILE, { force: true });
  else writeFileSync(CONFIG_FILE, savedConfig, "utf8");
  rmSync(MOCK_SCRIPT, { force: true });
  if (ownDataDir) rmSync(ownDataDir, { recursive: true, force: true });
  else if (createdDataDir) rmSync(DATA, { recursive: true, force: true });
});

describe("mcp", () => {
  test("命名与配置：非法字符收敛、字段完整性过滤", async () => {
    expect(mcp.serverPrefix("s1")).toBe("mcp__s1__");
    expect(mcp.exposedName("s1", "a.b")).toBe("mcp__s1__a_b");
    expect(mcp.exposedName("s1", "x".repeat(40))).toBe("mcp__s1__" + "x".repeat(25));
    expect(mcp.serverPrefix("my server!")).toBe("mcp__my_server___");

    await configure();
    expect(mcp.servers().map((s) => s["name"])).toEqual(["mock", "dead", "http1", "autohttp"]);
    expect(mcp.spec("autohttp")?.["transport"]).toBe("http");
    expect(mcp.spec("nope")).toBeNull();
    expect(mcp.toolMode()).toBe("lazy");

    await configure({ mcp_tool_mode: "weird" });
    expect(mcp.toolMode()).toBe("lazy");
    expect(mcp.activate("")).toBe(false);
    expect(mcp.activate("ghost")).toBe(true);
    expect([...mcp.active()]).toContain("ghost");

    await configure({ mcp_enabled: false });
    expect(mcp.servers()).toEqual([]);
    expect(mcp.listServersText()).toContain("MCP 未启用");
    expect(await mcp.toolSchemas()).toEqual([]);
  });

  test("stdio：initialize 握手 / tools/list 分页 / tools/call", async () => {
    await configure();
    const text = await mcp.listToolsText("mock");
    expect(text).toContain("- mcp__mock__echo → echo");
    expect(text).toContain("- mcp__mock__read_file → read_file");
    expect(mcp.active().has("mock")).toBe(true);

    const schemas = await mcp.toolSchemas();
    const names = schemas.map((s) => (s["function"] as Dict)["name"]);
    expect(names).toContain("mcp_list_servers");
    expect(names).toContain("mcp_list_tools");
    expect(names).toContain("mcp_list_resources");
    expect(names).toContain("mcp_read_resource");
    expect(names).toContain("mcp__mock__echo");
    expect(names).toContain("mcp__mock__read_file");
    const echo = schemas.find((s) => (s["function"] as Dict)["name"] === "mcp__mock__echo") as Dict;
    expect((echo["function"] as Dict)["description"]).toContain("[MCP:mock] 回声");
    expect(((echo["function"] as Dict)["parameters"] as Dict)["properties"])
      .toEqual({ text: { type: "string" } });

    expect(await mcp.call("mcp__mock__echo", { text: "hi" }))
      .toBe("E:hi\n[image image/png，3 bytes（未内联）]\n[resource res://x]\nR");
    expect(await mcp.call("mcp__mock__fail", {})).toBe("❌ bad");
    expect(await mcp.call("mcp__mock__structured", {})).toBe('{"ok":1}');
    expect(await mcp.call("mcp__does_not_exist", {})).toContain("未知的 MCP 工具");
    expect(await mcp.call("mcp__mock__boom", {})).toContain("MCP 错误 -32000：boom");

    expect(await mcp.isReadonlyTool("mcp__mock__read_file")).toBe(true);
    expect(await mcp.isReadonlyTool("mcp__mock__echo")).toBe(false);
    expect(await mcp.isReadonlyTool("echo")).toBe(false);
  });

  test("资源：resources/list 与 resources/read 的文本拍平", async () => {
    await configure();
    await mcp.listToolsText("mock");

    const list = await mcp.listResourcesText("mock");
    expect(list).toContain("## mock");
    expect(list).toContain("- A · file:///a · text/plain\n  资源 说明");

    const read = await mcp.readResourceText("mock", "res://x");
    expect(read).toContain("【res://x · text/plain】\nhello");
    expect(read).toContain("【res://bin · application/octet-stream】\n[二进制内容约 3 bytes，未内联]");
    expect(read).toContain("【res://empty】\n（无内容）");

    expect(await mcp.listResourcesText("nope")).toContain("没有名为「nope」");
    expect(await mcp.readResourceText("", "x")).toContain("需要 server 名称");
    expect(await mcp.readResourceText("mock", "")).toContain("需要资源 uri");
  });

  test("熔断：连续失败 3 次后暂停并给出提示", async () => {
    await configure();
    const first = await mcp.listToolsText("dead");
    expect(first).toContain("连接 MCP server「dead」失败");
    await mcp.listToolsText("dead");
    await mcp.listToolsText("dead");
    expect(mcp.listServersText()).toContain("熔断：MCP server「dead」连续失败 3 次");
    expect(await mcp.listToolsText("dead")).toContain("连续失败 3 次，已暂停");
  });

  test("重连：reset 后重新握手并重建索引", async () => {
    await configure();
    // 未解锁：索引为空，直接调用应提示未知工具
    expect(await mcp.call("mcp__mock__echo", { text: "a" })).toContain("未知的 MCP 工具");
    expect(await mcp.listToolsText("mock")).toContain("已解锁");
    expect(await mcp.call("mcp__mock__echo", { text: "b" })).toContain("E:b");

    await mcp.reset();
    expect(await mcp.listToolsText("mock")).toContain("已解锁");
    expect(await mcp.call("mcp__mock__echo", { text: "c" }))
      .toBe("E:c\n[image image/png，3 bytes（未内联）]\n[resource res://x]\nR");
  });

  test("HTTP：Streamable HTTP 握手、列工具与调用", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const msg = (await req.json()) as Dict;
        const id = msg["id"];
        const params = isDict(msg["params"]) ? msg["params"] : {};
        const args = isDict(params["arguments"]) ? params["arguments"] : {};
        let result: Dict;
        if (msg["method"] === "initialize") {
          result = { protocolVersion: "2025-06-18", capabilities: { tools: {} } };
        } else if (msg["method"] === "tools/list") {
          result = { tools: [{ name: "h_echo", description: "HTTP 回声", inputSchema: { type: "object", properties: {} } }] };
        } else if (msg["method"] === "tools/call") {
          result = { content: [{ type: "text", text: "HTTP:" + String(args["v"] ?? "") }] };
        } else {
          result = {};
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" },
        });
      },
    });
    try {
      await configure({ mcp_servers: [
        { name: "h", transport: "http", url: `http://127.0.0.1:${server.port}/mcp` },
      ] });
      const text = await mcp.listToolsText("h");
      expect(text).toContain("mcp__h__h_echo");
      expect(await mcp.call("mcp__h__h_echo", { v: "ok" })).toBe("HTTP:ok");
    } finally {
      await mcp.reset();
      server.stop(true);
    }
  });
});
