/**
 * 本地 git worktree 隔离：给每个可写子代理一份独立工作区（对齐 app/worktree.py）。
 *
 * 为什么要隔离：全局写锁只保证「不并发写盘」，两个子代理先后改同一个文件时
 * 后写者仍可能覆盖前者的改动。
 *
 * 做法：
 * 1. `git worktree add --detach` 在 data/worktrees/<batch>/<agent> 建一份工作区；
 * 2. 把当前工作区状态带过去（stash create 带上 staged/unstaged 改动，再补拷未跟踪文件）；
 * 3. 在 worktree 里做一个基线提交（commit-tree + reset --soft，不跑 hook、不动分支）；
 * 4. 跑完收集「变更文件列表 + 统一补丁」，由调用方审批后 `git apply` 回主沙箱。
 *
 * 边界：只在本地跑 git，不联网；不是 git 仓库 / 没有提交 / 建 worktree 失败时
 * create 返回 ok=false + error，调用方退回共享沙箱。除 changes 外不主动抛异常，
 * 失败统一返回明确错误或降级。
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { DATA_DIR } from "@gm/shared";

export const GIT_TIMEOUT = 60; // 单条 git 命令超时（秒）
export const PATCH_MAX = 8 * 1024 * 1024; // 补丁上限（字节）
export const UNTRACKED_FILE_MAX = 2 * 1024 * 1024; // 单个未跟踪文件最大拷贝体积
export const UNTRACKED_TOTAL_MAX = 32 * 1024 * 1024; // 一批未跟踪文件的总拷贝上限
export const KEEP_DAYS = 1.0; // data/worktrees 下残留目录的保留天数
export const NAME_MAX = 40;

export class WorktreeError extends Error {}

// ---------------------------------------------------------------- git 执行

export interface GitResult {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  error?: Error;
}

export interface GitRunOptions {
  input?: Buffer | string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
}

/** 可替换的 git 执行器（测试注入假结果，不真的跑 git）。 */
export type GitRunner = (cmd: string, args: string[], opts: GitRunOptions) => GitResult;

const spawnGit: GitRunner = (cmd, args, opts) => {
  const res = spawnSync(cmd, args, {
    input: opts.input,
    env: opts.env,
    timeout: (opts.timeout ?? GIT_TIMEOUT) * 1000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: res.status,
    stdout: (res.stdout as Buffer) ?? Buffer.alloc(0),
    stderr: (res.stderr as Buffer) ?? Buffer.alloc(0),
    error: res.error as Error | undefined,
  };
};

let gitRunner: GitRunner = spawnGit;

/** 注入 / 还原 git 执行器；传 null 还原默认实现。 */
export function setGitRunner(fn: GitRunner | null): void {
  gitRunner = fn ?? spawnGit;
}

function git(
  repo: string,
  args: string[],
  data?: Buffer | string,
  timeout = GIT_TIMEOUT,
  envExtra?: NodeJS.ProcessEnv,
): GitResult {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "echo",
    GIT_OPTIONAL_LOCKS: "0",
    ...(envExtra ?? {}),
  };
  const argv = ["git", "-C", String(repo), ...args.map(String)];
  const res = gitRunner(argv[0], argv.slice(1), { input: data, env, timeout });
  if (res.error) throw new WorktreeError(res.error.message);
  return res;
}

function err(proc: GitResult): string {
  const raw = proc.stderr.length ? proc.stderr : proc.stdout;
  const text = raw.toString("utf8").trim();
  return text.split(/\s+/).filter(Boolean).join(" ").slice(0, 300)
    || `git 退出码 ${proc.status ?? -1}`;
}

