/**
 * 本地 git worktree 隔离：给每个可写子代理一份独立工作区。
 * 对齐 app/worktree.py。
 *
 * 1. `git worktree add --detach` 在 data/worktrees/<batch>/<agent> 建工作区；
 * 2. 把当前工作区状态带过去（stash create 带未提交改动，再补拷未跟踪文件）；
 * 3. 在 worktree 里做基线提交（commit-tree + reset --soft，不跑 hook、不动分支）；
 * 4. 跑完收集「文件列表 + 统一补丁」，由调用方审批后 `git apply` 回主沙箱。
 *
 * 沙箱不是 git 仓库 / 没有提交 / 建 worktree 失败 → 返回 ok=false，
 * 调用方退回共享沙箱，不做半套隔离。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DATA_DIR } from "@gm/shared";

type Dict = Record<string, unknown>;

export const GIT_TIMEOUT = 60;
export const PATCH_MAX = 8 * 1024 * 1024;
const UNTRACKED_FILE_MAX = 2 * 1024 * 1024;
const UNTRACKED_TOTAL_MAX = 32 * 1024 * 1024;
const KEEP_DAYS = 1.0;
const NAME_MAX = 40;

export class WorktreeError extends Error {}

export interface WorktreeState {
  ok: boolean;
  error: string;
  repo: string;
  /** 主沙箱相对仓库根的 posix 路径（"" = 沙箱就是仓库根）。 */
  rel: string;
  /** worktree 根目录。 */
  path: string;
  /** worktree 里与主沙箱对应的目录。 */
  sandbox: string;
  /** 基线提交 sha。 */
  base: string;
  patchPath: string;
  batch: string;
  name: string;
}

export interface WorktreeFile {
  path: string;
  repo_path: string;
  status: string;
  add: number;
  del: number;
  binary: boolean;
  outside: boolean;
}

function emptyState(): WorktreeState {
  return {
    ok: false, error: "", repo: "", rel: "", path: "", sandbox: "",
    base: "", patchPath: "", batch: "", name: "",
  };
}

