/**
 * 沙箱路径解析单测：相对路径在沙箱内可用，越界时给出可执行的提示（建议绝对路径）。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePath, SandboxError } from "../../apps/server/src/domain/agent/sandbox.ts";

let root = "";

function makeRoot(): string {
  root = mkdtempSync(join(tmpdir(), "gm-sandbox-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "a.md"), "hello");
  return root;
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("resolvePath", () => {
  test("沙箱内相对路径正常解析", () => {
    const r = makeRoot();
    const p = resolvePath(r, "docs/a.md", false, true);
    expect(p.endsWith("a.md")).toBe(true);
  });

  test("用 .. 跳出沙箱时抛错，并提示改用绝对路径", () => {
    const r = makeRoot();
    let msg = "";
    try {
      resolvePath(r, "../outside.txt", false, true);
    } catch (e) {
      msg = (e as Error).message;
      expect(e instanceof SandboxError).toBe(true);
    }
    expect(msg).toContain("越出沙箱范围");
    expect(msg).toContain("绝对路径");
    expect(msg).toContain("实际解析为");
  });

  test("沙箱内含 .. 但仍落在范围内的路径可解析", () => {
    const r = makeRoot();
    const p = resolvePath(r, "docs/../docs/a.md", false, true);
    expect(p.endsWith("a.md")).toBe(true);
  });
});
