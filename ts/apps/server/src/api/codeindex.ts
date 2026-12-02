/**
 * 代码库索引 API：状态 / 重建 / 结构化检索（IDE 与 CLI 共用）。
 * 对齐 app/api/codeindex.py；向量模型可用时走向量 + 关键词混合检索。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { cleanSandbox } from "../domain/agent.ts";
import {
  limitsInfo, reindex, sandboxRoot, searchItemsAsync, statusFor,
} from "../domain/codeindex.ts";
import { modelReady } from "../domain/embed.ts";
import { findSession, loadSessions } from "../domain/sessions.ts";

type Dict = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function intOf(v: unknown, fb: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fb;
}

function sessionSandbox(body: Dict): { sandbox: string } | Response {
  const s = findSession(loadSessions(false), str(body["session_id"]));
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404);
  return { sandbox: cleanSandbox((s as unknown as Dict)["sandbox"]) };
}

route("/api/codeindex/status")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const root = sandboxRoot(g.sandbox);
  const st = { ...statusFor(root) };
  st["ok"] = true;
  st["model_ready"] = modelReady();
  st["limits"] = limitsInfo();
  return jsonResponse(st, 200, h.req);
});

route("/api/codeindex/reindex")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const root = sandboxRoot(g.sandbox);
  const st = { ...reindex(root, body["background"] !== false) };
  st["ok"] = true;
  return jsonResponse(st, 200, h.req);
});

route("/api/codeindex/search")(async (h) => {
  const body = await h.body();
  const g = sessionSandbox(body);
  if (g instanceof Response) return g;
  const q = str(body["query"]).trim();
  if (!q) return jsonResponse({ ok: false, error: "缺少 query" }, 400, h.req);
  const limit = Math.max(1, Math.min(intOf(body["limit"], 20), 50));
  const res = await searchItemsAsync(g.sandbox, q, { limit });
  res["ok"] = !res["error"];
  return jsonResponse(res, 200, h.req);
});
