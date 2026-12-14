/**
 * 工具参数落地：search_files 的 path、search_code 的 path/pattern、fetch_url 的 query。
 * 这些参数以前在 schema 里声明或模型常传，但 handler 静默忽略。
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchFiles } from "../../apps/server/src/domain/agent/files.ts";
import { searchFilter } from "../../apps/server/src/domain/codeindex.ts";
import { pickQueryPassages } from "../../apps/server/src/domain/agent/extraTools.ts";

test("search_files 支持用 path 限定目录或单个文件", () => {
  const root = mkdtempSync(join(tmpdir(), "gm-search-scope-"));
  try {
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "a.md"), "needle in root\n", "utf8");
    writeFileSync(join(root, "sub", "b.md"), "needle in sub\n", "utf8");

    const all = searchFiles(root, { pattern: "needle" });
    expect(all.text).toContain("a.md");
    expect(all.text).toContain("b.md");

    const onlySub = searchFiles(root, { pattern: "needle", path: "sub" });
    expect(onlySub.text).toContain("b.md");
    expect(onlySub.text).not.toContain("a.md");

    const onlyFile = searchFiles(root, { pattern: "needle", path: "sub/b.md" });
    expect(onlyFile.text).toContain("b.md");
    expect(onlyFile.text).not.toContain("a.md");

    const missing = searchFiles(root, { pattern: "needle", path: "nope" });
    expect(missing.text).toContain("路径不存在");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("search_code 的 path / pattern 过滤按预期生效", () => {
  const empty = searchFilter({});
  expect(empty({ path: "any.ts", text: "" })).toBe(true);

  const byPath = searchFilter({ path: "src" });
  expect(byPath({ path: "src/a.ts", text: "" })).toBe(true);
  expect(byPath({ path: "src2/a.ts", text: "" })).toBe(false);

  const exactFile = searchFilter({ path: "src/a.ts" });
  expect(exactFile({ path: "src/a.ts", text: "" })).toBe(true);
  expect(exactFile({ path: "src/a.ts.bak", text: "" })).toBe(false);

  const byPattern = searchFilter({ path: "src", pattern: "foo\\(" });
  expect(byPattern({ path: "src/a.ts", text: "foo(1)" })).toBe(true);
  expect(byPattern({ path: "src/a.ts", text: "bar" })).toBe(false);
  expect(byPattern({ path: "lib/a.ts", text: "foo(1)" })).toBe(false);
});

test("fetch_url 的 query 只保留相关段落，无命中时退回截断原文", () => {
  const body = "导航栏\n\n考试时间 2026年12月\n\n广告推荐\n";
  const hit = pickQueryPassages(body, "考试时间 2026年12月", 200);
  expect(hit).toContain("考试时间");
  expect(hit).not.toContain("导航栏");
  expect(hit).not.toContain("广告推荐");

  const miss = pickQueryPassages(body, "完全不相关的词", 6);
  expect(miss).toBe(body.slice(0, 6));
});
