﻿/**
 * Git 写操作的功能验证（TS 单侧，不需要 Python）：
 * stage / unstage / commit / amend / 分支 / stash / tag / discard / rm / clean /
 * reset / revert / show / patch / commit_message / graph。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/git-write.ts
 */
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-git-write-"));
const dataDir = join(tmpRoot, "data");
const repo = join(tmpRoot, "repo");
mkdirSync(dataDir, { recursive: true });
mkdirSync(repo, { recursive: true });
process.env.GM_DATA_DIR = dataDir;

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    return Response.json({
      choices: [{ message: { role: "assistant", content: "feat: 自动提交信息" } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
  },
});

let stampSeq = 0;
function writeConfig(cfg: Record<string, unknown>): void {
  const p = join(dataDir, "config.json");
  writeFileSync(p, JSON.stringify(cfg, null, 2), "utf8");
  const at = new Date(Date.now() + 1000 + stampSeq++ * 1000);
  utimesSync(p, at, at);
}
writeConfig({
  chat_api_key: "k",
  chat_url: `http://127.0.0.1:${stub.port}`,
  chat_model: "m",
  chat_kind: "openai",
  hybrid_mode: "off",
});

const git = await import("../../apps/server/src/domain/git.ts");
const { commitMessage } = await import("../../apps/server/src/domain/ideReview.ts");

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

function sh(args: string[]): string {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
  if ((r.status ?? -1) !== 0) throw new Error(`git ${args.join(" ")} 失败：${r.stderr}`);
  return String(r.stdout ?? "");
}

async function status(): Promise<Record<string, unknown>> {
  return await git.status(repo);
}

/** Windows 上 core.autocrlf 可能让 checkout / restore 写出 CRLF，比较前统一成 LF。 */
function readNorm(p: string): string {
  return readFileSync(p, "utf8").replace(/\r\n/g, "\n");
}

async function fileEntry(path: string): Promise<Record<string, unknown>> {
  const files = ((await status())["files"] ?? []) as Record<string, unknown>[];
  return files.find((f) => f["path"] === path) ?? {};
}

async function main(): Promise<void> {
  sh(["init", "-q"]);
  sh(["config", "user.email", "t@example.com"]);
  sh(["config", "user.name", "tester"]);
  writeFileSync(join(repo, "a.txt"), "line1\nline2\n", "utf8");
  sh(["add", "."]);
  sh(["commit", "-q", "-m", "init"]);

  // ---- stage / unstage ----
  writeFileSync(join(repo, "a.txt"), "line1\nLINE2\n", "utf8");
  const st = await git.stage(repo, ["a.txt"]);
  check("stage 计数", st["ok"] === true && st["count"] === 1, JSON.stringify(st));
  check("stage 后状态", (await fileEntry("a.txt"))["staged"] === true);
  const us = await git.unstage(repo, ["a.txt"]);
  check("unstage 计数", us["ok"] === true && us["count"] === 1, JSON.stringify(us));
  check("unstage 后状态", (await fileEntry("a.txt"))["staged"] === false);
  let err = "";
  try {
    await git.stage(repo, []);
  } catch (e) {
    err = (e as Error).message;
  }
  check("stage 空列表报错", err === "缺少要暂存的文件", err);

  // ---- commit / log / show / amend ----
  writeFileSync(join(repo, "u.txt"), "u\n", "utf8");
  const c1 = await git.commit(repo, "feat: 更新 a", null, true);
  check("commit 返回 hash", c1["ok"] === true && String(c1["hash"]).length >= 7,
    JSON.stringify(c1));
  const lg = await git.log(repo, 5);
  check("log 首条是本次提交", String((lg["items"] as Record<string, unknown>[])[0]?.["subject"])
    === "feat: 更新 a", JSON.stringify(lg["items"]));
  const fullHash = sh(["rev-parse", "HEAD"]).trim();
  const show = await git.showCommit(repo, fullHash.slice(0, 12));
  check("show 元信息与统计", show["ok"] === true && show["subject"] === "feat: 更新 a"
    && Number(show["adds"]) >= 1, JSON.stringify({ s: show["subject"], a: show["adds"] }));
  check("show 结构化文件", show["ok"] === true && Array.isArray(show["files"])
    && (show["files"] as Record<string, unknown>[]).some((f) => f["path"] === "a.txt" || f["path"] === "u.txt"),
  JSON.stringify((show["files"] as Record<string, unknown>[]).map((f) => f["path"])));
  const am = await git.amendCommit(repo, "feat: 改 a");
  check("amend 改标题", am["ok"] === true
    && String(((await git.log(repo, 1))["items"] as Record<string, unknown>[])[0]?.["subject"])
    === "feat: 改 a", JSON.stringify(am));
  err = "";
  try {
    await git.commit(repo, "   ");
  } catch (e) {
    err = (e as Error).message;
  }
  check("空提交信息报错", err === "提交信息不能为空", err);

  // ---- 分支 ----
  const main = String((await git.branches(repo))["current"]);
  check("branches 当前分支", main.length > 0, main);
  await git.branchCreate(repo, "dev");
  check("create 分支", ((await git.branches(repo))["items"] as Record<string, unknown>[])
    .some((b) => b["name"] === "dev"));
  await git.branchRename(repo, "dev", "dev2");
  check("rename 分支", ((await git.branches(repo))["items"] as Record<string, unknown>[])
    .some((b) => b["name"] === "dev2"));
  const co = await git.checkoutBranch(repo, "dev2");
  check("checkout 分支", co["branch"] === "dev2"
    && (await git.branches(repo))["current"] === "dev2", JSON.stringify(co));
  await git.checkoutBranch(repo, main);
  await git.branchDelete(repo, "dev2");
  check("delete 分支", !((await git.branches(repo))["items"] as Record<string, unknown>[])
    .some((b) => b["name"] === "dev2"));
  err = "";
  try {
    await git.branchCreate(repo, "-bad");
  } catch (e) {
    err = (e as Error).message;
  }
  check("非法分支名报错", err.includes("分支名不合法"), err);

  // ---- tag ----
  await git.tagCreate(repo, "v1");
  check("tag 列表", ((await git.tags(repo))["items"] as Record<string, unknown>[])
    .some((t) => t["name"] === "v1"));
  await git.tagDelete(repo, "v1");
  check("tag 删除", !((await git.tags(repo))["items"] as Record<string, unknown>[])
    .some((t) => t["name"] === "v1"));

  // ---- discard / rm / clean ----
  writeFileSync(join(repo, "a.txt"), "line1\nCHANGED\n", "utf8");
  const dis = await git.discard(repo, ["a.txt"]);
  check("discard 已跟踪", dis["ok"] === true && dis["tracked"] === 1
    && readNorm(join(repo, "a.txt")) === "line1\nLINE2\n", JSON.stringify(dis));
  writeFileSync(join(repo, "v.txt"), "v\n", "utf8");
  const dis2 = await git.discard(repo, ["v.txt"]);
  check("discard 未跟踪", dis2["untracked"] === 1
    && !existsSync(join(repo, "v.txt")), JSON.stringify(dis2));

  const rm = await git.rmFiles(repo, ["u.txt"]);
  check("rm 已跟踪", rm["ok"] === true && !existsSync(join(repo, "u.txt")), JSON.stringify(rm));
  await git.resetRepo(repo, "HEAD", "mixed");
  await git.discard(repo, ["u.txt"]);
  check("reset + discard 恢复 u.txt", existsSync(join(repo, "u.txt")));

  writeFileSync(join(repo, "w.txt"), "w\n", "utf8");
  const cl = await git.cleanUntracked(repo);
  check("clean 未跟踪", cl["ok"] === true && !existsSync(join(repo, "w.txt")),
    JSON.stringify(cl));

  // ---- stash ----
  writeFileSync(join(repo, "a.txt"), "line1\nSTASH\n", "utf8");
  const sp = await git.stash(repo, "push", "临时改动");
  check("stash push", sp["ok"] === true && ((await status())["files"] as unknown[]).length === 0,
    JSON.stringify(sp));
  check("stash list", String((await git.stash(repo, "list"))["output"]).includes("临时改动"));
  const po = await git.stash(repo, "pop");
  check("stash pop 恢复", po["ok"] === true
    && readNorm(join(repo, "a.txt")) === "line1\nSTASH\n",
  JSON.stringify({ po, body: readNorm(join(repo, "a.txt")) }));

  // ---- reset / revert ----
  const hard = await git.resetRepo(repo, "HEAD", "hard");
  check("reset hard", hard["ok"] === true
    && readNorm(join(repo, "a.txt")) === "line1\nLINE2\n", JSON.stringify(hard));
  err = "";
  try {
    await git.resetRepo(repo, "HEAD", "nope");
  } catch (e) {
    err = (e as Error).message;
  }
  check("reset 非法模式报错", err.includes("soft / mixed / hard"), err);

  writeFileSync(join(repo, "a.txt"), "line1\nREVERT\n", "utf8");
  const c2 = await git.commit(repo, "feat: 加 REVERT", null, true);
  const rev = await git.revertCommit(repo, String(c2["hash"]));
  check("revert 生成反向提交", rev["ok"] === true
    && readNorm(join(repo, "a.txt")) === "line1\nLINE2\n", JSON.stringify(rev));
  err = "";
  try {
    await git.revertCommit(repo, "zz");
  } catch (e) {
    err = (e as Error).message;
  }
  check("revert 非法提交号", err.includes("提交号不合法"), err);

  // ---- patch / commit patch / 提交信息 ----
  writeFileSync(join(repo, "a.txt"), "line1\nPATCH\n", "utf8");
  const pf = await git.patchFile(repo, "a.txt");
  check("patch 工作区", pf["ok"] === true && String(pf["patch"]).includes("+PATCH"),
    String(pf["patch"]).slice(0, 80));
  const cp = await git.commitPatch(repo);
  check("commit_patch 用工作区", cp["ok"] === true && cp["staged"] === false
    && String(cp["text"]).includes("+PATCH"), JSON.stringify({ staged: cp["staged"] }));
  await git.stage(repo, ["a.txt"]);
  const cp2 = await git.commitPatch(repo);
  check("commit_patch 用暂存区", cp2["staged"] === true, JSON.stringify({ staged: cp2["staged"] }));
  const history = await git.lastCommitMessage(repo);
  check("last_commit_message", history.includes("- init"), history);
  const [msg, why] = await commitMessage(String(cp2["text"]), history);
  check("生成提交信息", why === "" && msg === "feat: 自动提交信息", JSON.stringify([msg, why]));

  // ---- graph ----
  const gr = await git.graphLog(repo, 10);
  const items = (gr["items"] ?? []) as Record<string, unknown>[];
  check("graph 历史", gr["ok"] === true && items.length >= 2
    && typeof items[0]?.["graph"] === "string", JSON.stringify(items.length));

  // ---- Phase 4：DiffDocument / 空格中文路径 / 重命名 / 二进制 / 大文件 ----
  writeFileSync(join(repo, "space 文件.txt"), "旧行\n", "utf8");
  writeFileSync(join(repo, "中文 路径.txt"), "内容一\n", "utf8");
  writeFileSync(join(repo, "ren 旧名.txt"), "改名前\n", "utf8");
  writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 3]));
  await git.commit(repo, "phase4 fixtures", null, true);
  renameSync(join(repo, "ren 旧名.txt"), join(repo, "ren 新名 空格.txt"));
  sh(["add", "-A"]);
  sh(["commit", "-q", "-m", "phase4 rename"]);
  const renCommitHash = sh(["rev-parse", "--short=12", "HEAD"]).trim();
  writeFileSync(join(repo, "space 文件.txt"), "旧行\n新行\n", "utf8");
  writeFileSync(join(repo, "中文 路径.txt"), "内容二\n", "utf8");
  writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 4]));
  writeFileSync(join(repo, "big.txt"), "x".repeat(9 * 1024 * 1024), "utf8");

  const stPaths = ((await status())["files"] as Record<string, unknown>[]).map((f) => f["path"]);
  check("空格 / 中文路径状态解析", stPaths.includes("space 文件.txt") && stPaths.includes("中文 路径.txt")
    && stPaths.includes("bin.dat") && stPaths.includes("big.txt"), JSON.stringify(stPaths));

  const spaceDoc = await git.diffFile(repo, "space 文件.txt");
  const sdoc = spaceDoc["document"] as Record<string, unknown>;
  check("diffFile 产出 DiffDocument", spaceDoc["ok"] === true && !!sdoc
    && sdoc["render_mode"] === "monaco-diff" && String(sdoc["new_text"]).includes("新行")
    && String(sdoc["old_text"]).includes("旧行"), JSON.stringify({ mode: sdoc && sdoc["render_mode"], adds: spaceDoc["adds"] }));

  const binDoc = await git.diffFile(repo, "bin.dat");
  const bdoc = binDoc["document"] as Record<string, unknown>;
  check("二进制走 binary 摘要", binDoc["binary"] === true && !!bdoc
    && bdoc["render_mode"] === "binary", JSON.stringify({ binary: binDoc["binary"], mode: bdoc && bdoc["render_mode"] }));

  const bigDoc = await git.diffFile(repo, "big.txt");
  const gdoc = bigDoc["document"] as Record<string, unknown>;
  check("大文件走 summary 摘要", !!gdoc && gdoc["render_mode"] === "summary"
    && gdoc["truncated"] === true, JSON.stringify({ mode: gdoc && gdoc["render_mode"] }));

  rmSync(join(repo, "big.txt"), { force: true });

  const renShow = await git.showCommit(repo, renCommitHash);
  const renFiles = (renShow["files"] ?? []) as Array<Record<string, unknown>>;
  const renEntry = renFiles.find((f) => f["path"] === "ren 新名 空格.txt");
  check("showCommit 重命名 / 空格路径结构化", !!renEntry && renEntry["status"] === "R"
    && renEntry["old_path"] === "ren 旧名.txt", JSON.stringify(renFiles.map((f) => ({ p: f["path"], o: f["old_path"], s: f["status"] }))));

  const dt = await git.diffText(repo, "work");
  const dEntries = (dt["entries"] ?? []) as Array<Record<string, unknown>>;
  check("diffText entries 含空格路径与二进制标记",
    dEntries.some((e) => e["path"] === "space 文件.txt" && Array.isArray(e["hunks"]) && (e["hunks"] as unknown[]).length > 0)
    && dEntries.some((e) => e["path"] === "bin.dat" && e["binary"] === true),
  JSON.stringify(dEntries.map((e) => ({ p: e["path"], b: e["binary"] }))));

  if (failures.length) {
    console.log("FAIL git-write");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   git-write");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    stub.stop(true);
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