function real(path: string): string {
  const abs = resolve(path || ".");
  let out = abs;
  try {
    out = realpathSync.native(abs);
  } catch {
    try {
      out = realpathSync(abs);
    } catch {
      out = abs;
    }
  }
  return process.platform === "win32" ? out.toLowerCase() : out;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- worktree

export class Worktree {
  /** ok=false 时 error 说明为什么没建成。 */
  ok = false;
  error = "";
  repo = ""; // 主仓库根目录
  rel = ""; // 主沙箱相对仓库根的路径（"" = 沙箱就是仓库根）
  path = ""; // worktree 根目录
  sandbox = ""; // worktree 里与主沙箱对应的目录
  base = ""; // 基线提交
  patchPath = ""; // 补丁落盘位置（供冲突时人工处理）
  batch = "";
  name = "";

  display(): string {
    return `worktree:${this.name || "agent"}`;
  }
}

/** 目录名：只留安全字符；非 ASCII（如中文 id）会撞名，所以尾部带内容哈希。 */
export function safeWorktreeName(name: unknown): string {
  const raw = String(name ?? "");
  const s = raw.replace(/[^0-9A-Za-z_.-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, NAME_MAX) || "agent";
  return `${s}-${createHash("sha1").update(raw).digest("hex").slice(0, 6)}`;
}

export interface RepoInfo {
  repo: string;
  rel: string;
}

/** 沙箱所在的 git 仓库信息；返回 [info, 错误]。 */
export function repoInfo(sandbox: unknown): [RepoInfo | null, string] {
  const root = resolve(String(sandbox ?? ""));
  if (!root || !isDir(root)) return [null, "沙箱目录不存在"];
  let proc: GitResult;
  try {
    proc = git(root, ["rev-parse", "--show-toplevel"]);
  } catch (e) {
    return [null, `无法执行 git：${(e as Error).message}`];
  }
  if (proc.status !== 0) return [null, "沙箱不是 git 仓库"];
  const repo = proc.stdout.toString("utf8").trim();
  if (!repo || !isDir(repo)) return [null, "无法定位 git 仓库根目录"];
  let head: GitResult;
  try {
    head = git(repo, ["rev-parse", "--verify", "HEAD"]);
  } catch (e) {
    return [null, `无法执行 git：${(e as Error).message}`];
  }
  if (head.status !== 0) return [null, "仓库还没有任何提交，无法建 worktree"];
  let rel = relative(real(root), real(repo)).split(sep).join("/");
  if (rel === ".") rel = "";
  if (rel.startsWith("../")) return [null, "沙箱不在这个 git 仓库里"];
  return [{ repo, rel }, ""];
}

function purge(repo: string, path: string): void {
  try {
    if (isDir(path)) git(repo, ["worktree", "remove", "--force", path]);
  } catch {
    /* 残留目录清不掉就交给下面的 rmtree */
  }
  rmSync(path, { recursive: true, force: true });
  try {
    git(repo, ["worktree", "prune"]);
  } catch {
    /* ignore */
  }
}

/** 清理 data/worktrees 下超期的残留目录（进程崩溃时来不及 remove）。 */
function pruneOld(keepDays = KEEP_DAYS): void {
  const base = join(DATA_DIR, "worktrees");
  if (!isDir(base)) return;
  const limit = Date.now() / 1000 - Math.max(0, Number(keepDays) || 0) * 86400;
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return;
  }
  for (const batch of names) {
    const bpath = join(base, batch);
    if (!isDir(bpath)) continue;
    let old = false;
    try {
      old = statSync(bpath).mtimeMs / 1000 < limit;
    } catch {
      continue;
    }
    if (!old) continue;
    rmSync(bpath, { recursive: true, force: true });
  }
}

/** 补拷未跟踪文件：stash create 带不上它们，但子代理常常要读。 */
function copyUntracked(wt: Worktree): void {
  let proc: GitResult;
  try {
    proc = git(wt.repo, ["ls-files", "--others", "--exclude-standard", "-z"]);
  } catch {
    return;
  }
  if (proc.status !== 0) return;
  let total = 0;
  for (const raw of proc.stdout.toString("utf8").split("\u0000")) {
    if (!raw) continue;
    const rel = raw.replace(/\\/g, "/");
    if (wt.rel && !(rel === wt.rel || rel.startsWith(wt.rel + "/"))) continue;
    const src = join(wt.repo, ...rel.split("/"));
    let size = 0;
    try {
      size = statSync(src).size;
    } catch {
      continue;
    }
    if (size > UNTRACKED_FILE_MAX || total + size > UNTRACKED_TOTAL_MAX) continue;
    const dst = join(wt.path, ...rel.split("/"));
    try {
      mkdirSync(dirname(dst) || wt.path, { recursive: true });
      copyFileSync(src, dst);
      total += size;
    } catch {
      /* 单个文件失败不影响其它文件 */
    }
  }
}

/**
 * 在 worktree 里做一个基线提交：之后 `git diff HEAD` 就是子代理的改动。
 *
 * 用 write-tree + commit-tree + reset --soft 而不是 `git commit`：
 * 不触发任何 hook，也不移动任何分支（detached HEAD）。
 */
function commitBaseline(wt: Worktree, rev: string): [string, string] {
  let proc = git(wt.path, ["add", "-A"]);
  if (proc.status !== 0) return ["", `基线登记失败：${err(proc)}`];
  proc = git(wt.path, ["write-tree"]);
  const tree = proc.stdout.toString("ascii").trim();
  if (proc.status !== 0 || !tree) return ["", `基线登记失败：${err(proc)}`];
  const ident: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: "gm-agent", GIT_AUTHOR_EMAIL: "agent@localhost",
    GIT_COMMITTER_NAME: "gm-agent", GIT_COMMITTER_EMAIL: "agent@localhost",
  };
  proc = git(wt.path, ["commit-tree", tree, "-p", rev, "-m", "gm worktree base"],
    undefined, GIT_TIMEOUT, ident);
  const base = proc.stdout.toString("ascii").trim();
  if (proc.status !== 0 || !base) return ["", `基线登记失败：${err(proc)}`];
  proc = git(wt.path, ["reset", "--soft", base]);
  if (proc.status !== 0) return ["", `基线登记失败：${err(proc)}`];
  return [base, ""];
}

