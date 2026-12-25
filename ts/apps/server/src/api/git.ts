/**
 * IDE 的 Git 面板接口。
 *
 * 与 /api/sandbox/* 一样以「会话沙箱」为根；所有路径都是沙箱内相对路径。
 * 读接口不产生副作用；写接口只在用户点击时触发，危险操作由路由层二次确认。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { cleanSandbox } from "../domain/agent.ts";
import { findSession, loadSessions } from "../domain/sessions.ts";
import * as git from "../domain/git.ts";
import { commitMessage, stripSecretGitDiff } from "../domain/ideReview.ts";
import { isSecretPath, secretAllowed } from "../domain/agent/approval.ts";
import { isDir } from "@gm/shared/util";
type Dict = Record<string, unknown>;
function str(v: unknown): string {
  return v == null ? "" : String(v);
}
interface Guard {
  session: Dict;
  sandbox: string;
}
/** 会话不存在 404；沙箱未设置 / 不存在 400（避免 git 落在服务进程的 cwd 上）。 */
function guard(body: Dict): Guard | Response {
  const s = findSession(loadSessions(false), str(body["session_id"]));
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404);
  const sandbox = cleanSandbox((s as unknown as Dict)["sandbox"]);
  if (!sandbox || !isDir(sandbox)) {
    return jsonResponse({
      ok: false, error: "沙箱目录不存在或未设置：" + (sandbox || "（空）"),
    }, 400);
  }
  return { session: s as unknown as Dict, sandbox };
}
function fail(e: unknown): Response {
  return jsonResponse({ ok: false, error: (e as Error).message }, 400);
}
/** paths 数组；只有 path 时包成单元素数组。 */
function relPaths(body: Dict): unknown[] {
  const paths = body["paths"];
  if (!paths && body["path"]) return [body["path"]];
  return Array.isArray(paths) ? paths : [];
}
route("/api/git/status")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.status(g.sandbox), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/diff")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]).trim();
  if (rel && isSecretPath(rel) && !secretAllowed(g.sandbox, [rel])) {
    return jsonResponse({
      ok: false, code: "SECRET_DENIED", error: "该文件属于密钥 / 凭据类文件，禁止在 diff 中展示",
    }, 403, h.req);
  }
  try {
    return jsonResponse(await git.diffFile(g.sandbox, body["path"], Boolean(body["staged"]), body["context"],
    ), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/stage")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.stage(g.sandbox, relPaths(body)), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/unstage")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.unstage(g.sandbox, relPaths(body)), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/commit")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.commit(g.sandbox, body["message"], body["paths"], Boolean(body["all"]),
    ), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
