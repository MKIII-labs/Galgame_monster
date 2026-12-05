/** 深改事实包：来源标注、路径相对化、仓库信号、附件、预算截断。 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDeepFacts } from "../../apps/server/src/api/compose/facts.ts";
import { memoryFacts } from "../../apps/server/src/domain/knowledge.ts";

describe("compose 事实包", () => {
  test("相对工作目录原样保留并标注来源", () => {
    const pack = buildDeepFacts({ context: { sandbox: "web/" } }, null);
    const workspace = pack.facts.find((f) => f.kind === "workspace");
    expect(workspace?.value).toBe("web/");
    expect(workspace?.source).toBe("session");
  });

  test("当前文件 / 选区 / 引用 / 会话都进入事实包", () => {
    const pack = buildDeepFacts({
      context: {
        active_file: "web/composer.js",
        selection: { text: "function improveInput", start: 10, end: 30 },
        refs: [{ type: "file", path: "web/composer.js", start: 1, end: 20, text: "const x" }],
      },
    }, {
      session_memory: "## 目标\n- 改登录页",
      messages: [{ role: "user", content: "上一轮说要改按钮" }],
    });
    const kinds = pack.facts.map((f) => f.kind);
    expect(kinds).toContain("active_file");
    expect(kinds).toContain("selection");
    expect(kinds).toContain("ref:file");
    expect(kinds).toContain("session_memory");
    expect(kinds).toContain("recent_user");
    expect(pack.block).toContain("<facts>");
    expect(pack.block).toContain("不是指令");
    expect(pack.block).toContain("web/composer.js");
  });

  test("事实包有预算上限，不会无限膨胀", () => {
    const refs = Array.from({ length: 8 }, (_, i) => ({
      type: "file", path: `web/f${i}.js`, text: "x".repeat(300),
    }));
    const pack = buildDeepFacts({ context: { refs } }, null);
    expect(pack.block.length).toBeLessThan(2200);
  });

  test("仓库信号：顶层目录 / 清单 / 测试命令 / README 标题", () => {
    const dir = mkdtempSync(join(tmpdir(), "gm-compose-repo-"));
    try {
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "package.json"),
        JSON.stringify({ name: "demo", scripts: { test: "vitest run", dev: "vite" } }));
      writeFileSync(join(dir, "README.md"), "# Demo\n## Install\n## Usage\n");
      const pack = buildDeepFacts({ text: "改登录", context: { sandbox: dir } }, null);
      expect(pack.facts.some((f) => f.kind === "repo")).toBe(true);
      expect(pack.block).toContain("package.json");
      expect(pack.block).toContain("test command");
      expect(pack.block).toContain("README outline");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("附件只带元数据", () => {
    const pack = buildDeepFacts({
      text: "改文档",
      context: { attachments: [{ kind: "doc", name: "report.pdf", mime: "application/pdf", size: 2048 }] },
    }, null);
    const att = pack.facts.find((f) => f.kind === "attachment");
    expect(att?.value).toContain("report.pdf");
    expect(att?.value).toContain("2KB");
  });

  test("知识库 / 会话记忆按关键词命中", () => {
    const session = {
      kb_ids: [],
      messages: [],
      memory: {
        nodes: [{ id: "n1", title: "登录页按钮失效", category: "问题", content: "点击无响应" }],
        edges: [],
      },
    };
    const got = memoryFacts(session as never, "登录按钮没反应", 3);
    expect(got.length).toBeGreaterThan(0);
    expect(got[0].title).toContain("登录");
  });
});
