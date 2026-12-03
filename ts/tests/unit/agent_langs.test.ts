/** 项目语言画像：识别语言 / 包管理器 / 构建 / 测试命令。 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileLine } from "../../apps/server/src/domain/agent/langs.ts";

const dirs: string[] = [];
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "gm-langs-"));
  dirs.push(d);
  return d;
}

afterAll(() => {
  dirs.forEach((d) => {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  });
});

test("Node / TypeScript / bun 画像", () => {
  const root = dir();
  writeFileSync(join(root, "package.json"), JSON.stringify({
    scripts: { test: "bun test", build: "bun run build" },
  }));
  writeFileSync(join(root, "bun.lockb"), "");
  writeFileSync(join(root, "tsconfig.json"), "{}");
  const line = profileLine(root);
  expect(line).toContain("【项目画像】");
  expect(line).toContain("Node");
  expect(line).toContain("TypeScript");
  expect(line).toContain("包管理：bun");
  expect(line).toContain("构建：bun run build");
  expect(line).toContain("测试：bun test");
});

test("Python / poetry 画像", () => {
  const root = dir();
  writeFileSync(join(root, "pyproject.toml"), "[project]\nname='x'\n");
  writeFileSync(join(root, "poetry.lock"), "");
  const line = profileLine(root);
  expect(line).toContain("语言：Python");
  expect(line).toContain("包管理：poetry");
  expect(line).toContain("测试：python -m pytest -q");
  expect(line).toContain("构建：poetry build");
});

test("没有识别到标记时返回空串", () => {
  expect(profileLine(dir())).toBe("");
});
