import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../../apps/server/src/domain/capBuiltin.ts";
import "../../apps/server/src/domain/taskEngine.ts";
import { chatItems, invokeCapability } from "../../apps/server/src/domain/capabilities.ts";
import { agentToolSchemas, applyHiddenTools, dedupeToolSchemas } from "../../apps/server/src/domain/agent/schemas.ts";
import { buildToolSchemaMap, validateToolArgs } from "../../apps/server/src/domain/agent/validateArgs.ts";
import { memoryToolSchema } from "../../apps/server/src/domain/memTool.ts";
import { normalizeToolName } from "../../apps/server/src/domain/agent/registry.ts";
import { closeCurrent, configureDatabase } from "../../apps/server/src/domain/db.ts";
import { MEMORY_OP_ITEM_SCHEMA } from "../../apps/server/src/domain/memTool.ts";
import { createEvent, dueReminders } from "../../apps/server/src/domain/calendar.ts";
import { parsePageRange } from "../../apps/server/src/domain/docRead.ts";

test("能力清单：对话能力与任务能力分开", () => {
  const ids = chatItems().map((c) => c.id);
  expect(ids).toContain("calendar.create");
  expect(ids).toContain("task.create");
  expect(ids).toContain("memory.apply");
  expect(ids).toContain("note.search");
  expect(ids).toContain("stock.brief");
  expect(ids).toContain("doc.read");
  expect(ids).not.toContain("search.web");
  expect(ids).not.toContain("read_file");
});

test("原生 schema 暴露能力工具，memory_apply 带详细 ops", () => {
  const schemas = agentToolSchemas({});
  const names = schemas.map((s) => (s as { function?: { name?: string } }).function?.name ?? "");
  expect(names).toContain("calendar_create");
  expect(names).toContain("task_create");
  expect(names).toContain("stock_brief");
  expect(names).toContain("set_reminder");
  expect(names).toContain("doc_read");
  const mem = schemas.find((s) => (s as { function?: { name?: string } }).function?.name === "memory_apply") as {
    function: {
      parameters: {
        properties: {
          ops: {
            items: {
              required: string[];
              properties: { op: { enum: string[] } };
            };
          };
        };
      };
    };
  };
  expect(mem.function.parameters.properties.ops.items.required).toEqual(["scope", "op"]);
  expect(mem.function.parameters.properties.ops.items.properties.op.enum).toContain("append_note");
});

test("能力 schema 类型与 handler 读取一致", () => {
  const map = buildToolSchemaMap(agentToolSchemas({}));
  const cal = validateToolArgs(
    "calendar_create",
    { title: "测试", start_at: "2026-12-15 10:00", remind_before: 600 },
    map,
  );
  expect(cal.ok).toBe(true);
  const stock = validateToolArgs("stock_state", { detail: true }, map);
  expect(stock.ok).toBe(true);
});

test("记忆 ops schema 带字段约束", () => {
  const props = (MEMORY_OP_ITEM_SCHEMA as unknown as {
    properties: Record<string, Record<string, unknown>>;
  }).properties;
  expect(props["title"]["maxLength"]).toBe(20);
  expect(props["size"]["minimum"]).toBe(8);
  expect(props["size"]["maximum"]).toBe(60);
  expect(props["color"]["enum"]).toContain("红");
  expect((props["relation"]["enum"] as string[]).length).toBeGreaterThan(5);
  expect(props["op"]["enum"]).toContain("append_note");
});

test("工具组过滤：摘掉隐藏工具并补 tool_search，空集合原样返回", () => {
  const schemas = agentToolSchemas({});
  const hidden = new Set(["render_check", "see_image", "archify"]);
  const names = (list: typeof schemas): string[] =>
    list.map((s) => (s as { function?: { name?: string } }).function?.name ?? "");
  const filtered = applyHiddenTools(schemas, hidden);
  const out = names(filtered);
  expect(out).not.toContain("render_check");
  expect(out).not.toContain("see_image");
  expect(out).not.toContain("archify");
  expect(out).toContain("tool_search");
  expect(names(applyHiddenTools(schemas, new Set()))).toEqual(names(schemas));
});

test("工具名去重：能力 memory_apply 优先于本地补的 schema", () => {
  const schemas = agentToolSchemas({});
  const names = (list: typeof schemas): string[] =>
    list.map((s) => (s as { function?: { name?: string } }).function?.name ?? "");
  const withDup = [...schemas, memoryToolSchema()];
  expect(names(withDup).filter((n) => n === "memory_apply")).toHaveLength(2);
  const deduped = dedupeToolSchemas(withDup);
  const out = names(deduped);
  expect(out.filter((n) => n === "memory_apply")).toHaveLength(1);
  expect(new Set(out).size).toBe(out.length);
  // 保留第一次出现（能力定义，ops 有详细 schema）
  const mem = deduped.find((s) => (s as { function?: { name?: string } }).function?.name === "memory_apply") as {
    function: {
      parameters: {
        properties: { ops: { items: { properties?: Record<string, unknown> } } };
      };
    };
  };
  expect(mem.function.parameters.properties.ops.items.properties).toBeDefined();
});

test("下划线工具名能归一成能力 id", () => {
  expect(normalizeToolName("calendar_create")).toBe("calendar.create");
  expect(normalizeToolName("note_search")).toBe("note.search");
  expect(normalizeToolName("memory_apply")).toBe("memory.apply");
  expect(normalizeToolName("stock_brief")).toBe("stock.brief");
});

test("OCR 页码范围解析", () => {
  expect(parsePageRange("289-292")).toEqual([289, 292]);
  expect(parsePageRange(" 7 ")).toEqual([7, 7]);
  expect(parsePageRange("292-289")).toEqual([289, 292]);
  expect(parsePageRange("289–292")).toEqual([289, 292]);
  expect(parsePageRange("abc")).toBeNull();
  expect(parsePageRange("")).toBeNull();
});

test("日程到点提醒只触发一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-cap-"));
  try {
    configureDatabase(join(dir, "assistant.db"));
    const now = Math.floor(Date.now() / 1000);
    createEvent({
      title: "测试提醒",
      start_at: now + 120,
      end_at: now + 180,
      remind_before: 300,
      check_conflict: false,
    });
    const first = dueReminders(now);
    expect(first.length).toBe(1);
    expect(first[0].text).toContain("测试提醒");
    expect(dueReminders(now)).toEqual([]);
    const [text] = await invokeCapability("calendar.list", {}, {});
    expect(text).toContain("测试提醒");
  } finally {
    closeCurrent();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 句柄释放延迟 */
    }
  }
});
