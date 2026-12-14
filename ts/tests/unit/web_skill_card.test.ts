/**
 * 对话里的 Skill 卡片（web/skill-card.js）：
 * 1) 参考文件读取要解析出文件名，与主流程卡片区分开；
 * 2) 从 SKILL.md 取正文时要剥掉 frontmatter，与设置编辑器正文一致。
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

interface SkillCardHelpers {
  skillResultParts: (text: string) => {
    name: string; file: string; body: string; failed: boolean;
  };
  skillStripFrontmatter: (text: string) => string;
  skillArgFile: (args: Record<string, unknown>) => string;
}

function load(): SkillCardHelpers {
  const src = readFileSync(new URL("../../../web/skill-card.js", import.meta.url), "utf8");
  const fn = new Function(
    "window", "document",
    src + "\nreturn { skillResultParts, skillStripFrontmatter, skillArgFile };",
  );
  return fn({}, {}) as SkillCardHelpers;
}

describe("Skill 卡片结果解析", () => {
  const h = load();

  test("主流程：保留 Skill 名，没有参考文件", () => {
    const p = h.skillResultParts("【Skill：知识点笔记】\n# 知识点笔记\n正文");
    expect(p.name).toBe("知识点笔记");
    expect(p.file).toBe("");
    expect(p.body).toBe("# 知识点笔记\n正文");
    expect(p.failed).toBe(false);
  });

  test("参考文件：解析出文件名并从正文剥离头部", () => {
    const p = h.skillResultParts(
      "【Skill：知识点笔记】\n【参考文件：references/rubric.md】\n# Rubric\n内容",
    );
    expect(p.name).toBe("知识点笔记");
    expect(p.file).toBe("references/rubric.md");
    expect(p.body).toBe("# Rubric\n内容");
    expect(p.failed).toBe(false);
  });

  test("失败结果保留错误正文并标记失败", () => {
    const p = h.skillResultParts("❌ 没有这个参考文件：references/x.md。可用：rubric.md");
    expect(p.failed).toBe(true);
    expect(p.body).toContain("没有这个参考文件");
  });

  test("参数里 file / path / filename 都能识别", () => {
    expect(h.skillArgFile({ file: "references/a.md" })).toBe("references/a.md");
    expect(h.skillArgFile({ path: "references/b.md" })).toBe("references/b.md");
    expect(h.skillArgFile({ name: "x" })).toBe("");
  });

  test("SKILL.md 去 frontmatter 后与编辑器正文一致", () => {
    const body = h.skillStripFrontmatter("---\nname: 测试\n---\n\n# 标题\n正文\n");
    expect(body).toBe("# 标题\n正文");
    expect(h.skillStripFrontmatter("# 无 frontmatter")).toBe("# 无 frontmatter");
  });
});