/** 根据暂存区（没有就工作区）的改动生成一条提交信息（只读）。 */
route("/api/git/message")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  let d: Dict;
  try {
    d = await git.commitPatch(g.sandbox);
  } catch (e) {
    return fail(e);
  }
  if (!String(d["text"] ?? "").trim()) {
    return jsonResponse({ ok: false, error: "没有可提交的改动" }, 400, h.req);
  }
  const [msg, why] = await commitMessage(d["text"], await git.lastCommitMessage(g.sandbox));
  if (why) return jsonResponse({ ok: false, error: why }, 400, h.req);
  return jsonResponse({ ok: true, message: msg, staged: Boolean(d["staged"]) }, 200, h.req);
});
route("/api/git/log")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.log(g.sandbox, body["limit"]), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
/** 工作区 / 暂存区的 unified diff 文本（只读）。 */
route("/api/git/patch")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]).trim();
  if (rel && isSecretPath(rel) && !secretAllowed(g.sandbox, [rel])) {
    return jsonResponse({
      ok: false, code: "SECRET_DENIED", error: "该文件属于密钥 / 凭据类文件，禁止在 patch 中展示",
    }, 403, h.req);
  }
  try {
    return jsonResponse(await git.patchFile(g.sandbox, body["path"], Boolean(body["staged"])), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
/** 单个提交的元信息 + patch（只读）；密钥文件块会被剔除。 */
route("/api/git/show")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    const raw = await git.showCommit(g.sandbox, body["rev"] || body["hash"], body["context"],);
    const cleaned = stripSecretGitDiff(g.sandbox, { text: String(raw["patch"] ?? ""), entries: raw["files"] });
    if (cleaned["ok"] === false) {
      return jsonResponse({
        ok: false, code: "SECRET_DENIED", error: "该提交仅包含密钥 / 凭据类文件，禁止展示",
      }, 403, h.req);
    }
    raw["patch"] = String(cleaned["text"] ?? raw["patch"] ?? "");
    if (Array.isArray(cleaned["entries"])) raw["files"] = cleaned["entries"];
    return jsonResponse(raw, 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
/** 本会话里 AI 执行过的 git 命令（从工具时间线聚合，只读）。 */
route("/api/git/ops")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const s = findSession(loadSessions(false), str(body["session_id"]));
  const items: Dict[] = [];
  const msgs = ((s as unknown as Dict | null)?.["messages"] as Dict[]) ?? [];
  for (let mi = 0; mi < msgs.length; mi += 1) {
    const tools = (msgs[mi]?.["tools"] as Dict[]) ?? [];
    for (const t of tools) {
      if (t["tool"] !== "run_command") continue;
      const a = (t["args"] ?? {}) as Dict;
      let argv: unknown = a["argv"];
      if (typeof argv === "string") argv = argv.split(/\s+/).filter(Boolean);
      if (!Array.isArray(argv) || !argv.length) {
        const cmd = str(a["cmd"] || a["command"]).trim();
        argv = cmd ? cmd.split(/\s+/) : [];
      }
      if (!Array.isArray(argv) || !argv.length) continue;
      const first = str(argv[0]).replace(/\\/g, "/").split("/").pop() ?? "";
      const exe = first.toLowerCase();
      if (exe !== "git" && exe !== "git.exe") continue;
      let sub = argv.length > 1 ? str(argv[1]) : "";
      if (sub.startsWith("-")) sub = "";
      items.push({
        i: mi, sub: sub || "git", argv: (argv as unknown[]).slice(0, 20).map((x) => str(x)),
        ok: Boolean(t["ok"]), ms: Math.trunc(Number(t["ms"])) || 0, result: str(t["result"]).slice(0, 300),
        risk: ["checkout", "restore", "reset", "clean", "push", "switch", "rebase"].includes(sub),
      });
    }
  }
  return jsonResponse({ ok: true, items: items.slice(-30) }, 200, h.req);
});
route("/api/git/discard")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.discard(g.sandbox, relPaths(body)), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/rm")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.rmFiles(g.sandbox, relPaths(body)), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/clean")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const confirm = body["confirm"];
  if (confirm !== true && confirm !== "clean" && confirm !== "yes") {
    return jsonResponse({
      ok: false, error: "清理未跟踪文件不可恢复，需要二次确认",
    }, 400, h.req);
  }
  try {
    return jsonResponse(await git.cleanUntracked(g.sandbox, relPaths(body)), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/reset")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const mode = str(body["mode"] || "soft").toLowerCase();
  if (mode === "hard" && body["confirm"] !== "hard") {
    return jsonResponse({
      ok: false, error: "reset --hard 会丢弃工作区改动，需要输入确认",
    }, 400, h.req);
  }
  try {
    return jsonResponse(await git.resetRepo(g.sandbox, body["rev"] || "HEAD", mode), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/revert")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.revertCommit(g.sandbox, body["rev"] || body["hash"]), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/amend")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.amendCommit(g.sandbox, body["message"]), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/branches")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.branches(g.sandbox), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/checkout")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.checkoutBranch(g.sandbox, body["branch"]), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
/** action = create / delete / rename。 */
route("/api/git/branch")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const action = str(body["action"]).toLowerCase();
  try {
    if (action === "create") {
      return jsonResponse(await git.branchCreate(g.sandbox, body["name"], body["start_point"] || "",), 200, h.req);
    }
    if (action === "delete") {
      return jsonResponse(await git.branchDelete(g.sandbox, body["name"], Boolean(body["force"]),), 200, h.req);
    }
    if (action === "rename") {
      return jsonResponse(await git.branchRename(g.sandbox, body["old"] || body["name"], body["new"] || body["new_name"],
      ), 200, h.req);
    }
    return jsonResponse({
      ok: false, error: "action 只能是 create / delete / rename",
    }, 400, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/stash")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.stash(g.sandbox, body["action"] || "push", body["message"] || "",), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
/** fetch / pull / push。远端凭据缺失时 git 会立即失败并回传 stderr。 */
route("/api/git/sync")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const action = str(body["action"] || "fetch").toLowerCase();
  const confirm = body["confirm"];
  if (action === "pull" && confirm !== true && confirm !== "pull") {
    return jsonResponse({
      ok: false, error: "拉取会合并远端改动，需要二次确认",
    }, 400, h.req);
  }
  if (action === "push" && Boolean(body["force"]) && confirm !== true && confirm !== "force") {
    return jsonResponse({
      ok: false, error: "强制推送会改写远端历史，需要二次确认",
    }, 400, h.req);
  }
  try {
    return jsonResponse(await git.syncRepo(g.sandbox, action, body["branch"] || "", Boolean(body["force"]),
    ), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
/** action = list / create / delete。 */
route("/api/git/tag")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const action = str(body["action"] || "list").toLowerCase();
  try {
    if (action === "create") {
      return jsonResponse(await git.tagCreate(g.sandbox, body["name"], body["rev"] || "", body["message"] || "",), 200, h.req);
    }
    if (action === "delete") return jsonResponse(await git.tagDelete(g.sandbox, body["name"]), 200, h.req);
    return jsonResponse(await git.tags(g.sandbox), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
route("/api/git/graph")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    return jsonResponse(await git.graphLog(g.sandbox, body["limit"] || 60), 200, h.req);
  } catch (e) {
    return fail(e);
  }
});
