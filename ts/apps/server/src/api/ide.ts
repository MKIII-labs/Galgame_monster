/**
 * IDE 工具链接口：全局替换、Python（ruff）/ C（gcc）检查与构建、就地格式化。
 *
 * 写盘类操作（替换 / 格式化）走 snap + registerUndo，可在「AI 变更」里撤销。
 */
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { cleanSandbox } from "../domain/agent.ts";
import { invalidateTree, writeText } from "../domain/agent/fsApi.ts";
import { relPath, resolvePath, SandboxError } from "../domain/agent/sandbox.ts";
import { registerUndo } from "../domain/agent/undoStore.ts";
import { snap } from "../domain/agent/writeTools.ts";
import { getApiConf } from "../domain/config.ts";
import { quickChat } from "../domain/llm/quick.ts";
import { stripFence } from "../domain/llm/json.ts";
import { edgePath } from "../domain/share/image.ts";
import {
  PreviewTargetError, previewRel, quoteRel, startDevPreview, startPreview, stopPreview,
} from "../domain/preview.ts";
import {
  changedLines, diagnosticsItems, gotoItems, hoverText, lspAvailable, renamePlan, session as lspSession, symbolItems,
} from "../domain/lsp.ts";
import {
  dropTerminal, getTerminal, startTerminal, TerminalError,
} from "../domain/terminal.ts";
import type { TerminalSub } from "../domain/terminal.ts";
import { buildFindRegex, replaceInSandbox } from "../domain/ideEdit.ts";
import { compileSearchRegex, searchInSandbox, searchResultDict } from "../domain/ideSearch.ts";
import {
  buildC, C_EXTS, clearToolCache, formatWithToolchain, gccCheck, ruffCheck, toolchainStatus,
} from "../domain/toolchain.ts";
import { loadConfig } from "../domain/config.ts";
import { runProcess } from "../domain/processRunner.ts";
import {
  buildLatex, cleanLatex, findEngine, outlineLatex,
} from "../domain/latex.ts";
import { jsonResponse } from "../http.ts";
import { findSession, loadSessions } from "../domain/sessions.ts";
import { route } from "../router.ts";
type Dict = Record<string, unknown>;
function str(v: unknown): string {
  return v == null ? "" : String(v);
}
interface Guard {
  sid: string;
  sandbox: string;
}
function guard(body: Dict): Guard | Response {
  const s = findSession(loadSessions(false), str(body["session_id"]));
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404);
  const row = s as unknown as Dict;
  return { sid: String(row["id"] ?? ""), sandbox: cleanSandbox(row["sandbox"]) };
}
/** 解析 body.path 到沙箱内的绝对路径；失败返回响应。 */
function resolveTarget(h: { req: Request }, g: Guard, body: Dict,): { abs: string; rel: string } | Response {
  const rel = str(body["path"]).trim();
  if (!rel) {
    return jsonResponse({ ok: false, error: "缺少 path", items: [] }, 400, h.req);
  }
  let abs: string;
  try {
    abs = resolvePath(g.sandbox, rel);
  } catch (e) {
    const msg = e instanceof SandboxError ? e.message : (e as Error).message;
    return jsonResponse({ ok: false, error: msg, items: [] }, 400, h.req);
  }
  let isFile = false;
  try {
    isFile = statSync(abs).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    return jsonResponse({ ok: false, error: "文件不存在", items: [] }, 404, h.req);
  }
  return { abs, rel: relPath(g.sandbox, abs) };
}
route("/api/ide/tools/status")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  if (body["force"]) clearToolCache();
  return jsonResponse({ ok: true, tools: toolchainStatus() }, 200, h.req);
});
route("/api/ide/py/lint")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const t = resolveTarget(h, g, body);
  if (t instanceof Response) return t;
  const [items, why] = await ruffCheck(t.rel, g.sandbox);
  if (items === null) return jsonResponse({ ok: false, items: [], error: why }, 200, h.req);
  return jsonResponse({ ok: true, items, engine: "ruff" }, 200, h.req);
});
route("/api/ide/c/check")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const t = resolveTarget(h, g, body);
  if (t instanceof Response) return t;
  const [items, why] = await gccCheck(t.rel, g.sandbox);
  if (items === null) return jsonResponse({ ok: false, items: [], error: why }, 200, h.req);
  return jsonResponse({ ok: true, items, engine: "gcc" }, 200, h.req);
});
route("/api/ide/c/build")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const t = resolveTarget(h, g, body);
  if (t instanceof Response) return t;
  if (!C_EXTS.includes(extname(t.rel).toLowerCase())) {
    return jsonResponse({ ok: false, error: "只能构建 .c / .cpp 文件", errors: [] }, 400, h.req,);
  }
  const res = await buildC(t.rel, g.sandbox);
  if (res["ok"]) invalidateTree(g.sandbox);
  return jsonResponse(res, 200, h.req);
});
route("/api/ide/format")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const t = resolveTarget(h, g, body);
  if (t instanceof Response) return t;
  const snapshot = snap(t.abs);
  let ok: boolean | null;
  let note: string;
  try {
    [ok, note] = await formatWithToolchain(t.abs, g.sandbox);
  } catch (e) {
    return jsonResponse({ ok: false, error: `格式化失败：${(e as Error).message}` }, 500, h.req);
  }
  if (ok === null) {
    return jsonResponse({ ok: false, unsupported: true, error: note }, 200, h.req);
  }
  if (!ok) return jsonResponse({ ok: false, error: note }, 500, h.req);
  const token = registerUndo(g.sid, [snapshot], "格式化：" + t.rel, g.sandbox, { _actor: "ide", _tool: "format" });
  invalidateTree(g.sandbox);
  return jsonResponse({ ok: true, token, note }, 200, h.req);
});
route("/api/ide/replace")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const query = str(body["query"]);
  if (!query) {
    return jsonResponse({ ok: false, error: "请输入要查找的内容" }, 400, h.req);
  }
  const caseSensitive = body["case"] !== false;
  try {
    buildFindRegex(query, Boolean(body["regex"]), caseSensitive);
  } catch (e) {
    return jsonResponse(
      { ok: false, error: `正则写错了：${(e as Error).message}` }, 400, h.req,
    );
  }
  try {
    const res = replaceInSandbox({
      sid: g.sid, sandbox: g.sandbox, query, regex: Boolean(body["regex"]), caseSensitive,
      replacement: str(body["replacement"]), glob: str(body["glob"] || body["include"]),
      exclude: str(body["exclude"]), dryRun: body["dry_run"] !== false,
    });
    return jsonResponse(res, 200, h.req);
  } catch (e) {
    return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
  }
});
/** P3 搜索：SSE 推送进度 / 命中数，客户端取消即断开（cancel 里置 aborted，循环在进度节流点退出）。 */
route("/api/ide/search/stream", ["GET"])(async (h) => {
  const qp = h.url.searchParams;
  const g = guard({ session_id: qp.get("session_id") || "" });
  if (g instanceof Response) return g;
  const query = (qp.get("query") || "").trim();
  if (!query) return jsonResponse({ ok: false, error: "请输入要搜索的内容" }, 400, h.req);
  const regex = qp.get("regex") === "1";
  const caseSensitive = qp.get("case") === "1";
  try {
    compileSearchRegex(query, regex, caseSensitive);
  } catch (e) {
    return jsonResponse({ ok: false, error: `正则写错了：${(e as Error).message}` }, 400, h.req);
  }
  const opts = {
    query, regex, caseSensitive,
    include: qp.get("include") || "",
    exclude: qp.get("exclude") || "",
    path: qp.get("path") || "",
  };
  const enc = new TextEncoder();
  let aborted = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: unknown): void => {
        if (aborted) return;
        try { controller.enqueue(enc.encode("data: " + JSON.stringify(obj) + "\n\n")); } catch { /* 已关闭 */ }
      };
      try {
        const res = await searchInSandbox(g.sandbox, opts, {
          shouldStop: () => aborted,
          onProgress: async (p) => {
            send(p);
            await new Promise((resolve) => setTimeout(resolve, 0));
          },
        });
        if (!aborted) send({ type: "done", ...searchResultDict(res) });
      } catch (e) {
        send({ type: "error", error: (e as Error).message || String(e) });
      } finally {
        try { controller.close(); } catch { /* 已关闭 */ }
      }
    },
    cancel() {
      aborted = true;
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no", "Connection": "close",
    },
  });
});
// ---------------------------------------------------------------- LSP（pyright）
/** LSP 路由只做沙箱解析，文件是否存在交给 lsp 模块判断（与 Python 一致）。 */
function lspTarget(h: { req: Request }, g: Guard, body: Dict, extra: Dict = {},): { abs: string } | Response {
  const rel = str(body["path"]).trim();
  if (!rel) {
    return jsonResponse({ ok: false, error: "缺少 path", ...extra }, 400, h.req);
  }
  try {
    return { abs: resolvePath(g.sandbox, rel) };
  } catch (e) {
    const msg = e instanceof SandboxError ? e.message : (e as Error).message;
    return jsonResponse({ ok: false, error: msg, ...extra }, 400, h.req);
  }
}
route("/api/ide/lsp/status")(async (h) => {
  const body = await h.body();
  const sid = str(body["session_id"]).trim();
  let root = "";
  if (sid) {
    const g = guard(body);
    if (g instanceof Response) return g;
    root = g.sandbox;
    // IDE 进入/切会话时后台预热语言服务，首个诊断请求不必承担 pyright 启动等待。
    if (root && lspAvailable()) void lspSession(root).catch(() => { /* 预热失败等真正请求时再提示 */ });
  }
  return jsonResponse({ ok: true, available: lspAvailable(), root, warmed: !!root }, 200, h.req,);
});
route("/api/ide/lsp/diagnostics")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const t = lspTarget(h, g, body, { items: [] });
  if (t instanceof Response) return t;
  const [items, why] = await diagnosticsItems(g.sandbox, t.abs);
  return jsonResponse({ ok: !why, items, error: why }, 200, h.req);
});
route("/api/ide/lsp/symbols")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const t = lspTarget(h, g, body, { items: [] });
  if (t instanceof Response) return t;
  const [items, why] = await symbolItems(g.sandbox, t.abs);
  return jsonResponse({ ok: !why, items, error: why }, 200, h.req);
});
route("/api/ide/lsp/goto")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const t = lspTarget(h, g, body, { items: [] });
  if (t instanceof Response) return t;
  const [items, why] = await gotoItems(g.sandbox, String(body["kind"] ?? "definition"), t.abs,
    body["line"] ?? 1, body["col"] ?? 0, str(body["symbol"]),);
  return jsonResponse({ ok: !why, items, error: why }, 200, h.req);
});
route("/api/ide/lsp/hover")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const t = lspTarget(h, g, body, { text: "" });
  if (t instanceof Response) return t;
  const [text, why] = await hoverText(g.sandbox, t.abs, body["line"] ?? 1, body["col"] ?? 0, str(body["symbol"]),);
  return jsonResponse({ ok: Boolean(text), text, error: why }, 200, h.req);
});
route("/api/ide/lsp/rename")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]).trim();
  const newName = str(body["new_name"]).trim();
  if (!rel) return jsonResponse({ ok: false, error: "缺少 path" }, 400, h.req);
  if (!newName) return jsonResponse({ ok: false, error: "缺少 new_name" }, 400, h.req);
  let abs: string;
  try {
    abs = resolvePath(g.sandbox, rel);
  } catch (e) {
    const msg = e instanceof SandboxError ? e.message : (e as Error).message;
    return jsonResponse({ ok: false, error: msg }, 400, h.req);
  }
  const [files, note] = await renamePlan(g.sandbox, abs, body["line"] ?? 1, str(body["symbol"]), newName,);
  if (!files || !files.length) {
    return jsonResponse({ ok: false, error: note, files: [], count: 0 }, 200, h.req);
  }
  const plan = files.map((f) => ({ path: String(f["rel"] ?? ""), lines: changedLines(f) }));
  if (!body["apply"]) {
    return jsonResponse({ ok: true, files: plan, count: files.length, note }, 200, h.req);
  }
  const undoOps: Array<ReturnType<typeof snap>> = [];
  const written: string[] = [];
  try {
    for (const f of files) {
      const target = String(f["path"] ?? "");
      undoOps.push(snap(target));
      // 走 writeText：沿用原文件编码（GB18030 等），不要无条件写成 UTF-8
      writeText(g.sandbox, relPath(g.sandbox, target), String(f["new"] ?? ""));
      written.push(String(f["rel"] ?? ""));
    }
  } catch (e) {
    for (const op of [...undoOps].reverse()) {
      if (op.kind !== "restore") continue;
      try {
        if (op.existed) writeFileSync(op.path, op.data ?? Buffer.alloc(0));
        else if (existsSync(op.path)) rmSync(op.path, { force: true });
      } catch {
        /* ignore */
      }
    }
    return jsonResponse({ ok: false, error: `写入失败：${(e as Error).message}` }, 400, h.req);
  }
  invalidateTree(g.sandbox);
  const token = registerUndo(g.sid, undoOps, "重命名为 " + newName, g.sandbox, { _actor: "ide", _tool: "lsp_rename" });
  return jsonResponse({ ok: true, files: written, count: written.length, token, note }, 200, h.req,);
});
// ---------------------------------------------------------------- LaTeX
route("/api/ide/tex/status")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const [exe, kind] = findEngine(loadConfig());
  return jsonResponse({ ok: true, engine: exe, kind, available: Boolean(exe) }, 200, h.req,);
});
route("/api/ide/tex/build")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]).trim();
  if (!rel) return jsonResponse({ ok: false, error: "缺少 path" }, 400, h.req);
  let abs: string;
  try {
    abs = resolvePath(g.sandbox, rel);
  } catch (e) {
    const msg = e instanceof SandboxError ? e.message : (e as Error).message;
    return jsonResponse({ ok: false, error: msg }, 400, h.req);
  }
  if (!abs.toLowerCase().endsWith(".tex")) {
    return jsonResponse({ ok: false, error: "只能编译 .tex 文件" }, 400, h.req);
  }
  const res = await buildLatex(g.sandbox, relPath(g.sandbox, abs), loadConfig());
  if (res["ok"]) invalidateTree(g.sandbox);
  return jsonResponse(res, 200, h.req);
});
route("/api/ide/tex/clean")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]).trim();
  if (!rel) return jsonResponse({ ok: false, error: "缺少 path" }, 400, h.req);
  let abs: string;
  try {
    abs = resolvePath(g.sandbox, rel);
  } catch (e) {
    const msg = e instanceof SandboxError ? e.message : (e as Error).message;
    return jsonResponse({ ok: false, error: msg }, 400, h.req);
  }
  const removed = cleanLatex(g.sandbox, relPath(g.sandbox, abs));
  invalidateTree(g.sandbox);
  return jsonResponse({ ok: true, removed, count: removed.length }, 200, h.req);
});
route("/api/ide/tex/outline")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const rel = str(body["path"]).trim();
  if (!rel) {
    return jsonResponse({ ok: false, error: "缺少 path", items: [] }, 400, h.req);
  }
  let abs: string;
  try {
    abs = resolvePath(g.sandbox, rel);
  } catch (e) {
    const msg = e instanceof SandboxError ? e.message : (e as Error).message;
    return jsonResponse({ ok: false, error: msg, items: [] }, 400, h.req);
  }
  return jsonResponse({ ok: true, items: outlineLatex(g.sandbox, relPath(g.sandbox, abs)) }, 200, h.req,);
});
// ---------------------------------------------------------------- 终端
function termSandbox(sid: string): { box: string } | Response {
  const s = findSession(loadSessions(false), sid);
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 400);
  const box = cleanSandbox((s as unknown as Dict)["sandbox"]);
  let ok = false;
  try {
    ok = Boolean(box) && statSync(box).isDirectory();
  } catch {
    ok = false;
  }
  if (!ok) {
    return jsonResponse({ ok: false, error: "请先在输入框上方选择沙箱目录" }, 400);
  }
  return { box };
}
function clampInt(v: unknown, fallback: number, lo: number, hi: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}
/** 终端必须属于当前会话，避免拿 A 会话的 tid 操作 B 会话的终端。 */
function termOwned(tid: unknown, sid: unknown) {
  const t = getTerminal(str(tid));
  if (!t || !str(sid) || t.sid !== str(sid)) return null;
  return t;
}
route("/api/ide/term/start")(async (h) => {
  const body = await h.body();
  const sid = str(body["session_id"]);
  const sb = termSandbox(sid);
  if (sb instanceof Response) return sb;
  const oldTid = str(body["tid"]);
  if (oldTid && !termOwned(oldTid, sid)) {
    return jsonResponse({ ok: false, error: "终端已关闭或不属于当前会话" }, 404, h.req);
  }
  if (oldTid) dropTerminal(oldTid);
  try {
    const t = startTerminal(sid, sb.box, {
      cols: clampInt(body["cols"], 120, 20, 500), rows: clampInt(body["rows"], 30, 5, 200), force: Boolean(body["force"]),
      fresh: Boolean(body["new"]) || Boolean(oldTid),
    });
    return jsonResponse({ ok: true, ...t.snapshot(0) }, 200, h.req);
  } catch (e) {
    if (e instanceof TerminalError) {
      return jsonResponse({ ok: false, error: e.message }, 400, h.req);
    }
    return jsonResponse(
      { ok: false, error: `终端启动失败：${(e as Error).message}` }, 500, h.req,
    );
  }
});
route("/api/ide/term/input")(async (h) => {
  const body = await h.body();
  const t = termOwned(body["tid"], body["session_id"]);
  if (!t) return jsonResponse({ ok: false, error: "终端已关闭或不属于当前会话" }, 404, h.req);
  const data = str(body["data"]);
  return jsonResponse({ ok: data ? t.write(data) : true }, 200, h.req);
});
route("/api/ide/term/resize")(async (h) => {
  const body = await h.body();
  const t = termOwned(body["tid"], body["session_id"]);
  if (!t) return jsonResponse({ ok: false, error: "终端已关闭或不属于当前会话" }, 404, h.req);
  return jsonResponse({
    ok: t.resize(clampInt(body["cols"], 120, 20, 500), clampInt(body["rows"], 30, 5, 200)),
  }, 200, h.req);
});
route("/api/ide/term/interrupt")(async (h) => {
  const body = await h.body();
  const t = termOwned(body["tid"], body["session_id"]);
  if (!t) return jsonResponse({ ok: false, error: "终端已关闭或不属于当前会话" }, 404, h.req);
  return jsonResponse({ ok: t.interrupt() }, 200, h.req);
});
route("/api/ide/term/clear")(async (h) => {
  const body = await h.body();
  const t = termOwned(body["tid"], body["session_id"]);
  if (!t) return jsonResponse({ ok: false, error: "终端已关闭或不属于当前会话" }, 404, h.req);
  return jsonResponse({ ok: t.clear() }, 200, h.req);
});
route("/api/ide/term/kill")(async (h) => {
  const body = await h.body();
  if (!termOwned(body["tid"], body["session_id"])) {
    return jsonResponse({ ok: false, error: "终端已关闭或不属于当前会话" }, 404, h.req);
  }
  return jsonResponse({ ok: dropTerminal(body["tid"]) }, 200, h.req);
});
function takeSub(sub: TerminalSub, timeoutMs: number): Promise<string | null | "timeout"> {
  if (sub.items.length) return Promise.resolve(sub.items.shift() ?? null);
  return new Promise((resolve) => {
    const finish = (value: string | null | "timeout"): void => {
      clearTimeout(timer);
      sub.wake = null;
      resolve(value);
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    sub.wake = () => {
      const item = sub.items.length ? (sub.items.shift() ?? null) : "timeout";
      finish(item);
    };
  });
}
route("/api/ide/term/stream", ["GET"])(async (h) => {
  const t = termOwned(h.url.searchParams.get("tid") ?? "", h.url.searchParams.get("session_id") ?? "");
  if (!t) return jsonResponse({ ok: false, error: "终端已关闭或不属于当前会话" }, 404, h.req);
  const rawOff = Number.parseInt(h.url.searchParams.get("off") ?? "0", 10);
  let off = Number.isFinite(rawOff) ? rawOff : 0;
  const sub = t.subscribe();
  const enc = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: Dict): void => {
        if (closed) return;
        controller.enqueue(enc.encode("data: " + JSON.stringify(obj) + "\n\n"));
      };
      try {
        let snap = t.snapshot(off);
        send({
          type: "init", text: snap.text, off: snap.off, alive: snap.alive, cwd: snap.cwd, reset: snap.truncated,
        });
        if (!snap.alive) {
          send({ type: "exit" });
          closed = true;
          controller.close();
          return;
        }
        for (;;) {
          if (closed) break;
          const chunk = await takeSub(sub, 15_000);
          if (closed) break;
          if (chunk === "timeout") {
            controller.enqueue(enc.encode(": ping\n\n"));
            continue;
          }
          if (chunk === null) {
            send({ type: "exit" });
            break;
          }
          snap = t.snapshot(snap.off);
          send({
            type: "out", text: snap.text, off: snap.off, cwd: snap.cwd, reset: snap.truncated,
          });
          if (!snap.alive) {
            send({ type: "exit" });
            break;
          }
        }
      } catch {
        /* 客户端断开：终端照跑 */
      } finally {
        t.unsubscribe(sub);
        try {
          controller.close();
        } catch {
          /* ignore */
        }
      }
    }, cancel() {
      closed = true;
      t.unsubscribe(sub);
      try { sub.wake?.(); } catch { /* 唤醒挂起的 takeSub，尽快退出循环 */ }
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no",
      "Connection": "close",
    },
  });
});
// ---------------------------------------------------------------- 网页预览
route("/api/ide/preview/start")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const target = str(body["url"]).trim();
  if (target) {
    try {
      const base = await startDevPreview(target, g.sid);
      return jsonResponse({ ok: true, base, url: base, mode: "dev", target }, 200, h.req,);
    } catch (e) {
      if (e instanceof PreviewTargetError) {
        return jsonResponse({ ok: false, error: e.message }, 400, h.req);
      }
      return jsonResponse(
        { ok: false, error: `预览代理启动失败：${(e as Error).message}` }, 500, h.req,
      );
    }
  }
  let rel = str(body["path"]).trim();
  if (rel) {
    try {
      rel = previewRel(g.sandbox, rel);
    } catch (e) {
      return jsonResponse({ ok: false, error: (e as Error).message }, 400, h.req);
    }
  }
  try {
    const base = startPreview(g.sandbox, g.sid);
    const url = rel ? base + quoteRel(rel) : base;
    return jsonResponse({ ok: true, base, url, mode: "static" }, 200, h.req);
  } catch (e) {
    return jsonResponse(
      { ok: false, error: `预览服务启动失败：${(e as Error).message}` }, 500, h.req,
    );
  }
});
route("/api/ide/preview/stop")(async (h) => {
  const body = await h.body();
  stopPreview(str(body["session_id"]));
  return jsonResponse({ ok: true }, 200, h.req);
});
// ---------------------------------------------------------------- 内联编辑
const INLINE_SYSTEM = ["你是代码编辑器里的「内联改写」助手。用户会给你：文件路径、语言、", "选中的代码、选区前后的上下文、以及一句修改要求。", "硬性规则：",
  "1. 只输出**替换选中内容后的代码**，不要解释、不要客套、不要 Markdown 代码围栏。", "2. 不要重复选区之外的内容（上下文只用于理解，不要回写）。", "3. 保持原有的缩进风格、命名风格与语言习惯；能少改就少改。",
  "4. 如果要求无法完成或选区本身有语法错误，输出一行：// ERROR: 原因（不要输出半成品代码）。",
].join("\n");
route("/api/ide/inline_edit")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const instruction = str(body["instruction"]).trim();
  const sel = str(body["selection"]);
  if (!instruction) return jsonResponse({ ok: false, error: "缺少修改要求" }, 400, h.req);
  if (!sel.trim()) return jsonResponse({ ok: false, error: "先选中要改的代码" }, 400, h.req);
  const rel = str(body["path"]);
  const lang = str(body["language"]) || "text";
  const before = str(body["before"]).slice(-4000);
  const after = str(body["after"]).slice(0, 2000);
  const [apiKey, apiUrl, apiModel] = getApiConf("chat");
  if (!apiKey) return jsonResponse({ ok: false, error: "未配置聊天接口密钥" }, 400, h.req);
  const userText = `文件：${rel || "（未命名）"}\n语言：${lang}\n\n`
    + `【选区前的上下文】\n${before}\n\n【选中的代码（要被替换）】\n${sel}\n\n`
    + `【选区后的上下文】\n${after}\n\n修改要求：${instruction}`;
  let raw = "";
  try {
    raw = await quickChat({
      apiKey, apiUrl, apiModel, messages: [{ role: "system", content: INLINE_SYSTEM }, { role: "user", content: userText },
      ], maxTokens: 1500, source: "ide-inline", timeoutSec: 60, tries: 1, useCache: false, temperature: 0.2,
    });
  } catch (e) {
    return jsonResponse(
      { ok: false, error: `调用模型失败：${String((e as Error).message).slice(0, 200)}` },
      502, h.req,);
  }
  const text = stripFence(raw);
  if (text.startsWith("// ERROR:")) {
    return jsonResponse(
      { ok: false, error: text.slice("// ERROR:".length).trim().slice(0, 400) }, 200, h.req,
    );
  }
  if (!text.trim()) return jsonResponse({ ok: false, error: "模型没有返回内容" }, 200, h.req);
  return jsonResponse({ ok: true, text: text.slice(0, 20000) }, 200, h.req);
});
// ---------------------------------------------------------------- Markdown / HTML → PDF
route("/api/ide/export_pdf")(async (h) => {
  const body = await h.body();
  const g = guard(body);
  if (g instanceof Response) return g;
  const html = str(body["html"]);
  if (!html.trim()) return jsonResponse({ ok: false, error: "没有可导出的内容" }, 400, h.req);
  const name = (str(body["name"]) || "preview.md").trim().replace(/\\/g, "/");
  let srcAbs: string;
  try {
    srcAbs = resolvePath(g.sandbox, name);
  } catch (e) {
    const msg = e instanceof SandboxError ? e.message : (e as Error).message;
    return jsonResponse({ ok: false, error: msg }, 400, h.req);
  }
  const exe = edgePath();
  if (!exe) {
    return jsonResponse({ ok: false, error: "找不到 Edge / Chrome，无法生成 PDF" }, 400, h.req);
  }
  const stem = basename(srcAbs, extname(srcAbs)) || "preview";
  const outAbs = join(dirname(srcAbs), stem + ".pdf");
  const tmp = mkdtempSync(join(tmpdir(), "gm_pdf_"));
  const tmpHtml = join(tmp, "page.html");
  try {
    writeFileSync(tmpHtml, html, "utf8");
    const r = await runProcess(exe, ["--headless=new", "--disable-gpu", "--no-pdf-header-footer",
      "--print-to-pdf=" + outAbs,
      "file:///" + tmpHtml.replace(/\\/g, "/"),
    ], { timeoutMs: 90_000, maxBytes: 4 * 1024 * 1024, killTree: true });
    if (r.timedOut) {
      return jsonResponse({ ok: false, error: "PDF 生成超时（90 秒）" }, 500, h.req);
    }
    if (!existsSync(outAbs)) {
      const msg = r.stderr.toString("utf8").trim().slice(0, 300);
      return jsonResponse(
        { ok: false, error: `PDF 生成失败：${msg || r.error || "浏览器没有输出文件"}` }, 500, h.req,
      );
    }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  invalidateTree(g.sandbox);
  return jsonResponse({
    ok: true, path: relPath(g.sandbox, outAbs), size: statSync(outAbs).size,
  }, 200, h.req);
});
