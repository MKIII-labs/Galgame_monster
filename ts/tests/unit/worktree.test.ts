/**
 * 本地 git worktree 隔离：创建 / 变更收集 / 补丁 / 回写 / 冲突 / 清理。
 * 用临时 git 仓库，不依赖网络。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

const root = mkdtempSync(join(tmpdir(), "gm-wt-"));
const repo = join(root, "repo");
const dataDir = join(root, "data");
mkdirSync(repo, { recursive: true });
mkdirSync(join(repo, "pkg"), { recursive: true });
process.env.GM_DATA_DIR = dataDir;

function git(args: string[], cwd = repo): { code: number; out: string } {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  return { code: r.status ?? -1, out: String(r.stdout ?? "") + String(r.stderr ?? "") };
}

let wt: typeof import("../../apps/server/src/domain/agent/worktree.ts");

beforeAll(async () => {
  git(["init"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "tester"]);
  git(["config", "core.autocrlf", "false"]);
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, "pkg", "c.txt"), "pkg\n");
  git(["add", "-A"]);
  git(["commit", "-m", "init"]);
  wt = await import("../../apps/server/src/domain/agent/worktree.ts");
});

afterAll(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

test("repoInfo：识别仓库根与沙箱相对路径", () => {
  const [info, err] = wt.repoInfo(repo);
  expect(err).toBe("");
  expect(info?.repo.toLowerCase().endsWith("repo")).toBe(true);
  expect(info?.rel).toBe("");
  const [sub] = wt.repoInfo(join(repo, "pkg"));
  expect(sub?.rel).toBe("pkg");
  const outside = mkdtempSync(join(tmpdir(), "gm-notgit-"));
  const [bad, badErr] = wt.repoInfo(outside);
  expect(bad).toBeNull();
  expect(badErr).toContain("不是 git 仓库");
  rmSync(outside, { recursive: true, force: true });
});

test("create：带上未提交改动与未跟踪文件", () => {
  writeFileSync(join(repo, "a.txt"), "two\n");   // 未提交改动
  writeFileSync(join(repo, "b.txt"), "untracked\n"); // 未跟踪
  const state = wt.create(repo, "agent-1", "batch-1");
  expect(state.ok).toBe(true);
  expect(state.sandbox).toBe(state.path);
  expect(readFileSync(join(state.sandbox, "a.txt"), "utf8")).toBe("two\n");
  expect(readFileSync(join(state.sandbox, "b.txt"), "utf8")).toBe("untracked\n");
  expect(state.base.length).toBeGreaterThan(0);
});

// 真实 git 子进程：机器繁忙时会超过 bun 默认 5 秒，给足余量
test("changes / patch / apply：改动收集并回写主仓库", () => {
  const state = wt.create(repo, "agent-2", "batch-1");
  expect(state.ok).toBe(true);
  writeFileSync(join(state.sandbox, "a.txt"), "three\n");
  writeFileSync(join(state.sandbox, "new.txt"), "brand new\n");
  const files = wt.changes(state);
  const byPath = new Map(files.map((f) => [f.path, f]));
  expect(byPath.get("a.txt")?.status).toBe("modified");
  expect(byPath.get("new.txt")?.status).toBe("added");
  expect(files.every((f) => !f.outside)).toBe(true);

  const made = wt.patch(state);
  expect(made.error).toBe("");
  expect(made.data.length).toBeGreaterThan(0);
  expect(existsSync(state.patchPath)).toBe(true);
  expect(wt.applyCheck(repo, made.data)).toEqual([true, ""]);
  expect(wt.applyPatch(repo, made.data)).toEqual([true, ""]);
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("three\n");
  expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("brand new\n");
  wt.remove(state);
  expect(existsSync(state.path)).toBe(false);
}, 20000);

test("冲突：主仓库被改过后 applyCheck 失败", () => {
  const state = wt.create(repo, "agent-3", "batch-2");
  expect(state.ok).toBe(true);
  writeFileSync(join(state.sandbox, "a.txt"), "from-worktree\n");
  const made = wt.patch(state);
  writeFileSync(join(repo, "a.txt"), "changed-meanwhile\n");
  const [ok, err] = wt.applyCheck(repo, made.data);
  expect(ok).toBe(false);
  expect(err.length).toBeGreaterThan(0);
  // 还原后续用例的基线
  writeFileSync(join(repo, "a.txt"), "three\n");
  wt.remove(state);
}, 20000);

test("沙箱在子目录：路径相对化 + 沙箱外改动标记", () => {
  const state = wt.create(join(repo, "pkg"), "agent-4", "batch-3");
  expect(state.ok).toBe(true);
  expect(state.sandbox).toBe(join(state.path, "pkg"));
  writeFileSync(join(state.sandbox, "c.txt"), "pkg2\n");
  writeFileSync(join(state.path, "outside.txt"), "out\n");
  const files = wt.changes(state);
  const inside = files.find((f) => f.path === "c.txt");
  const outside = files.find((f) => f.path === "outside.txt");
  expect(inside?.outside).toBe(false);
  expect(outside?.outside).toBe(true);
  expect(files.some((f) => f.path === "pkg/c.txt")).toBe(false);
  wt.remove(state);
});

test("非 git 沙箱：create 返回明确错误，不抛异常", () => {
  const plain = mkdtempSync(join(tmpdir(), "gm-plain-"));
  const state = wt.create(plain, "agent-5", "batch-4");
  expect(state.ok).toBe(false);
  expect(state.error.length).toBeGreaterThan(0);
  rmSync(plain, { recursive: true, force: true });
});

test("explore 接线：两个可写子代理各用一份 worktree，跑完回写主仓库", async () => {
  const explore = await import("../../apps/server/src/domain/explore.ts");
  const { runWriteTool } = await import("../../apps/server/src/domain/agent/writeTools.ts");
  const events: string[] = [];
  const rounds = new Map<string, number>();
  const res = await explore.run({
    agents: [
      { agent: "coder", task: "写一个文件" },
      { agent: "coder", task: "写另一个文件" },
    ],
  }, {
    sandbox: repo,
    allowWrite: true,
    worktreeIsolation: "always",
    ttl: 0,
    roles: {
      coder: { name: "写手", tools: ["write_file"], allow_write: true, prompt: "写文件" },
    },
    emit: (ev) => { events.push(String(ev["type"])); },
    chatFn: async (c) => {
      const key = String(c.sandbox ?? "");
      const n = (rounds.get(key) ?? 0) + 1;
      rounds.set(key, n);
      if (n === 1) {
        return {
          visible: "", usage: {}, stream_state: "done",
          tool_calls: [{
            tool: "write_file",
            args: { path: `out-${key.split(/[\\/]/).pop()}.txt`, content: key },
          }],
        };
      }
      return { visible: "完成", tool_calls: [], usage: {}, stream_state: "done" };
    },
    worktreeWriteTool: (sb: string) => {
      return (name: string, args: Dict) => {
        const out = runWriteTool(sb, name, args);
        return [Boolean(out) && !String(out?.text ?? "").trimStart().startsWith("❌"),
          out?.text ?? ""] as [boolean, string];
      };
    },
    worktreeApply: (info: Dict) => {
      const target = String(info["sandbox"] ?? repo);
      const data = info["patch"] as Buffer;
      const [ok, err] = wt.applyCheck(target, data);
      if (!ok) return { applied: false, error: err };
      const [ok2, err2] = wt.applyPatch(target, data);
      return ok2 ? { applied: true, note: "ok" } : { applied: false, error: err2 };
    },
  });
  expect(res["ok"]).toBe(true);
  expect(events.filter((t) => t === "worktree_start")).toHaveLength(2);
  expect(events.filter((t) => t === "worktree_done")).toHaveLength(2);
  const results = res["results"] as Dict[];
  expect(results).toHaveLength(2);
  for (const r of results) {
    const info = r["worktree"] as Dict;
    expect(info["applied"]).toBe(true);
  }
  const made = readdirSync(repo).filter((f) => f.startsWith("out-") && f.endsWith(".txt"));
  expect(made.length).toBe(2);
}, 120000);
