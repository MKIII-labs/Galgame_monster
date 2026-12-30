/**
 * IDE / 沙箱文件接口：文件读写与目录树部分。
 *
 * 覆盖 check / tree / file / raw / save / new / rename / delete / search /
 * diff / revert_hunks / move / copy / reveal / open_vscode / pick / vscode/import /
 * ide/complete / ide/review / plan/review / checkpoint / session_agent；
 * LSP / 终端 / 预览 / TeX 等接口在各自模块注册。
 */
import { SECURITY_HEADERS, jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cleanSandbox } from "../domain/agent.ts";
import {
  flatFiles, imageMime, invalidateTree, openDefaultEntry, openInVscode, readBytes, readText,
  resolveWorkspacePath, revealEntry, revertHunks, treeDir, treeRev, writeText,
} from "../domain/agent/fsApi.ts";
// Phase 3：写路由改走 WriteService；旧 fsApi 函数保留给回滚分支与回退测试
import { isDirectory, resolvePath } from "../domain/agent/sandbox.ts";
import { runReadToolAsync } from "../domain/agent/runTool.ts";
import {
  compileSearchRegex, searchInSandbox, searchResultDict, searchResultToText,
} from "../domain/ideSearch.ts";
import { snap } from "../domain/agent/writeTools.ts";
import {
  ensureUndoLoaded, listSteps, registerUndo, undoOldBytes, undoToken,
} from "../domain/agent/undoStore.ts";
import { isSecretPath, secretAllowed } from "../domain/agent/approval.ts";
import { normalizeApproval } from "../domain/agent/approvals.ts";
import { decodeDiffBuffer, readDiffFile } from "../domain/diffContent.ts";
import { vscodeImportPayload } from "../domain/vscode.ts";
import { pickDirectory } from "../domain/pickDir.ts";
import {
  MAX_CANDIDATES as IDE_MAX_CANDIDATES, allow as ideAllow,
  completeCandidates as ideCompleteCandidates, noteResult as ideNoteResult,
} from "../domain/ideComplete.ts";
import { aiDiff as ideAiDiff, gitReviewFiles, reviewPrepared } from "../domain/ideReview.ts";
import { diffText } from "../domain/git.ts";
import { PLAN_REVIEW_ACTIONS, resolvePlanReview } from "../domain/agent/plan.ts";
import { applyPreset, clearPreset } from "../domain/agentPresets.ts";
import { legacyDiff as buildDiff } from "../domain/changes/diffService.ts";
import { recordLegacyReject } from "../domain/changes/reviewService.ts";
import {
  copyEntry as wsCopyEntry, createEntry as wsCreateEntry, deleteEntry as wsDeleteEntry,
  moveEntry as wsMoveEntry, renameEntry as wsRenameEntry, saveText as wsSaveText,
} from "../domain/changes/writeService.ts";
import { currentContext } from "../domain/context.ts";
import {
  findSession, loadSessions, mutateSession, slimSessions,
} from "../domain/sessions.ts";
import { asStr as str } from "@gm/shared/util";
type Dict = Record<string, unknown>;
interface Guard {
  session: Dict;
  sandbox: string;
}
/** 返回 guard 或 404 响应。 */
function guard(body: Dict): Guard | Response {
  const s = findSession(loadSessions(false), str(body["session_id"]));
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404);
  return {
    session: s as unknown as Dict, sandbox: cleanSandbox((s as unknown as Dict)["sandbox"]),
  };
}
function bad(e: unknown): Response {
  const status = Number((e as Error & { status?: number }).status ?? 400) || 400;
  return jsonResponse({ ok: false, error: (e as Error).message }, status);
}
function sha1(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("hex");
}
/** 密钥 / 凭据类文件：除非项目规则显式 allow，否则不允许在 diff / 审阅中展开。 */
function secretDiffBlocked(sandbox: string, rel: string, target = ""): boolean {
  const hit = isSecretPath(rel) || (target ? isSecretPath(target) : "");
  if (!hit) return false;
  return !secretAllowed(sandbox, [rel]);
}
route("/api/sandbox/check")(async (h) => {
  const body = await h.body();
  const p = cleanSandbox(body["path"]);
  if (!p || !isDirectory(p)) {
    return jsonResponse({ ok: false, path: "", error: "目录不存在" }, 200, h.req);
  }
  return jsonResponse({ ok: true, path: p }, 200, h.req);
});
route("/api/sandbox/pick")(async (h) => {
  const body = await h.body();
  const [path, busy] = await pickDirectory(String(body["initial"] ?? "").trim());
  return jsonResponse({ ok: Boolean(path), path, busy }, 200, h.req);
});
route("/api/sandbox/tree")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    // 懒加载：只返回 path 指向目录的直接子项（不传 path 即沙箱根）
    const t = await treeDir(g.sandbox, body["path"]);
    return jsonResponse({ ok: true, tree: t, rev: treeRev(g.sandbox) }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/files")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    const files = await flatFiles(g.sandbox, body["depth"]);
    return jsonResponse({ ok: true, files, rev: treeRev(g.sandbox) }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/file")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    const data = readText(g.sandbox, body["path"]) as unknown as Dict;
    data["ok"] = true;
    return jsonResponse(data, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/raw")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = body["path"];
  const mime = imageMime(rel);
  if (!mime) return jsonResponse({ ok: false, error: "不是可预览的图片类型" }, 400, h.req);
  try {
    const [buf] = readBytes(g.sandbox, rel);
    return new Response(new Uint8Array(buf), {
      status: 200, headers: {
        "Content-Type": mime, "Cache-Control": "no-store",...SECURITY_HEADERS,
      },
    });
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/save")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    const ctxOf = { sid: String(g.session["id"] ?? ""), sandbox: g.sandbox, actor: "ide", tool: "save" };
    const r = wsSaveText(ctxOf, body["path"], body["content"], {
      baseMtime: body["base_mtime"], expectedSha: body["expected_sha"] ?? body["sha"],
    });
    if (r.conflict) {
      // 200 返回：前端 api() 对非 2xx 只抛错，会丢掉 conflict 标记
      return jsonResponse({
        ok: false, conflict: true, code: r.code || "CONFLICT", mtime: r.mtime,
        error: r.error || "文件已在磁盘上被修改",
      }, 200, h.req);
    }
    if (!r.ok) {
      const status = r.code === "BINARY" ? 415 : 400;
      return jsonResponse({ ok: false, code: r.code || "WRITE_FAILED", error: r.error || "保存失败" }, status, h.req);
    }
    if (r.token) invalidateTree(g.sandbox);
    return jsonResponse({ ...r, ok: true }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/new")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    const r = wsCreateEntry({
      sid: String(g.session["id"] ?? ""), sandbox: g.sandbox, actor: "ide", tool: "new",
    }, body["path"], Boolean(body["dir"]));
    invalidateTree(g.sandbox);
    return jsonResponse({ ok: true, token: r.token }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/rename")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    const r = wsRenameEntry({
      sid: String(g.session["id"] ?? ""), sandbox: g.sandbox, actor: "ide", tool: "rename",
    }, body["path"], body["name"]);
    invalidateTree(g.sandbox);
    return jsonResponse({ ok: true, token: r.token }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/delete")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    const r = wsDeleteEntry({
      sid: String(g.session["id"] ?? ""), sandbox: g.sandbox, actor: "ide", tool: "delete",
    }, body["path"], Boolean(body["recursive"]));
    invalidateTree(g.sandbox);
    return jsonResponse({ ok: true, token: r.token }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/search")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const pat = str(body["pattern"]).trim();
  const include = str(body["include"] || body["glob"]).trim();
  const exclude = str(body["exclude"]).trim();
  if (!pat && !include) {
    return jsonResponse({ ok: false, error: "请输入要搜索的内容" }, 400, h.req);
  }
  // 只有 glob 没有关键字：沿用按文件名列出的旧语义
  if (!pat) {
    try {
      const text = await runReadToolAsync(g.sandbox, "search_files", { pattern: "", glob: include });
      return jsonResponse({ ok: true, text }, 200, h.req);
    } catch (e) {
      return bad(e);
    }
  }
  const caseSensitive = body["case"] !== false;
  let regex = body["regex"] !== false;
  if (regex) {
    try { compileSearchRegex(pat, true, caseSensitive); } catch { regex = false; }
  }
  try {
    const res = await searchInSandbox(g.sandbox, {
      query: pat, regex, caseSensitive, include, exclude, path: str(body["path"]).trim(),
    });
    return jsonResponse({
      ok: true, text: searchResultToText(res), ...searchResultDict(res),
    }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/diff")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]).trim();
  const token = str(body["undo"]).trim();
  if (!rel || !token) {
    return jsonResponse({ ok: false, error: "缺少 path 或 undo" }, 400, h.req);
  }
  ensureUndoLoaded(g.session["id"]);
  let target = "";
  try {
    target = resolvePath(g.sandbox, rel);
  } catch (e) {
    return bad(e);
  }
  if (secretDiffBlocked(g.sandbox, rel, target)) {
    return jsonResponse({
      ok: false, code: "SECRET_DENIED", error: "该文件属于密钥 / 凭据类文件，禁止在 diff 中展示",
    }, 403, h.req);
  }
  const oldBuf = undoOldBytes(token, target, String(g.session["id"]));
  if (oldBuf === null) {
    return jsonResponse({
      ok: false, error: "找不到这次改动的原始内容（可能已撤销或超出保留条数）",
    }, 404, h.req);
  }
  const oldRes = decodeDiffBuffer(oldBuf);
  if (!oldRes.ok) {
    return jsonResponse({
      ok: false, code: oldRes.binary ? "BINARY" : "DECODE_FAILED", binary: oldRes.binary,
      error: oldRes.error || "无法解码原始内容",
    }, 415, h.req);
  }
  const curRes = readDiffFile(target);
  if (!curRes.ok) {
    const status = curRes.binary ? 415 : (curRes.tooLarge ? 413 : (curRes.missing ? 404 : 500));
    return jsonResponse({
      ok: false, code: curRes.binary ? "BINARY" : (curRes.tooLarge ? "TOO_LARGE" : "READ_FAILED"),
      binary: curRes.binary, too_large: curRes.tooLarge,
      error: curRes.error || "读取当前文件失败",
    }, status, h.req);
  }
  const old = oldRes.text;
  const cur = curRes.text;
  const d = buildDiff(old, cur, body["context"], Boolean(body["stat"]));
  if (body["stat"]) {
    return jsonResponse({ ok: true, path: rel, adds: d.adds, dels: d.dels }, 200, h.req);
  }
  return jsonResponse({
    ok: true, path: rel, old, new: cur, new_sha: sha1(cur), hunks: d.hunks, adds: d.adds, dels: d.dels,
    old_total: d.old_total, new_total: d.new_total, gap_after: d.gap_after,
    encoding: curRes.encoding,
  }, 200, h.req);
});
route("/api/sandbox/revert_hunks")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]).trim();
  const token = str(body["undo"]).trim();
  if (!rel || !token) {
    return jsonResponse({ ok: false, error: "缺少 path 或 undo" }, 400, h.req);
  }
  const rawIdx = body["hunks"];
  if (!Array.isArray(rawIdx) || !rawIdx.length) {
    return jsonResponse({ ok: false, error: "没有选中要撤销的改动" }, 400, h.req);
  }
  const indices: number[] = [];
  for (const x of rawIdx) {
    const n = Number(x);
    if (!Number.isFinite(n)) {
      return jsonResponse({ ok: false, error: "hunks 必须是数字数组" }, 400, h.req);
    }
    indices.push(Math.trunc(n));
  }
  ensureUndoLoaded(g.session["id"]);
  let target = "";
  try {
    target = resolvePath(g.sandbox, rel);
  } catch (e) {
    return bad(e);
  }
  if (secretDiffBlocked(g.sandbox, rel, target)) {
    return jsonResponse({
      ok: false, code: "SECRET_DENIED", error: "该文件属于密钥 / 凭据类文件，禁止在 diff 中展示或撤销",
    }, 403, h.req);
  }
  const oldBuf = undoOldBytes(token, target, String(g.session["id"]));
  if (oldBuf === null) {
    return jsonResponse({
      ok: false, error: "找不到这次改动的原始内容（可能已撤销或超出保留条数）",
    }, 404, h.req);
  }
  const oldRes = decodeDiffBuffer(oldBuf);
  if (!oldRes.ok) {
    return jsonResponse({
      ok: false, code: oldRes.binary ? "BINARY" : "DECODE_FAILED", binary: oldRes.binary,
      error: oldRes.error || "无法解码原始内容",
    }, 415, h.req);
  }
  const curRes = readDiffFile(target);
  if (!curRes.ok) {
    const status = curRes.binary ? 415 : (curRes.tooLarge ? 413 : (curRes.missing ? 404 : 500));
    return jsonResponse({
      ok: false, code: curRes.binary ? "BINARY" : (curRes.tooLarge ? "TOO_LARGE" : "READ_FAILED"),
      binary: curRes.binary, too_large: curRes.tooLarge,
      error: curRes.error || "读取当前文件失败",
    }, status, h.req);
  }
  const old = oldRes.text;
  const cur = curRes.text;
  const ctxRaw = body["context"];
  let ctx = 3;
  if (ctxRaw !== null && ctxRaw !== undefined) {
    const n = Number(ctxRaw);
    ctx = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 3;
  }
  const wantSha = str(body["sha"]).trim();
  if (wantSha && wantSha !== sha1(cur)) {
    return jsonResponse({ ok: false, error: "文件在审阅期间被改动过，请刷新 diff 后重试" }, 409, h.req);
  }
  const [merged, why] = revertHunks(old, cur, indices, ctx);
  if (why) return jsonResponse({ ok: false, error: why }, 409, h.req);
  if (merged === cur) return jsonResponse({ ok: true, changed: 0 }, 200, h.req);
  let ntoken: string | null = null;
  try {
    const undoOp = snap(target);
    writeText(g.sandbox, rel, merged);
    ntoken = registerUndo(String(g.session["id"]), [undoOp], "撤销部分改动：" + rel, g.sandbox, {
      _actor: "ide", _tool: "revert_hunks",
    });
    // Phase 2B：旧逐段撤销成功后补记到 ChangeStore 审阅处置（best-effort，不改旧响应）
    recordLegacyReject(String(g.session["id"]), token, rel, indices, ctx);
  } catch (e) {
    return bad(e);
  }
  const d = buildDiff(old, merged, ctx, true);
  return jsonResponse({
    ok: true, changed: indices.length, token: ntoken, adds: d.adds, dels: d.dels,
  }, 200, h.req);
});
route("/api/sandbox/move")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    const r = wsMoveEntry({
      sid: String(g.session["id"] ?? ""), sandbox: g.sandbox, actor: "ide", tool: "move",
    }, body["from"], body["to"]);
    invalidateTree(g.sandbox);
    return jsonResponse({ ok: true, path: r.path, unchanged: r.unchanged, token: r.token }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/copy")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    const r = wsCopyEntry({
      sid: String(g.session["id"] ?? ""), sandbox: g.sandbox, actor: "ide", tool: "copy",
    }, body["from"], body["to"], body["name"]);
    invalidateTree(g.sandbox);
    return jsonResponse({ ok: true, path: r.path, renamed: r.renamed, token: r.token }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/reveal")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    revealEntry(g.sandbox, body["path"]);
    return jsonResponse({ ok: true }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/exists")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]).trim();
  if (!rel) return jsonResponse({ ok: true, exists: false }, 200, h.req);
  try {
    const abs = resolvePath(g.sandbox, rel);
    return jsonResponse({ ok: true, exists: existsSync(abs) }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/resolve")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const raw = str(body["path"]).trim();
  if (!raw) return jsonResponse({ ok: true, path: "", matched: "none" }, 200, h.req);
  try {
    const bases = Array.isArray(body["bases"]) ? body["bases"] : [];
    const out = await resolveWorkspacePath(g.sandbox, raw, bases);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/open_default")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    openDefaultEntry(g.sandbox, body["path"]);
    return jsonResponse({ ok: true }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/sandbox/open_vscode")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  try {
    openInVscode(g.sandbox, body["path"]);
    return jsonResponse({ ok: true }, 200, h.req);
  } catch (e) {
    return bad(e);
  }
});
route("/api/vscode/import")(async (h) => {
  try {
    return jsonResponse(vscodeImportPayload(), 200, h.req);
  } catch (e) {
    return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
  }
});
route("/api/ide/complete")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const prefix = str(body["prefix"]);
  const suffix = str(body["suffix"]);
  if (!prefix && !suffix) {
    return jsonResponse({ ok: false, text: "", texts: [], error: "没有上下文" }, 400, h.req);
  }
  const sid = str(g.session["id"]) || str(body["session_id"]);
  if (!ideAllow(sid)) {
    return jsonResponse({ ok: false, text: "", texts: [], error: "请求过于频繁" }, 429, h.req);
  }
  let want = IDE_MAX_CANDIDATES;
  const rawWant = body["candidates"];
  if (typeof rawWant === "number" && Number.isFinite(rawWant)) {
    want = Math.trunc(rawWant);
  } else if (typeof rawWant === "string" && /^[+-]?\d+$/.test(rawWant.trim())) {
    want = Number(rawWant.trim());
  }
  try {
    const [texts, why] = await ideCompleteCandidates(
      str(body["path"]), str(body["language"]) || "plaintext", prefix, suffix, null, want,);
    ideNoteResult(sid, !why);
    return jsonResponse({
      ok: !why, text: texts[0] ?? "", texts, error: why,
    }, 200, h.req);
  } catch (e) {
    ideNoteResult(sid, false);
    return jsonResponse({
      ok: false, text: "", texts: [], error: str((e as Error).message).slice(0, 160),
    }, 200, h.req);
  }
});
route("/api/ide/review")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const scope = str(body["scope"] || "ai").toLowerCase();
  let d: Dict;
  let reviewFiles: Array<{ path: string; adds: number; dels: number; text: string; language?: string }> = [];
  if (scope === "git") {
    try {
      const gd = await diffText(g.sandbox, str(body["mode"] || "work").toLowerCase(),
        str(body["rev"]), str(body["base"]), str(body["head"] || "HEAD"),);
      const picked = gitReviewFiles(g.sandbox, gd["entries"] ?? []);
      d = {
        ok: true, error: "", label: gd["label"] || "改动",
        files: picked.files.map((f) => f.path),
        skipped: picked.skippedFiles.length,
        skipped_files: picked.skippedFiles,
        truncated: Boolean(gd["truncated"]),
      };
      reviewFiles = picked.files;
      if (!reviewFiles.length) {
        const why = picked.skippedFiles.length
          ? "可审查改动均已跳过（密钥 / 二进制 / 过大 / 无内容变化）"
          : "没有可审查的改动";
        return jsonResponse({
          ok: false, error: why, skipped: picked.skippedFiles.length, skipped_files: picked.skippedFiles,
        }, 400, h.req);
      }
    } catch (e) {
      return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
    }
  } else {
    d = ideAiDiff(g.sandbox, str(g.session["id"]), Array.isArray(body["items"]) ? body["items"] : []);
    reviewFiles = (Array.isArray(d["files"]) ? d["files"] : []) as Array<{ path: string; adds: number; dels: number; text: string; language?: string }>;
  }
  if (!d["ok"]) {
    return jsonResponse({
      ok: false, error: d["error"] || "没有可审查的改动",
      skipped: d["skipped"] || 0, skipped_files: d["skipped_files"] || [],
    }, 400, h.req);
  }
  const res = await reviewPrepared(str(d["label"] || "改动"), reviewFiles, { truncated: Boolean(d["truncated"]) });
  if (!res["ok"]) return jsonResponse(res, 400, h.req);
  res["label"] = d["label"];
  res["files"] = d["files"] || [];
  res["skipped"] = d["skipped"] || 0;
  res["skipped_files"] = d["skipped_files"] || [];
  res["truncated"] = Boolean(d["truncated"]) || Boolean(res["truncated"]);
  return jsonResponse(res, 200, h.req);
});
/** 前端对「计划审批」的回答。 */
route("/api/plan/review")(async (h) => {
  const body = await h.body();
  const rid = str(body["rid"]);
  const action = str(body["action"]).trim().toLowerCase();
  const comment = str(body["comment"]);
  const steps = Array.isArray(body["steps"]) ? (body["steps"] as unknown[]) : null;
  if (!rid) return jsonResponse({ ok: false, error: "缺少 rid" }, 400, h.req);
  if (!PLAN_REVIEW_ACTIONS.includes(action)) {
    return jsonResponse({
      ok: false, error: "action 只能是 approve / comment / edit",
    }, 400, h.req);
  }
  const ok = resolvePlanReview(rid, action, comment, steps);
  return jsonResponse({
    ok, error: ok ? "" : "这次计划审批已失效（可能已超时或被处理）",
  }, 200, h.req);
});
route("/api/agent/checkpoint")(async (h) => {
  const body = await h.body();
  const sid = str(body["session_id"]).trim();
  const token = str(body["token"]);
  if (!sid || !token) {
    return jsonResponse({ ok: false, error: "缺少 session_id 或 token" }, 400, h.req);
  }
  const g = guard(body);
  if (g instanceof Response) return g;
  if (!g.sandbox) return jsonResponse({ ok: false, error: "会话未设置沙箱，无法回滚" }, 400, h.req);
  ensureUndoLoaded(sid);
  const steps = listSteps(sid);
  const hit = steps.filter((x) => x["token"] === token);
  if (!hit.length) return jsonResponse({ ok: false, error: "找不到这个步骤" }, 404, h.req);
  const baseTs = Number(hit[0]["ts"] ?? 0) || 0;
  const todo = steps.filter((x) => (Number(x["ts"] ?? 0) || 0) >= baseTs && !x["undone"]);
  let done = 0;
  for (const x of [...todo].reverse()) {
    if (undoToken(String(x["token"] ?? ""), sid, g.sandbox)) done += 1;
  }
  return jsonResponse({ ok: done > 0, done, total: todo.length }, 200, h.req);
});
route("/api/session/agent")(async (h) => {
  const body = await h.body();
  const sid = str(body["id"]);
  let wantSandbox: string | null = null;
  if ("sandbox" in body) {
    wantSandbox = cleanSandbox(body["sandbox"]);
    if (wantSandbox && !isDirectory(wantSandbox)) {
      return jsonResponse({ ok: false, error: "沙箱目录不存在：" + wantSandbox }, 400, h.req);
    }
  }
  const [, err] = mutateSession(sid, (sess) => {
    const row = sess as unknown as Dict;
    if ("agent_enabled" in body) row["agent_enabled"] = Boolean(body["agent_enabled"]);
    if (wantSandbox !== null) row["sandbox"] = wantSandbox;
    if ("approval_mode" in body) row["approval_mode"] = normalizeApproval(body["approval_mode"]);
    row["updated_at"] = Date.now() / 1000;
    return "";
  });
  if (err === "not found") return jsonResponse({ ok: false, error: "no session" }, 404, h.req);
  if (err) return jsonResponse({ ok: false, error: err }, 400, h.req);
  const data = loadSessions(false);
  return jsonResponse({
    ok: true, sessions: slimSessions(data), context: currentContext(data),
  }, 200, h.req);
});
/** 应用 / 清空全局权限预设；覆盖前自动备份旧文件。 */
route("/api/agent/rules/preset")(async (h) => {
  const body = await h.body();
  const preset = str(body["preset"]).trim().toLowerCase();
  try {
    if (preset === "" || preset === "clear" || preset === "none") {
      const [path, bak] = clearPreset();
      return jsonResponse({ ok: true, path, backup: bak, cleared: true }, 200, h.req);
    }
    const [path, bak] = applyPreset(preset);
    return jsonResponse({ ok: true, path, backup: bak, preset }, 200, h.req);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.startsWith("未知预设")) {
      return jsonResponse({ ok: false, error: msg }, 400, h.req);
    }
    return jsonResponse({ ok: false, error: `写入失败：${msg}` }, 500, h.req);
  }
});
