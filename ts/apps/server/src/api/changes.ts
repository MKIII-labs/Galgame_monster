/**
 * 变更 / 审阅读接口（Phase 1B）：
 * - GET /api/changes?session_id=&status=&limit=&cursor=
 * - GET /api/changes/diff?session_id=&change_id=&file_id=&context=&expand=&ignore_whitespace=&ignore_eol=&word=
 *
 * 只读；前端暂不切换（旧 /api/sandbox/diff 等继续作为兼容 adapter）。
 * 路由是精确匹配的（无 path 参数），所以把 change/file 放 query。
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DATA_DIR } from "@gm/shared";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { cleanSandbox } from "../domain/agent.ts";
import { isSecretPath, secretAllowed } from "../domain/agent/approval.ts";
import {
  buildDocumentFromBuffers, buildTextDocument, diffCacheGet, diffCacheSet,
  type DiffDocument, type DiffOptions,
} from "../domain/changes/diffService.ts";
import {
  ackExpired, applyDispositions, diskShaOf, effectiveBuffers, handleHunkAction, reviewFlags,
  ReviewError, settleChanges,
} from "../domain/changes/reviewService.ts";
import {
  findChangeByToken, getChangeFileInternal, getChangeFilesInternal, languageForChangeFile,
  listChanges, listHunkDispositions, type ChangeFileRow, type ChangeSetRow,
} from "../domain/changes/store.ts";
import { findSession, loadSessions } from "../domain/sessions.ts";

type Dict = Record<string, unknown>;
const STATUSES = new Set(["pending", "accepted", "rejected", "expired", "partial"]);
function validSid(raw: string): { sid: string; exists: boolean } {
  const sid = String(raw ?? "").trim();
  if (!/^[A-Za-z0-9_.-]{1,120}$/.test(sid)) return { sid: "", exists: false };
  const base = String(DATA_DIR);
  const exists = existsSync(resolve(base, "session_store", `${sid}.json`))
    || existsSync(resolve(base, "sessions", sid));
  return { sid, exists };
}
/** 展示路径：旧 undo 导入的记录是绝对路径，按会话沙箱转回相对路径。 */
function sandboxOf(sid: string): string {
  try {
    const s = findSession(loadSessions(false), sid) as Dict | null;
    return cleanSandbox(s?.["sandbox"]);
  } catch {
    return "";
  }
}
function displayPath(sandbox: string, p: unknown): string {
  const raw = String(p ?? "");
  if (!raw) return "";
  if (!sandbox || !isAbsolute(raw)) return raw.replace(/\\/g, "/");
  try {
    const rel = relative(resolve(sandbox), resolve(raw));
    if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) return rel.replace(/\\/g, "/");
  } catch {
    /* ignore */
  }
  return raw.replace(/\\/g, "/");
}
function truthy(v: string | null): boolean {
  const s = String(v ?? "").toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "on";
}
function intParam(v: string | null, def: number, min: number, max: number): number {
  if (v === null || String(v).trim() === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}
function etagOf(text: string): string {
  return '"' + createHash("sha1").update(text, "utf8").digest("hex") + '"';
}

route("/api/changes", ["GET"])((h) => {
  const check = validSid(h.url.searchParams.get("session_id") || "");
  if (!check.sid) return jsonResponse({ ok: false, error: "缺少或非法 session_id" }, 400, h.req);
  if (!check.exists) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  const statusRaw = String(h.url.searchParams.get("status") || "").trim();
  if (statusRaw && !STATUSES.has(statusRaw)) {
    return jsonResponse({ ok: false, error: "非法 status" }, 400, h.req);
  }
  const limit = intParam(h.url.searchParams.get("limit"), 50, 1, 200);
  const cursor = String(h.url.searchParams.get("cursor") || "").trim();
  const res = listChanges(check.sid, { status: statusRaw || undefined, limit, cursor });
  const sandbox = sandboxOf(check.sid);
  return jsonResponse({
    ok: true,
    session_id: check.sid,
    changes: res.changes.map((c) => ({
      ...c,
      files: c.files.map((f) => {
        const rel = displayPath(sandbox, f.rel_path);
        return {
          ...f,
          rel_path: rel,
          old_path: f.old_path == null ? null : displayPath(sandbox, f.old_path),
          language: languageForChangeFile(rel),
        };
      }),
    })),
    next_cursor: res.next_cursor,
    total: res.total,
  }, 200, h.req);
});

route("/api/changes/diff", ["GET"])((h) => {
  const check = validSid(h.url.searchParams.get("session_id") || "");
  if (!check.sid) return jsonResponse({ ok: false, error: "缺少或非法 session_id" }, 400, h.req);
  if (!check.exists) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  const param = (k: string): string => String(h.url.searchParams.get(k) || "").trim();
  const changeId = param("change_id");
  const fileId = param("file_id");
  const undo = param("undo");
  const relWanted = param("path").replace(/\\/g, "/");
  const sandbox = sandboxOf(check.sid);
  let found: { change: ChangeSetRow; file: ChangeFileRow } | null = null;
  if (changeId && fileId) {
    found = getChangeFileInternal(check.sid, changeId, fileId);
  } else if (undo) {
    // Phase 2 兼容入口：用旧 undo token（+ path）定位 ChangeSet/文件
    const hit = findChangeByToken(check.sid, undo);
    if (!hit) {
      return jsonResponse({
        ok: false, code: "CHANGE_NOT_FOUND", error: "找不到这次改动（快照可能已过期或未启用变更账本）",
      }, 404, h.req);
    }
    const files = getChangeFilesInternal(check.sid, hit.change.id);
    const match = files.find((f) => displayPath(sandbox, f.rel_path) === relWanted)
      || files.find((f) => displayPath(sandbox, f.old_path) === relWanted)
      || (files.length === 1 ? files[0] : null);
    if (match) found = { change: hit.change, file: match };
  } else {
    return jsonResponse({ ok: false, error: "缺少 change_id/file_id，或 undo+path" }, 400, h.req);
  }
  if (!found) {
    return jsonResponse({ ok: false, code: "CHANGE_NOT_FOUND", error: "找不到这个变更文件，或不属于当前会话" }, 404, h.req);
  }
  const { change, file } = found;
  const relPath = displayPath(sandbox, file.rel_path);
  const oldPath = file.old_path == null ? null : displayPath(sandbox, file.old_path);
  if ((isSecretPath(relPath) || (oldPath ? isSecretPath(oldPath) : "")) && !secretAllowed(sandbox, [relPath])) {
    return jsonResponse({
      ok: false, code: "SECRET_DENIED", error: "该文件属于密钥 / 凭据类文件，禁止在 diff 中展示",
    }, 403, h.req);
  }
  const options: DiffOptions = {
    path: relPath,
    context: intParam(h.url.searchParams.get("context"), 3, 0, 500),
    expandContext: intParam(h.url.searchParams.get("expand"), 0, 0, 500),
    ignoreWhitespace: truthy(h.url.searchParams.get("ignore_whitespace")),
    ignoreEol: truthy(h.url.searchParams.get("ignore_eol")),
    wordDiff: !(h.url.searchParams.get("word") === "0" || h.url.searchParams.get("word") === "false"),
  };
  if (change.status === "expired") {
    return jsonResponse({ ok: false, code: "EXPIRED", error: "该变更快照已过期" }, 410, h.req);
  }
  const wantLive = truthy(h.url.searchParams.get("live"))
    && (change.status === "pending" || change.status === "partial");
  const withDisp = truthy(h.url.searchParams.get("dispositions")) || wantLive;
  const bufs = effectiveBuffers(sandbox, file, wantLive);
  if (bufs.missingBefore || bufs.missingAfter) {
    return jsonResponse({
      ok: false, code: "SNAPSHOT_MISSING", error: "快照内容缺失，无法生成 diff（不会用空内容代替）",
    }, 409, h.req);
  }
  const optsKey = JSON.stringify([
    options.context, options.expandContext, options.ignoreWhitespace, options.ignoreEol, options.wordDiff,
    wantLive ? `live:${diskShaOf(bufs.disk)}` : (file.after_ref || "-"), withDisp ? 1 : 0,
  ]);
  const cacheKey = `chg:${change.id}:${file.id}:${file.before_ref || "-"}:v${change.version}:${optsKey}`;
  const etag = etagOf(cacheKey);
  const inm = String(h.req.headers.get("If-None-Match") || "").trim();
  if (inm && inm === etag) {
    return new Response(null, {
      status: 304, headers: { ETag: etag, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  }
  const cached = diffCacheGet(cacheKey);
  let doc: DiffDocument;
  if (cached && cached.etag === etag) {
    doc = cached.doc;
  } else {
    doc = buildDocumentFromBuffers(bufs.before, bufs.after, options);
    if (file.op === "rename" && oldPath) {
      doc.warnings = [...doc.warnings, `重命名：${oldPath} → ${relPath}`];
    }
    if (file.truncated && !doc.warnings.some((w) => w.includes("快照"))) {
      doc.warnings = [...doc.warnings, file.meta["after_partial"]
        ? "写后快照仅保留前 1MB，diff 与统计可能不完整"
        : "部分快照被截断，diff 或回退可能受限"];
    }
    if (file.binary) doc.binary = true;
    diffCacheSet(cacheKey, doc, etag);
  }
  const extra: Dict = {};
  // live 审阅时改动可能已被外部删除 / 还原（如临时脚本写完又 rmdir，或用户手工改回）：
  // 此时 old/new 都没差异，返回明确标记与提示，避免前端只画出一个空白 DiffEditor。
  const noEffect = wantLive && !doc.binary && !file.binary
    && doc.render_mode === "monaco-diff"
    && !(Array.isArray(doc.hunks) && doc.hunks.length)
    && !doc.stats.adds && !doc.stats.dels && !doc.eol_changed;
  let outDoc = doc;
  if (noEffect) {
    const gone = bufs.before === null && bufs.disk === null;
    const reason = gone ? "file_missing" : "reverted";
    const msg = gone
      ? "目标当前不存在，本次改动已消失（可能已被删除或移出沙箱）"
      : "当前内容与改动前一致，本次改动已不存在（可能已被还原或拒绝）";
    outDoc = { ...doc, warnings: [...(doc.warnings || []), msg] };
    extra["no_effect"] = true;
    extra["no_effect_reason"] = reason;
  }
  if (withDisp) {
    const info = applyDispositions(doc, change.id, file.id);
    extra["dispositions"] = info.dispositions;
    extra["review"] = { accepted: info.accepted, pending: info.pending };
  }
  return jsonResponse({
    ...outDoc,
    ...extra,
    disk_sha: diskShaOf(bufs.disk),
    change_id: change.id,
    file_id: file.id,
    op: file.op,
    old_path: oldPath,
    change_status: change.status,
    version: change.version,
    etag,
  }, 200, h.req, { ETag: etag });
});

/* ---------------- Phase 2B：审阅会话接口 ---------------- */
function sendReviewError(h: { req: Request }, e: unknown): Response {
  if (e instanceof ReviewError) {
    return jsonResponse({ ok: false, code: e.code, error: e.message, ...e.extra }, e.status, h.req);
  }
  return jsonResponse({ ok: false, code: "INTERNAL", error: (e as Error)?.message || String(e) }, 500, h.req);
}
function bodyFlag(v: unknown): boolean {
  return v === true || v === 1 || ["1", "true", "yes", "on"].includes(String(v ?? "").toLowerCase());
}

route("/api/changes/flags", ["GET"])((h) => {
  return jsonResponse({ ok: true, ...reviewFlags() }, 200, h.req);
});

route("/api/changes/review", ["GET"])((h) => {
  const check = validSid(h.url.searchParams.get("session_id") || "");
  if (!check.sid) return jsonResponse({ ok: false, error: "缺少或非法 session_id" }, 400, h.req);
  if (!check.exists) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  const statusRaw = String(h.url.searchParams.get("status") || "").trim();
  if (statusRaw && !STATUSES.has(statusRaw)) {
    return jsonResponse({ ok: false, error: "非法 status" }, 400, h.req);
  }
  const limit = intParam(h.url.searchParams.get("limit"), 50, 1, 200);
  const cursor = String(h.url.searchParams.get("cursor") || "").trim();
  const res = listChanges(check.sid, { status: statusRaw || undefined, limit, cursor });
  const sandbox = sandboxOf(check.sid);
  return jsonResponse({
    ok: true,
    session_id: check.sid,
    flags: reviewFlags(),
    changes: res.changes.map((c) => ({
      ...c,
      files: c.files.map((f) => {
        const rel = displayPath(sandbox, f.rel_path);
        const dispositions = listHunkDispositions(c.id, f.id).map((x) => ({
          hunk_index: x.hunk_index, action: x.action, hunk_key: x.hunk_key, at: x.at,
        }));
        return {
          ...f,
          rel_path: rel,
          old_path: f.old_path == null ? null : displayPath(sandbox, f.old_path),
          language: languageForChangeFile(rel),
          dispositions,
          review: {
            accepted: dispositions.filter((x) => x.action === "accept").length,
            rejected: dispositions.filter((x) => x.action === "reject").length,
          },
        };
      }),
    })),
    next_cursor: res.next_cursor,
    total: res.total,
  }, 200, h.req);
});

route("/api/changes/hunks")(async (h) => {
  if (!reviewFlags().reviewStoreV2) {
    return jsonResponse({ ok: false, code: "REVIEW_V2_DISABLED", error: "审阅服务 v2 已关闭" }, 404, h.req);
  }
  const body = await h.body();
  const check = validSid(String(body["session_id"] ?? ""));
  if (!check.sid) return jsonResponse({ ok: false, error: "缺少或非法 session_id" }, 400, h.req);
  if (!check.exists) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  try {
    const result = handleHunkAction({
      sid: check.sid,
      changeId: String(body["change_id"] ?? ""),
      fileId: String(body["file_id"] ?? ""),
      hunks: Array.isArray(body["hunks"]) ? body["hunks"] as number[] : [],
      action: String(body["action"] ?? "") as "accept" | "reject",
      expectedSha: body["expected_sha"] == null ? undefined : String(body["expected_sha"]),
      expectedVersion: body["version"] == null ? undefined : Number(body["version"]),
      opId: body["op_id"] == null ? undefined : String(body["op_id"]),
      context: body["context"] == null ? undefined : Number(body["context"]),
      ignoreWhitespace: bodyFlag(body["ignore_whitespace"]),
      ignoreEol: bodyFlag(body["ignore_eol"]),
    });
    return jsonResponse(result, 200, h.req);
  } catch (e) {
    return sendReviewError(h, e);
  }
});

route("/api/changes/settle")(async (h) => {
  if (!reviewFlags().reviewStoreV2) {
    return jsonResponse({ ok: false, code: "REVIEW_V2_DISABLED", error: "审阅服务 v2 已关闭" }, 404, h.req);
  }
  const body = await h.body();
  const check = validSid(String(body["session_id"] ?? ""));
  if (!check.sid) return jsonResponse({ ok: false, error: "缺少或非法 session_id" }, 400, h.req);
  if (!check.exists) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  const changeId = String(body["change_id"] ?? "").trim();
  const changeIds = Array.isArray(body["change_ids"]) ? (body["change_ids"] as unknown[]).map((x) => String(x)) : [];
  if (changeId && !changeIds.includes(changeId)) changeIds.push(changeId);
  let expectedVersions: Record<string, number> | undefined;
  if (body["expected_versions"] && typeof body["expected_versions"] === "object") {
    expectedVersions = body["expected_versions"] as Record<string, number>;
  } else if (changeId && body["expected_version"] != null) {
    expectedVersions = { [changeId]: Number(body["expected_version"]) };
  }
  try {
    const result = settleChanges({
      sid: check.sid,
      action: String(body["action"] ?? "") as "accept" | "reject",
      changeIds,
      tokens: Array.isArray(body["tokens"]) ? (body["tokens"] as unknown[]).map((x) => String(x)) : [],
      expectedVersions,
      expectedSha: body["expected_sha"] == null ? undefined : String(body["expected_sha"]),
      opId: body["op_id"] == null ? undefined : String(body["op_id"]),
    });
    return jsonResponse(result, 200, h.req);
  } catch (e) {
    return sendReviewError(h, e);
  }
});

route("/api/changes/ack-expired")(async (h) => {
  if (!reviewFlags().reviewStoreV2) {
    return jsonResponse({ ok: false, code: "REVIEW_V2_DISABLED", error: "审阅服务 v2 已关闭" }, 404, h.req);
  }
  const body = await h.body();
  const check = validSid(String(body["session_id"] ?? ""));
  if (!check.sid) return jsonResponse({ ok: false, error: "缺少或非法 session_id" }, 400, h.req);
  if (!check.exists) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  const changeId = String(body["change_id"] ?? "").trim();
  const changeIds = Array.isArray(body["change_ids"]) ? (body["change_ids"] as unknown[]).map((x) => String(x)) : [];
  if (changeId && !changeIds.includes(changeId)) changeIds.push(changeId);
  try {
    const result = ackExpired(check.sid, {
      changeIds,
      tokens: Array.isArray(body["tokens"]) ? (body["tokens"] as unknown[]).map((x) => String(x)) : [],
      opId: body["op_id"] == null ? undefined : String(body["op_id"]),
    });
    return jsonResponse(result, 200, h.req);
  } catch (e) {
    return sendReviewError(h, e);
  }
});
/** 文本对文本的 DiffDocument（笔记版本对比 / 编辑器内联 AI 草稿共用的统一 diff 输出）。 */
route("/api/diff/text", ["POST"])(async (h) => {
  const body = await h.body();
  const oldText = String(body["old_text"] ?? "");
  const newText = String(body["new_text"] ?? "");
  const MAX_BYTES = 512 * 1024;
  if (Buffer.byteLength(oldText, "utf8") > MAX_BYTES || Buffer.byteLength(newText, "utf8") > MAX_BYTES) {
    return jsonResponse({ ok: false, error: "文本过大，暂不支持对比（上限 512KB）" }, 413, h.req);
  }
  const rawCtx = Number(body["context"]);
  const context = Number.isFinite(rawCtx) ? Math.max(0, Math.min(500, Math.trunc(rawCtx))) : 3;
  try {
    const document = buildTextDocument({
      oldText, newText, path: String(body["path"] ?? ""),
      options: {
        context,
        ignoreWhitespace: body["ignore_whitespace"] === true,
        ignoreEol: body["ignore_eol"] === true,
        wordDiff: body["word_diff"] !== false,
      },
    });
    return jsonResponse({ ok: true, document }, 200, h.req);
  } catch (e) {
    return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
  }
});
