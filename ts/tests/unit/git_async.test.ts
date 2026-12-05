/**
 * git 工具异步化后，解析结果必须与同步版一致。
 */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commitAsync, diffFile, diffFileAsync, log, logAsync, resetRepoAsync,
  stageAsync, status, statusAsync,
} from "../../apps/server/src/domain/git.ts";
import { runGitTool } from "../../apps/server/src/domain/agent/gitTools.ts";

const gitReady = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function git(root: string, args: string[]): void {
  execFileSync("git", args, {
    cwd: root,
    stdio: "ignore",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

test.skipIf(!gitReady)("status / diff / log 的异步版与同步版一致", async () => {  const root = mkdtempSync(join(tmpdir(), "gm-git-async-"));
  try {
    git(root, ["init"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "user.name", "Tester"]);
    writeFileSync(join(root, "a.txt"), "line1\nline2\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);
    writeFileSync(join(root, "a.txt"), "line1\nline2 changed\n", "utf8");

    const s1 = status(root);
    const s2 = await statusAsync(root);
    expect(s2["files"]).toEqual(s1["files"]);
    expect(s2["branch"]).toBe(s1["branch"]);
    expect(s2["ahead"]).toBe(s1["ahead"]);
    expect(s2["behind"]).toBe(s1["behind"]);
    expect(s2["capped"]).toBe(s1["capped"]);

    const d1 = diffFile(root, "a.txt");
    const d2 = await diffFileAsync(root, "a.txt");
    expect(d2["adds"]).toBe(d1["adds"]);
    expect(d2["dels"]).toBe(d1["dels"]);
    expect(d2["binary"]).toBe(d1["binary"]);

    const l1 = log(root, 5);
    const l2 = await logAsync(root, 5);
    expect(l2["items"]).toEqual(l1["items"]);

    const stText = await runGitTool(root, "git_status", {});
    expect(stText).toContain("分支：");
    expect(stText).toContain("a.txt");
    const logText = await runGitTool(root, "git_log", { limit: 5 });
    expect(logText).toContain("init");
    const diffText = await runGitTool(root, "git_diff", { path: "a.txt" });
    expect(diffText).toContain("changed");

    // 写操作异步版：暂存 → 提交 → 重置
    writeFileSync(join(root, "b.txt"), "b\n", "utf8");
    await stageAsync(root, ["b.txt"]);
    const committed = await commitAsync(root, "add b");
    expect(committed["ok"]).toBe(true);
    const afterCommit = await logAsync(root, 5);
    expect((afterCommit["items"] as Record<string, unknown>[])[0]["subject"]).toBe("add b");
    await resetRepoAsync(root, "HEAD~1", "hard");
    expect(existsSync(join(root, "b.txt"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
