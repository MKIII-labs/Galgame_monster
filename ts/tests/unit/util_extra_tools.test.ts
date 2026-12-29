/**
 * 扩展工具桥：schema 覆盖 + 无外部依赖的分支。
 *
 * 不启动浏览器 / 视觉模型 / 子代理；只验证参数收敛、错误路径与纯本地工具。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentToolSchemas, readOnlyToolSchemas,
} from "../../apps/server/src/domain/agent/schemas.ts";
import {
  extraWritesFiles, isExtraExecutable, runExtraTool,
} from "../../apps/server/src/domain/agent/extraTools.ts";

type Dict = Record<string, unknown>;

let dirs: string[] = [];

function tempDir(prefix = "gm-extra-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  dirs = [];
});

function schemaNames(cfg: Dict = {}): Set<string> {
  const out = new Set<string>();
  for (const s of agentToolSchemas(cfg)) {
    const fn = (s as Dict)["function"] as Dict | undefined;
    if (fn && fn["name"]) out.add(String(fn["name"]));
  }
  return out;
}

describe("扩展工具 schema", () => {
  test("媒体 / 视觉 / 素材 / LSP / 工作流都下发", () => {
    const names = schemaNames();
    for (const n of [
      "see_image", "image_compare", "image_analyze", "render_check", "visual_check",
      "render_views", "geometry_compare", "scene_assert", "archify",
      "asset_scan", "asset_convert", "asset_atlas", "asset_inline", "asset_validate",
      "mesh_inspect", "audio_probe", "audio_compare", "doc_create",
      "open_preview", "deploy_site", "fetch_url", "sleep", "research_note",
      "find_symbol", "check_code", "code_context", "impact", "search_code",
      "lsp_diagnostics", "lsp_definition", "lsp_references", "lsp_rename",
      "lsp_hover", "lsp_symbols", "lsp_implementation", "lsp_calls",
      "run_workflow", "workflow_status", "workflow_resume", "workflow_cancel",
      "explore", "delegate", "explore_status", "explore_result",
      "explore_cancel", "explore_followup",
    ]) {
      expect(names.has(n)).toBe(true);
    }
  });

  test("git_commit 按配置下发；Computer Use 只在显式开启时下发", () => {
    expect(schemaNames({ git_commit_mode: "off" }).has("git_commit")).toBe(false);
    expect(schemaNames({ git_commit_mode: "ask" }).has("git_commit")).toBe(true);
    expect(schemaNames().has("computer_open")).toBe(false);
    const on = schemaNames({ computer_enabled: true });
    expect(on.has("computer_open")).toBe(true);
    expect(on.has("computer_resize")).toBe(true);
    expect(on.has("computer_tabs")).toBe(true);
  });

  test("写类工具与 archify 的动态写判定", () => {
    expect(extraWritesFiles("doc_create", {})).toBe(true);
    expect(extraWritesFiles("asset_convert", {})).toBe(true);
    expect(extraWritesFiles("archify", { action: "finalize" })).toBe(true);
    expect(extraWritesFiles("archify", { action: "schema" })).toBe(false);
    expect(extraWritesFiles("see_image", {})).toBe(false);
  });

  test("执行器分工：读取类不在扩展桥，媒体 / 工作流在", () => {
    expect(isExtraExecutable("see_image")).toBe(true);
    expect(isExtraExecutable("run_workflow")).toBe(true);
    expect(isExtraExecutable("read_file")).toBe(false);
    expect(isExtraExecutable("shell")).toBe(false);
  });
});

describe("只读 / 对话模式的联网工具", () => {
  function namesOf(schemas: Dict[]): Set<string> {
    const out = new Set<string>();
    for (const s of schemas) {
      const fn = (s as Dict)["function"] as Dict | undefined;
      if (fn && fn["name"]) out.add(String(fn["name"]));
    }
    return out;
  }

  test("搜索就绪时下发 web_search / fetch_url / research_note", () => {
    const names = namesOf(readOnlyToolSchemas({}, { searchReady: true }));
    expect(names.has("web_search")).toBe(true);
    expect(names.has("fetch_url")).toBe(true);
    expect(names.has("research_note")).toBe(true);
    expect(names.has("finish")).toBe(true);
  });

  test("搜索未就绪时不下发 web_search，但仍可抓取正文", () => {
    const names = namesOf(readOnlyToolSchemas({}, { searchReady: false }));
    expect(names.has("web_search")).toBe(false);
    expect(names.has("fetch_url")).toBe(true);
    expect(names.has("research_note")).toBe(true);
  });

  test("Agent 模式同样按 searchReady 开关 web_search", () => {
    expect(namesOf(agentToolSchemas({}, { searchReady: false })).has("web_search"))
      .toBe(false);
    expect(namesOf(agentToolSchemas({}, { searchReady: true })).has("web_search"))
      .toBe(true);
  });

  test("纯对话与带沙箱无 Agent 等价：只读 schema 含读取类与 skill_read，不含写入 / 命令", () => {
    const names = namesOf(readOnlyToolSchemas({}, { searchReady: true }));
    expect(names.has("list_dir")).toBe(true);
    expect(names.has("read_file")).toBe(true);
    expect(names.has("search_files")).toBe(true);
    expect(names.has("skill_read")).toBe(true);
    expect(names.has("web_search")).toBe(true);
    expect(names.has("ask_user")).toBe(true);
    expect(names.has("finish")).toBe(true);
    expect(names.has("write_file")).toBe(false);
    expect(names.has("run_command")).toBe(false);
  });
});

describe("扩展工具执行（本地分支）", () => {
  test("未知工具返回 null，不误吞", async () => {
    expect(await runExtraTool(tempDir(), "not_a_tool", {})).toBeNull();
  });

  test("fetch_url 拒绝非 http 地址（不联网）", async () => {
    const [res] = await Promise.all([
      runExtraTool("", "fetch_url", { url: "file:///etc/passwd" }),
    ]);
    expect(res?.text.startsWith("❌")).toBe(true);
  });

  test("sleep 支持 0 秒且不做无意义等待", async () => {
    const res = await runExtraTool("", "sleep", { seconds: 0 });
    expect(res?.text).toContain("0 秒");
  });

  test("research_note 走会话台账", async () => {
    const res = await runExtraTool("", "research_note", { action: "status" }, { sid: "s-extra" });
    expect(res?.text).toBeTruthy();
  });

  test("check_code：路径不存在 / 可检查文件", async () => {
    const root = tempDir();
    const missing = await runExtraTool(root, "check_code", { path: "nope" });
    expect(missing?.text).toContain("路径不存在");
    writeFileSync(join(root, "ok.js"), "const a = 1;\n", "utf8");
    const ok = await runExtraTool(root, "check_code", { path: "." });
    expect(ok?.text).toMatch(/语法体检/);
  });

  test("asset_scan 在空目录给出报告", async () => {
    const root = tempDir();
    const res = await runExtraTool(root, "asset_scan", {});
    expect(res?.text).toBeTruthy();
    expect(res?.text.startsWith("❌")).toBe(false);
  });

  test("lsp 读取类在缺 path 时给可读错误", async () => {
    const res = await runExtraTool(tempDir(), "lsp_definition", { line: 2 });
    expect(res?.text).toContain("缺少 path");
    const diag = await runExtraTool(tempDir(), "lsp_diagnostics", {});
    expect(diag?.text).toBeTruthy();
  });
});
