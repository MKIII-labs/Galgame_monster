/**
 * 影子 git 仓库：AI 写操作的检查点。
 * 对齐 app/agent/snapshot.py。
 *
 * 每个工作区一个独立于项目 .git 的裸仓库（bare），每次写入后把「写前 / 写后」
 * 内容写成 blob，并打一个 tag：
 *
 *     refs/tags/toolcall-<turn>-<token>
 *     refs/tags/before-chat-turn-<turn>
 *     refs/tags/after-chat-turn-<turn>
 *
 * 仓库位置：`DATA_DIR/snapshots/<sha1(工作区)>/`（可用 GM_SNAP_DIR 覆盖，测试用）。
 * 只是附加存储：撤销仍走 undoStore，这里负责持久化 / 去重 / 可追溯；
 * 机器没装 git 时 available() 返回 false，调用方直接跳过，任何失败都不抛异常。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";

export const SNAP_DIR: string = resolve(DATA_DIR, "snapshots");
const AUTHOR = { name: "Galgame Monster", email: "undo@local" };

const WARNED = new Set<string>();
let gitOk: boolean | null = null; // null = 还没探测；true / false = 结果

/** 影子仓库根目录（GM_SNAP_DIR 仅用于测试隔离）。 */
function snapRoot(): string {
  return process.env.GM_SNAP_DIR ? resolve(process.env.GM_SNAP_DIR) : SNAP_DIR;
}

/** 本机是否有可用的 git（结果缓存）。 */
export function available(): boolean {
  if (gitOk !== null) return gitOk;
  try {
    const r = spawnSync("git", ["--version"], { timeout: 5000, windowsHide: true });
    gitOk = r.status === 0;
  } catch {
    gitOk = false;
  }
  return gitOk;
}

function warnOnce(key: string, msg: string): void {
  if (WARNED.has(key)) return;
  WARNED.add(key);
  console.warn(msg);
}

/** os.path.normcase 的近似实现：Windows 下统一分隔符并小写。 */
function normcase(p: string): string {
  return process.platform === "win32" ? p.replace(/\//g, "\\").toLowerCase() : p;
}

/** 某个工作区对应的影子仓库目录。 */
export function repoDir(root: string): string {
  const abs = resolve(String(root ?? "."));
  const key = createHash("sha1").update(normcase(abs), "utf8").digest("hex").slice(0, 16);
  return join(snapRoot(), key);
}

function gitEnv(repo: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env["GIT_DIR"] = repo;
  env["GIT_AUTHOR_NAME"] = AUTHOR.name;
  env["GIT_AUTHOR_EMAIL"] = AUTHOR.email;
  env["GIT_COMMITTER_NAME"] = AUTHOR.name;
  env["GIT_COMMITTER_EMAIL"] = AUTHOR.email;
  env["GIT_CONFIG_NOSYSTEM"] = "1"; // 不读系统级 git 配置，避免被全局钩子 / 模板干扰
  delete env["GIT_WORK_TREE"];
  delete env["GIT_INDEX_FILE"];
  return env;
}

interface GitResult {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
}

function runGit(
  repo: string,
  args: string[],
  opts: { data?: Uint8Array | null; envExtra?: Record<string, string> } = {},
): GitResult {
  const env = gitEnv(repo);
  if (opts.envExtra) Object.assign(env, opts.envExtra);
  const r = spawnSync("git", args, {
    input: opts.data ?? undefined,
    env,
    timeout: 30000,
    windowsHide: true,
  });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? Buffer.alloc(0),
    stderr: r.stderr ?? Buffer.alloc(0),
  };
}

function stderrText(r: GitResult): string {
  return String(r.stderr ?? "").slice(0, 200);
}

function ensureRepo(root: string): string {
  const repo = repoDir(root);
  if (existsSync(join(repo, "objects"))) return repo;
  mkdirSync(repo, { recursive: true });
  const r = runGit(repo, ["init", "--bare", "-q"]);
  if (r.status !== 0) {
    warnOnce("init", `[快照] 初始化影子仓库失败：${stderrText(r)}`);
    return "";
  }
  return repo;
}

function hashBlob(repo: string, data?: Uint8Array | null): string {
  const r = runGit(repo, ["hash-object", "-w", "--stdin"], { data: data ?? Buffer.alloc(0) });
  if (r.status !== 0) return "";
  return String(r.stdout ?? "").trim();
}

function resolveRef(repo: string, ref: string): string {
  const r = runGit(repo, ["rev-parse", "--verify", "-q", ref]);
  if (r.status !== 0) return "";
  return String(r.stdout ?? "").trim();
}

