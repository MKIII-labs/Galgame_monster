/**
 * 子代理 MCP：角色声明 mcpServers 时，对应 server 的 mcp__ 工具要下发且能执行；
 * 未声明时即使模型硬调也会被拒绝。
 * 用本地 mock stdio server，不联网。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

const ownDataDir = process.env.GM_DATA_DIR ? "" : mkdtempSync(join(tmpdir(), "gm-mcp-sub-"));
if (ownDataDir) process.env.GM_DATA_DIR = ownDataDir;
const DATA = process.env.GM_DATA_DIR as string;

const { CONFIG_FILE, writeJson } = await import("../../packages/shared/src/index.ts");
const mcp = await import("../../apps/server/src/domain/mcp.ts");
const explore = await import("../../apps/server/src/domain/explore.ts");

const MOCK_SCRIPT = join(DATA, "mcp_sub_mock.mjs");
const MOCK_CODE = String.raw`
let buf = "";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
function handle(msg) {
  const id = msg.id;
  if (id === undefined || id === null) return;
  const p = msg.params || {};
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
  }
  if (msg.method === "tools/list") {
    return send({ jsonrpc: "2.0", id, result: { tools: [
      { name: "echo", description: "回声", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
    ] } });
  }
  if (msg.method === "tools/call") {
    return send({ jsonrpc: "2.0", id, result: {
      content: [{ type: "text", text: "E:" + ((p.arguments || {}).text || "") }],
    } });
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
let sandbox = "";

beforeAll(() => {
  if (!existsSync(DATA)) mkdirSync(DATA, { recursive: true });
  sandbox = mkdtempSync(join(tmpdir(), "gm-mcp-sub-sb-"));
  writeFileSync(MOCK_SCRIPT, MOCK_CODE, "utf8");
  try {
    savedConfig = readFileSync(CONFIG_FILE, "utf8");
  } catch {
    savedConfig = null;
  }
});

afterAll(async () => {
  await mcp.reset();
  if (savedConfig === null) rmSync(CONFIG_FILE, { force: true });
  else writeFileSync(CONFIG_FILE, savedConfig, "utf8");
  rmSync(MOCK_SCRIPT, { force: true });
  rmSync(sandbox, { recursive: true, force: true });
  if (ownDataDir) rmSync(ownDataDir, { recursive: true, force: true });
});

async function runAgent(opts: { role: string; mcpServers?: string[] }): Promise<Dict> {
  writeJson(CONFIG_FILE, {
    mcp_enabled: true,
    mcp_tool_mode: "lazy",
    mcp_timeout: 10,
    mcp_servers: [{
      name: "mock", transport: "stdio", command: process.execPath, args: [MOCK_SCRIPT],
    }],
  });
  await mcp.reset();
  let round = 0;
  const res = await explore.run({ agents: [{ agent: opts.role, task: "调用回声工具" }] }, {
    sandbox,
    ttl: 0,
    roles: {
      [opts.role]: {
        name: "测试角色",
        tools: ["read_file"],
        mcp_servers: opts.mcpServers ?? [],
        prompt: "只做测试",
      },
    },
    chatFn: async () => {
      round += 1;
      if (round === 1) {
        return {
          visible: "", usage: {}, stream_state: "done",
          tool_calls: [{ tool: "mcp__mock__echo", args: { text: "hi" } }],
        };
      }
      return { visible: "完成", tool_calls: [], usage: {}, stream_state: "done" };
    },
  });
  return ((res["results"] as Dict[]) ?? [])[0] ?? {};
}

test("声明 mcpServers：工具下发并成功执行", async () => {
  const r = await runAgent({ role: "mcp_role", mcpServers: ["mock"] });
  expect(r["ok"]).toBe(true);
  expect(r["tools"] as string[]).toContain("mcp__mock__echo");
});

test("未声明 mcpServers：硬调也会被拒绝", async () => {
  const r = await runAgent({ role: "plain_role" });
  expect(r["ok"]).toBe(true);
  expect(r["tools"] as string[]).not.toContain("mcp__mock__echo");
});