/** 目录名：只留安全字符；非 ASCII（如中文 id）会撞名，所以尾部带内容哈希。 */
function safeName(name: unknown): string {
  const raw = String(name ?? "");
  const s = raw.replace(/[^0-9A-Za-z_.-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, NAME_MAX) || "agent";
  const hash = createHash("sha1").update(raw, "utf8").digest("hex").slice(0, 6);
  return `${s}-${hash}`;
}

interface GitResult { code: number; stdout: Buffer; stderr: Buffer }

function git(repo: string, args: string[], data?: Buffer, envExtra?: Dict): GitResult {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "echo",
    GIT_OPTIONAL_LOCKS: "0",
  };
  for (const [k, v] of Object.entries(envExtra ?? {})) env[k] = String(v);
  const r = spawnSync("git", ["-C", repo, ...args], {
    input: data,
    timeout: GIT_TIMEOUT * 1000,
    env,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new WorktreeError(String(r.error.message || r.error));
  return {
    code: r.status === null ? -1 : r.status,
    stdout: Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout ?? ""),
    stderr: Buffer.isBuffer(r.stderr) ? r.stderr : Buffer.from(r.stderr ?? ""),
  };
}

function errText(r: GitResult): string {
  const raw = (r.stderr.length ? r.stderr : r.stdout).toString("utf8").trim();
  return raw.replace(/\s+/g, " ").slice(0, 300) || `git 退出码 ${r.code}`;
}

/** 沙箱所在的 git 仓库信息；返回 [info, 错误]。 */
export function repoInfo(sandbox: unknown): [{ repo: string; rel: string } | null, string] {
  const root = resolve(String(sandbox ?? ""));
  if (!root || !existsSync(root) || !statSync(root).isDirectory()) {
    return [null, "沙箱目录不存在"];
  }
  let proc: GitResult;
  try {
    proc = git(root, ["rev-parse", "--show-toplevel"]);
  } catch (e) {
    return [null, `无法执行 git：${(e as Error).message}`];
  }
  if (proc.code !== 0) return [null, "沙箱不是 git 仓库"];
  const repo = proc.stdout.toString("utf8").trim();
  if (!repo || !existsSync(repo) || !statSync(repo).isDirectory()) {
    return [null, "无法定位 git 仓库根目录"];
  }
  const head = git(repo, ["rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0) return [null, "仓库还没有任何提交，无法建 worktree"];
  // 用 git 自己算相对前缀：Windows 上临时目录常是 8.3 短路径（RUNNER~1），
  // 直接 realpath + relative 容易把同一目录误判成「不在仓库里」。
  const prefix = git(root, ["rev-parse", "--show-prefix"]);
  if (prefix.code !== 0) return [null, "沙箱不在这个 git 仓库里"];
  let rel = prefix.stdout.toString("utf8").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (rel === ".") rel = "";
  if (rel.startsWith("../") || rel === ".." || isAbsolute(rel)) {
    return [null, "沙箱不在这个 git 仓库里"];
  }
  return [{ repo, rel }, ""];
}

/** 清掉同名残留（上次崩溃 / 复用批次号的情形）。 */
function purge(repo: string, path: string): void {
  try {
    if (existsSync(path)) git(repo, ["worktree", "remove", "--force", path]);
  } catch {
    /* 残留清不掉也继续尝试删除目录 */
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
  if (!existsSync(base)) return;
  const limit = Date.now() / 1000 - Math.max(0, keepDays) * 86400;
  try {
    for (const batch of readdirSync(base)) {
      const bpath = join(base, batch);
      try {
        if (!statSync(bpath).isDirectory()) continue;
        if (statSync(bpath).mtimeMs / 1000 >= limit) continue;
      } catch {
        continue;
      }
      rmSync(bpath, { recursive: true, force: true });
    }
  } catch {
    /* ignore */
  }
}

/** 补拷未跟踪文件：stash create 带不上它们，但子代理常常要读。 */
function copyUntracked(wt: WorktreeState): void {
  let proc: GitResult;
  try {
    proc = git(wt.repo, ["ls-files", "--others", "--exclude-standard", "-z"]);
  } catch {
    return;
  }
  if (proc.code !== 0) return;
  let total = 0;
  for (const raw of proc.stdout.toString("utf8").split("\0")) {
    if (!raw) continue;
    const rel = raw.replace(/\\/g, "/");
    if (wt.rel && rel !== wt.rel && !rel.startsWith(wt.rel + "/")) continue;
    const src = join(wt.repo, ...rel.split("/"));
    let size: number;
    try {
      size = statSync(src).size;
    } catch {
      continue;
    }
    if (size > UNTRACKED_FILE_MAX || total + size > UNTRACKED_TOTAL_MAX) continue;
    const dst = join(wt.path, ...rel.split("/"));
    try {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      total += size;
    } catch {
      /* 单个文件失败不影响整批 */
    }
  }
}

/** 基线提交：write-tree + commit-tree + reset --soft，不跑 hook、不动分支。 */
function commitBaseline(wt: WorktreeState, rev: string): string {
  let proc = git(wt.path, ["add", "-A"]);
  if (proc.code !== 0) return `基线登记失败：${errText(proc)}`;
  proc = git(wt.path, ["write-tree"]);
  const tree = proc.stdout.toString("ascii").trim();
  if (proc.code !== 0 || !tree) return `基线登记失败：${errText(proc)}`;
  const ident = {
    GIT_AUTHOR_NAME: "gm-agent", GIT_AUTHOR_EMAIL: "agent@localhost",
    GIT_COMMITTER_NAME: "gm-agent", GIT_COMMITTER_EMAIL: "agent@localhost",
  };
  proc = git(wt.path, ["commit-tree", tree, "-p", rev, "-m", "gm worktree base"], undefined, ident);
  const base = proc.stdout.toString("ascii").trim();
  if (proc.code !== 0 || !base) return `基线登记失败：${errText(proc)}`;
  proc = git(wt.path, ["reset", "--soft", base]);
  if (proc.code !== 0) return `基线登记失败：${errText(proc)}`;
  return "";
}

export function create(sandbox: unknown, name: unknown, batch = ""): WorktreeState {
  const wt = emptyState();
  wt.name = safeName(name);
  wt.batch = safeName(batch || "adhoc");
  try {
    pruneOld();
    const [info, err] = repoInfo(sandbox);
    if (!info) {
      wt.error = err;
      return wt;
    }
    wt.repo = info.repo;
    wt.rel = info.rel;
    wt.path = join(DATA_DIR, "worktrees", wt.batch, wt.name);
    wt.patchPath = join(DATA_DIR, "worktrees", wt.batch, wt.name + ".diff");
    purge(wt.repo, wt.path);
    let rev = "HEAD";
    const stash = git(wt.repo, ["stash", "create"]);
    if (stash.code === 0) {
      const sha = stash.stdout.toString("ascii").trim();
      if (sha) rev = sha;
    }
    const add = git(wt.repo, ["worktree", "add", "--detach", "--force", wt.path, rev]);
    if (add.code !== 0) {
      wt.error = `创建 worktree 失败：${errText(add)}`;
      rmSync(wt.path, { recursive: true, force: true });
      return wt;
    }
    const parts = wt.rel.split("/").filter(Boolean);
    wt.sandbox = parts.length ? join(wt.path, ...parts) : wt.path;
    if (!existsSync(wt.sandbox) || !statSync(wt.sandbox).isDirectory()) {
      wt.error = `worktree 里找不到沙箱目录：${wt.rel || "."}`;
      remove(wt);
      return wt;
    }
    copyUntracked(wt);
    const berr = commitBaseline(wt, rev);
    if (berr) {
      wt.error = berr;
      remove(wt);
      return wt;
    }
    wt.base = (() => {
      const p = git(wt.path, ["rev-parse", "HEAD"]);
      return p.code === 0 ? p.stdout.toString("ascii").trim() : "";
    })();
    wt.ok = true;
    return wt;
  } catch (e) {
    wt.error = `创建隔离工作区失败：${(e as Error).message}`;
    try {
      remove(wt);
    } catch {
      /* ignore */
    }
    return wt;
  }
}

function relToSandbox(wt: WorktreeState, repoPath: string): string | null {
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

/** 子代理在 worktree 里改了什么：按文件列出（含沙箱外的改动）。 */
export function changes(wt: WorktreeState): WorktreeFile[] {
  if (!wt || !wt.ok) return [];
  const add = git(wt.path, ["add", "-A"]);
  if (add.code !== 0) throw new WorktreeError(`收集改动失败：${errText(add)}`);
  const num = git(wt.path, ["diff", "--cached", "--numstat", "-z", "--no-renames", "HEAD"]);
  const stat = git(wt.path, ["diff", "--cached", "--name-status", "-z", "--no-renames", "HEAD"]);
  const status = new Map<string, string>();
  const parts = stat.stdout.toString("utf8").split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const code = parts[i].trim();
    if (!code) continue;
    status.set(parts[i + 1].replace(/\\/g, "/"), code[0]);
  }
  const out: WorktreeFile[] = [];
  for (const raw of num.stdout.toString("utf8").split("\0")) {
    if (!raw) continue;
    const cols = raw.split("\t");
    if (cols.length < 3) continue;
    const [addS, delS] = cols;
    const path = cols.slice(2).join("\t").replace(/\\/g, "/");
    const addN = Number.parseInt(addS, 10);
    const delN = Number.parseInt(delS, 10);
    const rel = relToSandbox(wt, path);
    out.push({
      path: rel === null ? path : rel,
      repo_path: path,
      status: STATUS[status.get(path) ?? ""] ?? "modified",
      add: Number.isFinite(addN) ? addN : 0,
      del: Number.isFinite(delN) ? delN : 0,
      binary: addS === "-",
      outside: rel === null,
    });
  }
  out.sort((a, b) => (a.repo_path < b.repo_path ? -1 : a.repo_path > b.repo_path ? 1 : 0));
  return out;
}

/** 生成统一补丁（含二进制）；同时落盘一份，冲突时给人看。 */
export function patch(wt: WorktreeState): { data: Buffer; error: string } {
  if (!wt || !wt.ok) return { data: Buffer.alloc(0), error: "隔离工作区不存在" };
  const add = git(wt.path, ["add", "-A"]);
  if (add.code !== 0) return { data: Buffer.alloc(0), error: `收集改动失败：${errText(add)}` };
  const proc = git(wt.path, ["diff", "--cached", "--binary", "--no-renames", "HEAD"]);
  if (proc.code !== 0) return { data: Buffer.alloc(0), error: `生成补丁失败：${errText(proc)}` };
  const data = proc.stdout;
  if (!data.length) return { data, error: "" };
  if (data.length > PATCH_MAX) {
    return {
      data: Buffer.alloc(0),
      error: `补丁过大（${data.length} 字节，上限 ${PATCH_MAX}），请缩小改动范围`,
    };
  }
  try {
    mkdirSync(dirname(wt.patchPath), { recursive: true });
    writeFileSync(wt.patchPath, data);
  } catch {
    /* 落盘失败不影响回写 */
  }
  return { data, error: "" };
}

function applyInternal(sandbox: unknown, data: Buffer, check: boolean): [boolean, string] {
  const [info, err] = repoInfo(sandbox);
  if (!info) return [false, err];
  const args = check
    ? ["apply", "--check", "--binary", "--whitespace=nowarn"]
    : ["apply", "--binary", "--whitespace=nowarn"];
  const proc = git(info.repo, args, data);
  if (proc.code !== 0) return [false, errText(proc)];
  return [true, ""];
}

/** 补丁能否干净落到主沙箱（不改文件）。 */
export function applyCheck(sandbox: unknown, data: Buffer): [boolean, string] {
  if (!data?.length) return [true, ""];
  return applyInternal(sandbox, data, true);
}

/** 把补丁应用到主沙箱。调用方负责审批、写锁与撤销快照。 */
export function applyPatch(sandbox: unknown, data: Buffer): [boolean, string] {
  if (!data?.length) return [true, ""];
  return applyInternal(sandbox, data, false);
}

/** 删掉 worktree（补丁文件保留，供之后人工处理）。 */
export function remove(wt: WorktreeState | null): void {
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

/** 供日志 / 事件展示。 */
export function display(wt: WorktreeState): string {
  return `worktree:${wt.name || "agent"}`;
}
