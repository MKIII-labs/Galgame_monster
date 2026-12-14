/**
 * skill_read 的参考文件名参数兼容（2026-12-14 21:30 停止异常）：
 * schema 字段叫 file，但模型会按其它工具习惯传 path / filename；
 * 只认 file 时把「读参考」静默降级成返回正文，模型会反复重试直到用户点停止。
 */
import { describe, expect, test } from "bun:test";
import { skillReadFileArg } from "../../apps/server/src/domain/skills.ts";

describe("skillReadFileArg", () => {
  test("标准字段 file", () => {
    expect(skillReadFileArg({ name: "知识点笔记", file: "references/rubric.md" }))
      .toBe("references/rubric.md");
  });

  test("兼容模型传的 path / filename", () => {
    expect(skillReadFileArg({ name: "知识点笔记", path: "references/gold-example.md" }))
      .toBe("references/gold-example.md");
    expect(skillReadFileArg({ filename: "references/domain-variants.md" }))
      .toBe("references/domain-variants.md");
  });

  test("都不传时为空（读取正文）", () => {
    expect(skillReadFileArg({ name: "知识点笔记" })).toBe("");
    expect(skillReadFileArg({ name: "知识点笔记", path: "   " })).toBe("   ".trim());
  });
});