/** 绝对路径 → 仓库内相对路径；不在工作区内返回空串（这类文件不进快照）。 */
export function repoRelPath(root: string, path: string): string {
  try {
    const rootAbs = resolve(String(root ?? ""));
    const base = normcase(rootAbs.replace(/[\\/]+$/, "")) + sep;
    const full = resolve(String(path ?? ""));
    if (!normcase(full).startsWith(base)) return "";
    return relative(rootAbs, full).replace(/\\/g, "/");
  } catch {
    return "";
  }
}

/** 检查点里的一文件：before / after 为 null 表示「当时不存在」（新建 / 删除）。 */
export interface SnapFile {
  path: string;
  before?: Uint8Array | null;
  after?: Uint8Array | null;
}

function isDict(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * 为一个检查点落一次提交并打 tag，返回 commit id；任何失败都返回空串，不抛异常。
 */
export function checkpoint(
  root: string,
  tag: string,
  turn = "",
  label = "",
  files: SnapFile[] = [],
): string {
  if (!root || !tag) return "";
  if (!available()) return "";
  const repo = ensureRepo(root);
  if (!repo) return "";
  const entries: Array<{ path: string; before: string; after: string }> = [];
  const beforeAdded: Array<[string, string]> = [];
  const afterAdded: Array<[string, string]> = [];
  for (const item of files) {
    if (!isDict(item)) continue;
    const rel = repoRelPath(root, String(item["path"] ?? ""));
    if (!rel) continue;
    const before = item["before"];
    const after = item["after"];
    const entry = {
      path: rel,
      before: before !== null && before !== undefined ? hashBlob(repo, before as Uint8Array) : "",
      after: after !== null && after !== undefined ? hashBlob(repo, after as Uint8Array) : "",
    };
    entries.push(entry);
    if (entry.before) beforeAdded.push([rel, entry.before]);
    if (entry.after) afterAdded.push([rel, entry.after]);
  }
  const meta = Buffer.from(JSON.stringify({
    tag,
    turn,
    label: String(label ?? "").slice(0, 200),
    ts: Math.floor(Date.now() / 1000),
    files: entries,
  }), "utf8");
  const metaSha = hashBlob(repo, meta);
  if (!metaSha) return "";

  try {
    const index = join(repo, "index.checkpoint");
    rmSync(index, { force: true });
    const envExtra = { GIT_INDEX_FILE: index };
    const addEntry = (sha: string, path: string): void => {
      const r = runGit(
        repo,
        ["update-index", "--add", "--cacheinfo", `100644,${sha},${path}`],
        { envExtra },
      );
      if (r.status !== 0) throw new Error(stderrText(r));
    };
    for (const [rel, sha] of beforeAdded) addEntry(sha, `before/${rel}`);
    for (const [rel, sha] of afterAdded) addEntry(sha, `content/${rel}`);
    addEntry(metaSha, "meta.json");
    const treeR = runGit(repo, ["write-tree"], { envExtra });
    if (treeR.status !== 0) throw new Error(stderrText(treeR));
    const tree = String(treeR.stdout ?? "").trim();
    const parent = resolveRef(repo, "refs/heads/main");
    const args = ["commit-tree", tree];
    if (parent) args.push("-p", parent);
    args.push("-m", tag);
    const commitR = runGit(repo, args);
    if (commitR.status !== 0) throw new Error(stderrText(commitR));
    const commit = String(commitR.stdout ?? "").trim();
    runGit(repo, ["update-ref", "refs/tags/" + tag, commit]);
    runGit(repo, ["update-ref", "refs/heads/main", commit]);
    rmSync(index, { force: true });
    return commit;
  } catch (e) {
    // 快照失败不能影响对话
    warnOnce("checkpoint", `[快照] 写入检查点失败（${tag}）：${(e as Error).message ?? e}`);
    return "";
  }
}

/** 列出某个工作区的检查点 tag（测试 / 排查用）。 */
export function listTags(root: string): string[] {
  if (!root || !available()) return [];
  const repo = repoDir(root);
  if (!existsSync(join(repo, "objects"))) return [];
  const r = runGit(repo, ["tag", "-l"]);
  if (r.status !== 0) return [];
  return String(r.stdout ?? "").split(/\r?\n/).filter((x) => x);
}

/** 读取某个检查点里某文件的原始字节（which=before|content）；读不到返回 null。 */
export function readFile(root: string, tag: string, rel: string, which = "before"): Buffer | null {
  if (!root || !tag || !rel || !available()) return null;
  const repo = repoDir(root);
  const sub = which === "content" ? "content" : "before";
  const r = runGit(repo, ["show", `${tag}:${sub}/${String(rel).replace(/\\/g, "/")}`]);
  if (r.status !== 0) return null;
  return Buffer.from(r.stdout);
}
