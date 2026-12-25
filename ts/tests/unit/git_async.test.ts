/**
 * git 工具全异步化后，状态 / diff / log / 写操作的基础行为（Phase 4 去掉同步镜像）。
 */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commit, diffFile, log, resetRepo, stage, status,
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

test.skipIf(!gitReady)("status / diff / log 全异步基础行为", async () => {  const root = mkdtempSync(join(tmpdir(), "gm-git-async-"));
  try {
    git(root, ["init"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "user.name", "Tester"]);
    writeFileSync(join(root, "a.txt"), "line1\nline2\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);
    writeFileSync(join(root, "a.txt"), "line1\nline2 changed\n", "utf8");

    const s2 = await status(root);
    expect((s2["files"] as Array<Record<string, unknown>>).some((f) => f["path"] === "a.txt")).toBe(true);
    expect(typeof s2["branch"]).toBe("string");
    expect(s2["capped"]).toBe(false);

    const d2 = await diffFile(root, "a.txt");
    expect(d2["adds"]).toBe(1);
    expect(d2["dels"]).toBe(1);
    expect(d2["binary"]).toBe(false);
    expect((d2["document"] as Record<string, unknown>)["render_mode"]).toBe("monaco-diff");

    const l2 = await log(root, 5);
    expect(String((l2["items"] as Record<string, unknown>[])[0]["subject"])).toBe("init");

    const stText = await runGitTool(root, "git_status", {});
    expect(stText).toContain("分支：");
    expect(stText).toContain("a.txt");
    const logText = await runGitTool(root, "git_log", { limit: 5 });
    expect(logText).toContain("init");
    const diffText = await runGitTool(root, "git_diff", { path: "a.txt" });
    expect(diffText).toContain("changed");

    // 写操作：暂存 → 提交 → 重置
    writeFileSync(join(root, "b.txt"), "b\n", "utf8");
    await stage(root, ["b.txt"]);
    const committed = await commit(root, "add b");
    expect(committed["ok"]).toBe(true);
    const afterCommit = await log(root, 5);
    expect((afterCommit["items"] as Record<string, unknown>[])[0]["subject"]).toBe("add b");
    await resetRepo(root, "HEAD~1", "hard");
    expect(existsSync(join(root, "b.txt"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
