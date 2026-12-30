/**
 * 工具调用解析的离线 parity：期望值由 Python 版导出
 * （ts/tools/dump_agent_cases.py → fixtures/agent_calls.json）。
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test } from "bun:test";
import fixture from "../parity/fixtures/agent_calls.json";
import {
  isKnownTool,
  metaNormalize,
  normalizeArgs,
  normalizeToolName,
} from "../../apps/server/src/domain/agent/registry.ts";
import { parseCalls, normalizeCall } from "../../apps/server/src/domain/agent/calls.ts";

type Case = { input: any; out: any };
const f = fixture as unknown as Record<string, Case[]>;

test("agent: normalize_call 与 Python 一致", () => {
  for (const c of f["normalize_call"]) {
    expect(normalizeCall(c.input)).toEqual(c.out);
  }
});

test("agent: parse_calls 与 Python 一致", () => {
  for (const c of f["parse_calls"]) {
    expect(parseCalls(c.input)).toEqual(c.out);
  }
});

test("agent: parseCalls 不限制单轮调用条数（超过 10 条全部保留）", () => {
  const calls = Array.from({ length: 12 }, (_, i) => ({
    tool: "read_file", args: { path: `f${i}.txt` },
  }));
  expect(parseCalls(JSON.stringify({ calls })).length).toBe(12);
});

test("agent: is_known_tool 与 Python 一致", () => {
  for (const c of f["is_known_tool"]) {
    expect(isKnownTool(c.input)).toBe(c.out);
  }
});

test("agent: normalize_tool_name 与 Python 一致", () => {
  for (const c of f["normalize_tool_name"]) {
    expect(normalizeToolName(c.input)).toBe(c.out);
  }
});

test("agent: normalize_args 与 Python 一致", () => {
  for (const c of f["normalize_args"]) {
    const [tool, args] = c.input as [string, unknown];
    expect(normalizeArgs(tool, args)).toEqual(c.out);
  }
});

test("agent: tool_meta.normalize 与 Python 一致", () => {
  for (const c of f["meta_normalize"]) {
    const [name, args] = c.input as [string, unknown];
    const got = metaNormalize(name, args);
    expect(got ? [got[0], got[1]] : null).toEqual(c.out);
  }
});
