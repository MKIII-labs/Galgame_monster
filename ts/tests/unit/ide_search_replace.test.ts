import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceInSandbox } from "../../apps/server/src/domain/ideEdit.ts";
import { searchInSandbox } from "../../apps/server/src/domain/ideSearch.ts";

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gm-ide-search-"));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "src", "a.js"), "const Needle = 1;\nconst needle = 2;\n");
  writeFileSync(join(root, "src", "b.md"), "# Needle doc\n\nNeedle again\n");
  writeFileSync(join(root, "dist", "out.js"), "const Needle = 3;\n");
});
afterAll(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

test("搜索支持 include / exclude / 大小写 / 正则与进度回调", async () => {
  const progress: number[] = [];
  const res = await searchInSandbox(root, {
    query: "needle", regex: false, caseSensitive: false, include: "src/**", exclude: "*.md",
  }, { onProgress: (p) => { progress.push(p.total); } });
  expect(res.total).toBe(2);
  expect(res.matchedFiles).toEqual(["src/a.js"]);
  expect(res.hits.map((h) => h.line)).toEqual([1, 2]);
  expect(progress.length).toBeGreaterThan(0);
});

test("搜索默认包含 dist，exclude 排除后命中消失", async () => {
  const all = await searchInSandbox(root, { query: "Needle", regex: false, caseSensitive: true });
  expect(all.total).toBe(4);
  const noDist = await searchInSandbox(root, {
    query: "Needle", regex: false, caseSensitive: true, exclude: "dist/**",
  });
  expect(noDist.total).toBe(3);
  expect(noDist.matchedFiles.some((p) => p.startsWith("dist/"))).toBe(false);
});

test("搜索支持 path 限定单文件与正则", async () => {
  const res = await searchInSandbox(root, {
    query: "^const\\s+Needle", regex: true, caseSensitive: true, path: "src/a.js",
  });
  expect(res.total).toBe(1);
  expect(res.hits[0]).toMatchObject({ path: "src/a.js", line: 1 });
});

test("搜索取消：shouldStop 后停止扫描", async () => {
  let seen = 0;
  const res = await searchInSandbox(root, {
    query: "Needle", regex: false, caseSensitive: true,
  }, {
    onProgress: () => { seen += 1; },
    shouldStop: () => seen >= 1,
  });
  expect(res.scanned).toBeLessThan(res.totalFiles);
});

test("全局替换 dry-run 支持 exclude 且不写盘", () => {
  const plan = replaceInSandbox({
    sid: "s_test", sandbox: root, query: "Needle", regex: false, caseSensitive: true,
    replacement: "NeedleX", glob: "", exclude: "dist/**", dryRun: true,
  });
  expect(plan["dry_run"]).toBe(true);
  expect(plan["total"]).toBe(3);
  expect((plan["files"] as Array<{ path: string }>).some((f) => f.path.startsWith("dist/"))).toBe(false);
});
