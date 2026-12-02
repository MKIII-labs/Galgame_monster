/**
 * MCP 接入 Agent 工具链：schema 合并 + 工具分派。
 * 文件名以 util_ 开头，保证在 core.test.ts 之后加载（core 在模块加载时设置 GM_DATA_DIR）。
 * 用本地 mock stdio server：不联网、不安装任何东西。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

const ownDataDir = process.env.GM_DATA_DIR ? "" : mkdtempSync(join(tmpdir(), "gm-mcp-wiring-"));
if (ownDataDir) process.env.GM_DATA_DIR = ownDataDir;
const DATA = process.env.GM_DATA_DIR as string;

const { CONFIG_FILE, writeJson } = await import("../../packages/shared/src/index.ts");
const mcp = await import("../../apps/server/src/domain/mcp.ts");
const { agentToolSchemas, agentToolSchemasAsync, readOnlyToolSchemas, readOnlyToolSchemasAsync } =
  await import("../../apps/server/src/domain/agent/schemas.ts");
const { isMcpTool, runMcpTool } = await import("../../apps/server/src/domain/agent/runTool.ts");

const MOCK_SCRIPT = join(DATA, "mcp_wiring_mock.mjs");

const ROWS: unknown[] = [
  { name: "mock", transport: "stdio", command: process.execPath, args: [MOCK_SCRIPT] },
];

const MOCK_CODE = String.raw`
let buf = "";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
function handle(msg) {
  const id = msg.id;
  if (id === undefined || id === null) return;
  const p = msg.params || {};
  const method = msg.method;
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} } } });
  }
  if (method === "tools/list") {
    return send({ jsonrpc: "2.0", id, result: { tools: [
      { name: "echo", description: "回声", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
      { name: "boom", description: "服务端错误", inputSchema: { type: "object", properties: {} } },
    ] } });
  }
  if (method === "tools/call") {
    const name = p.name;
    const args = p.arguments || {};
    if (name === "echo") return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "E:" + (args.text || "") }] } });
    if (name === "boom") return send({ jsonrpc: "2.0", id, error: { code: -32000, message: "boom" } });
    return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool" } });
  }
  if (method === "resources/list") {
    return send({ jsonrpc: "2.0", id, result: { resources: [{ uri: "res://a", name: "A" }] } });
  }
  if (method === "resources/read") {
    return send({ jsonrpc: "2.0", id, result: { contents: [{ uri: "res://a", mimeType: "text/plain", text: "hello" }] } });
  }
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

let savedConfig: string | null = null;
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

/** schema 里的 function 名列表。 */
function namesOf(schemas: Dict[]): string[] {
  return schemas.map((s) => String((s["function"] as Dict)?.["name"] ?? ""));
}

beforeAll(() => {
  if (!existsSync(DATA)) {
    mkdirSync(DATA, { recursive: true });
    createdDataDir = true;
  }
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

describe("MCP 接入工具链", () => {
  test("schema 合并：关闭时不多挂，开启时挂元工具，解锁后挂具体工具", async () => {
    // MCP 关闭：async 版本与静态版本一致
    writeJson(CONFIG_FILE, { mcp_enabled: false });
    await mcp.reset();
    expect(namesOf(await agentToolSchemasAsync())).toEqual(namesOf(agentToolSchemas()));
    expect(namesOf(await readOnlyToolSchemasAsync())).toEqual(namesOf(readOnlyToolSchemas()));

    // 开启（懒注入）：只挂四个元工具，未解锁的 server 工具不下发
    await configure();
    const readNames = namesOf(await readOnlyToolSchemasAsync());
    expect(readNames).toContain("mcp_list_servers");
    expect(readNames).toContain("mcp_list_tools");
    expect(readNames).toContain("mcp_list_resources");
    expect(readNames).toContain("mcp_read_resource");
    expect(readNames.some((n) => n.startsWith("mcp__mock__"))).toBe(false);

    // mcp_list_tools 解锁后，下一轮 schema 里出现具体工具
    expect(await mcp.listToolsText("mock")).toContain("mcp__mock__echo");
    const agentNames = namesOf(await agentToolSchemasAsync());
    expect(agentNames).toContain("mcp__mock__echo");
    expect(agentNames).toContain("mcp__mock__boom");
  });

  test("工具分派：isMcpTool 识别元工具与 mcp__ 前缀", () => {
    expect(isMcpTool("mcp_list_servers")).toBe(true);
    expect(isMcpTool("MCP_READ_RESOURCE")).toBe(true);
    expect(isMcpTool("mcp__mock__echo")).toBe(true);
    expect(isMcpTool("read_file")).toBe(false);
    expect(isMcpTool("mcp_read")).toBe(false);
  });

  test("工具分派：元工具与具体工具都能执行", async () => {
    await configure();
    expect(await runMcpTool("mcp_list_servers", {})).toContain("MCP server：");
    expect(await runMcpTool("mcp_list_tools", { server: "mock" })).toContain("mcp__mock__echo");
    expect(await runMcpTool("mcp_list_resources", { server: "mock" })).toContain("res://a");
    expect(await runMcpTool("mcp_read_resource", { server: "mock", uri: "res://a" })).toContain("hello");
    expect(await runMcpTool("mcp__mock__echo", { text: "hi" })).toBe("E:hi");
  });

  test("工具分派：调用失败返回可读错误，不抛异常", async () => {
    await configure();
    await mcp.listToolsText("mock");

    const boom = await runMcpTool("mcp__mock__boom", {});
    expect(boom.startsWith("❌")).toBe(true);
    expect(boom).toContain("boom");

    const unknown = await runMcpTool("mcp__nope__x", {});
    expect(unknown.startsWith("❌")).toBe(true);
    expect(unknown).toContain("未知的 MCP 工具");

    const noServer = await runMcpTool("mcp_list_tools", {});
    expect(noServer.startsWith("❌")).toBe(true);
    expect(noServer).toContain("需要 server 名称");
  });
});
