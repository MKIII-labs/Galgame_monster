/**
 * 工具参数校验：缺必填、类型错误、枚举错误要给出结构化提示；
 * 工具自身支持的别名 / 默认值不能被误拦。
 */
import { expect, test } from "bun:test";
import { agentToolSchemas, toolNameMounted } from "../../apps/server/src/domain/agent/schemas.ts";
import {
  buildToolSchemaMap, validateToolArgs,
} from "../../apps/server/src/domain/agent/validateArgs.ts";

const MAP = buildToolSchemaMap(agentToolSchemas({}));

test("缺少必填参数时返回 INVALID_ARGS", () => {
  const r = validateToolArgs("read_file", {}, MAP);
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.message).toContain("INVALID_ARGS");
    expect(r.message).toContain("path");
  }
});

test("数字字符串做温和收敛，无法识别则报类型错误", () => {
  const ok = validateToolArgs("read_file", { path: "a.txt", limit: "5" }, MAP);
  expect(ok.ok).toBe(true);
  if (ok.ok) expect(ok.args["limit"]).toBe(5);

  const bad = validateToolArgs("read_file", { path: "a.txt", limit: "abc" }, MAP);
  expect(bad.ok).toBe(false);
});

test("run_command 允许用 cmd/command 代替 argv", () => {
  const r = validateToolArgs("run_command", { cmd: "git status" }, MAP);
  expect(r.ok).toBe(true);
});

test("shell 省略 action 时不误拦（handler 默认 run）", () => {
  const r = validateToolArgs("shell", { command: "dir" }, MAP);
  expect(r.ok).toBe(true);
});

test("read_files 允许单个字符串路径", () => {
  const r = validateToolArgs("read_files", { paths: "a.txt" }, MAP);
  expect(r.ok).toBe(true);
  if (r.ok) expect(r.args["paths"]).toEqual(["a.txt"]);
});

test("枚举取值错误会被指出", () => {
  const r = validateToolArgs("shell", { action: "explode", command: "dir" }, MAP);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.message).toContain("action");
});

test("未知工具直接放行（MCP / 动态插件）", () => {
  const r = validateToolArgs("mcp__unknown__tool", { anything: 1 }, MAP);
  expect(r.ok).toBe(true);
});

test("字符串必填参数允许空字符串（删行 / 写空文件）", () => {
  const del = validateToolArgs("edit_file", { path: "a.txt", old: "x", new: "" }, MAP);
  expect(del.ok).toBe(true);
  const createEmpty = validateToolArgs("write_file", { path: "a.txt", content: "" }, MAP);
  expect(createEmpty.ok).toBe(true);
  const missing = validateToolArgs("edit_file", { path: "a.txt", old: "x" }, MAP);
  expect(missing.ok).toBe(false);
});

test("能力工具的点号写法与 schema 下划线名视为同一工具", () => {
  const mounted = new Set(["doc_read", "read_file"]);
  // 模型按提示词里的 doc.read 调用，不能被误判成「未下发」
  expect(toolNameMounted("doc_read", mounted)).toBe(true);
  expect(toolNameMounted("doc.read", mounted)).toBe(true);
  expect(toolNameMounted("doc_read", null)).toBe(true);
  expect(toolNameMounted("doc_read", new Set(["read_file"]))).toBe(false);
});