/** 给一个子代理建隔离工作区。失败返回 Worktree(ok=false, error=...)。 */
export function create(sandbox: unknown, name: unknown, batch = ""): Worktree {
  const wt = new Worktree();
  wt.name = safeWorktreeName(name);
  wt.batch = safeWorktreeName(batch || "adhoc");
  try {
    pruneOld();
    const [info, infoErr] = repoInfo(sandbox);
    if (!info) {
      wt.error = infoErr;
      return wt;
    }
    wt.repo = info.repo;
    wt.rel = info.rel;
    wt.path = join(DATA_DIR, "worktrees", wt.batch, wt.name);
    wt.patchPath = join(DATA_DIR, "worktrees", wt.batch, wt.name + ".diff");
    purge(wt.repo, wt.path); // worktree add 要求目标不存在

    let rev = "HEAD";
    const stash = git(wt.repo, ["stash", "create"]);
    if (stash.status === 0) {
      const sha = stash.stdout.toString("ascii").trim();
      if (sha) rev = sha; // 带上未提交改动，子代理看到的是「现在的代码」
    }
    const add = git(wt.repo, ["worktree", "add", "--detach", "--force", wt.path, rev]);
    if (add.status !== 0) {
      wt.error = `创建 worktree 失败：${err(add)}`;
      rmSync(wt.path, { recursive: true, force: true });
      return wt;
    }
    const relParts = wt.rel.split("/").filter(Boolean);
    wt.sandbox = relParts.length ? join(wt.path, ...relParts) : wt.path;
    if (!isDir(wt.sandbox)) {
      wt.error = `worktree 里找不到沙箱目录：${wt.rel || "."}`;
      remove(wt);
      return wt;
    }
    copyUntracked(wt);
    const [base, baseErr] = commitBaseline(wt, rev);
    if (baseErr) {
      wt.error = baseErr;
      remove(wt);
      return wt;
    }
    wt.base = base;
    wt.ok = true;
    return wt;
  } catch (e) {
    // 任何意外都退回共享沙箱
    wt.error = `创建隔离工作区失败：${(e as Error).message ?? e}`;
    try {
      remove(wt);
    } catch {
      /* ignore */
    }
    return wt;
  }
}

/** 仓库相对路径 -> 沙箱相对路径；不在沙箱内返回 null。 */
function relToSandbox(wt: Worktree, repoPath: string): string | null {
  let p = String(repoPath ?? "").replace(/\\/g, "/");
  if (p.startsWith("./")) p = p.slice(2);
  if (!wt.rel) return p;
  if (p === wt.rel) return "";
  if (p.startsWith(wt.rel + "/")) return p.slice(wt.rel.length + 1);
  return null;
}

const STATUS: Record<string, string> = {
  A: "added", M: "modified", D: "deleted", T: "modified", C: "added", R: "modified",
};

export interface ChangeItem {
  path: string;
  repoPath: string;
  status: string;
  add: number;
  del: number;
  binary: boolean;
  outside: boolean;
}

/**
 * 子代理在 worktree 里改了什么：按文件列出（含沙箱外的改动）。
 * 只有这里会在收集失败时抛 WorktreeError，调用方需捕获后决定是否回写。
 */
export function changes(wt: Worktree | null): ChangeItem[] {
  if (!wt || !wt.ok) return [];
  let proc = git(wt.path, ["add", "-A"]);
  if (proc.status !== 0) throw new WorktreeError(`收集改动失败：${err(proc)}`);
  const num = git(wt.path, ["diff", "--cached", "--numstat", "-z", "--no-renames", "HEAD"]);
  const stat = git(wt.path, ["diff", "--cached", "--name-status", "-z", "--no-renames", "HEAD"]);

  const status: Record<string, string> = {};
  const parts = stat.stdout.toString("utf8").split("\u0000");
  for (let i = 0; i < parts.length - 1; i += 2) {
    const code = parts[i].trim();
    if (!code) continue;
    status[parts[i + 1].replace(/\\/g, "/")] = code[0];
  }

  const out: ChangeItem[] = [];
  for (const raw of num.stdout.toString("utf8").split("\u0000")) {
    if (!raw) continue;
    const tab1 = raw.indexOf("\t");
    const tab2 = tab1 >= 0 ? raw.indexOf("\t", tab1 + 1) : -1;
    if (tab1 < 0 || tab2 < 0) continue;
    const addS = raw.slice(0, tab1);
    const delS = raw.slice(tab1 + 1, tab2);
    const path = raw.slice(tab2 + 1).replace(/\\/g, "/");
    let add = Number.parseInt(addS, 10);
    let del = Number.parseInt(delS, 10);
    if (!Number.isFinite(add)) add = 0; // 二进制文件：numstat 给的是 "-"
    if (!Number.isFinite(del)) del = 0;
    const rel = relToSandbox(wt, path);
    out.push({
      path: rel === null ? path : rel,
      repoPath: path,
      status: STATUS[status[path] ?? ""] ?? "modified",
      add, del,
      binary: addS === "-",
      outside: rel === null,
    });
  }
  out.sort((a, b) => (a.repoPath < b.repoPath ? -1 : a.repoPath > b.repoPath ? 1 : 0));
  return out;
}

/** 生成统一补丁（含二进制）；同时落盘一份，冲突时给人看。 */
export function patch(wt: Worktree | null): [Buffer, string] {
  if (!wt || !wt.ok) return [Buffer.alloc(0), "隔离工作区不存在"];
  // 先刷新索引：调用方可能只调 patch 而没调 changes（仍然要拿到完整补丁）
  let proc = git(wt.path, ["add", "-A"]);
  if (proc.status !== 0) return [Buffer.alloc(0), `收集改动失败：${err(proc)}`];
  proc = git(wt.path, ["diff", "--cached", "--binary", "--no-renames", "HEAD"]);
  if (proc.status !== 0) return [Buffer.alloc(0), `生成补丁失败：${err(proc)}`];
  const data = proc.stdout;
  if (!data.length) return [Buffer.alloc(0), ""];
  if (data.length > PATCH_MAX) {
    return [Buffer.alloc(0),
      `补丁过大（${data.length} 字节，上限 ${PATCH_MAX}），请缩小改动范围`];
  }
  try {
    mkdirSync(dirname(wt.patchPath), { recursive: true });
    writeFileSync(wt.patchPath, data);
  } catch {
    /* 落盘失败不影响返回补丁 */
  }
  return [data, ""];
}

function applyPatch(sandbox: unknown, data: Buffer | string, check: boolean): [boolean, string] {
  const [info, infoErr] = repoInfo(sandbox);
  if (!info) return [false, infoErr];
  const args = ["apply", "--binary", "--whitespace=nowarn"];
  if (check) args.splice(1, 0, "--check");
  let proc: GitResult;
  try {
    proc = git(info.repo, args, data);
  } catch (e) {
    return [false, (e as Error).message];
  }
  if (proc.status !== 0) return [false, err(proc)];
  return [true, ""];
}

/** 补丁能否干净落到主沙箱（不改文件）。 */
export function applyCheck(sandbox: unknown, data: Buffer | string): [boolean, string] {
  if (!data || !data.length) return [true, ""];
  return applyPatch(sandbox, data, true);
}

/** 把补丁应用到主沙箱。调用方负责审批、写锁与撤销快照。 */
export function apply(sandbox: unknown, data: Buffer | string): [boolean, string] {
  if (!data || !data.length) return [true, ""];
  return applyPatch(sandbox, data, false);
}

/** 删掉 worktree（补丁文件保留，供之后人工处理）。 */
export function remove(wt: Worktree | null): void {
  if (!wt || !wt.path) return;
  try {
    if (wt.repo) git(wt.repo, ["worktree", "remove", "--force", wt.path]);
  } catch {
    /* ignore */
  }
  rmSync(wt.path, { recursive: true, force: true });
  try {
    if (wt.repo) git(wt.repo, ["worktree", "prune"]);
  } catch {
    /* ignore */
  }
  wt.ok = false;
}
