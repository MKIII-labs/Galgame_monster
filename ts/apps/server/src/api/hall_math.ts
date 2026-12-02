/**
 * 功能大厅：数学竞技场 API（自注册）。
 * 对齐 app/api/hall.py 的 math 九条路由：new / abilities / answer / finish /
 * paper/meta / paper/new / paper/grade / proofs / proof/grade。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { MathError, abilityMeta } from "../domain/mathCore.ts";
import {
  answer, finish, gradePaper, gradeProof, newPaper, newRound, paperMeta, proofMeta,
  publicRound,
} from "../domain/mathArena.ts";

function fail(msg: string, code = 400, req?: Request): Response {
  return jsonResponse({ ok: false, error: msg }, code, req);
}

function errOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function toInt(v: unknown, def: number): number {
  if (v === null || v === undefined || v === "") return def;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : def;
}

function seedOf(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

route("/api/hall/math/new")(async (h) => {
  const body = await h.body();
  const level = toInt(body["level"] ?? 3, 3);
  try {
    const round = newRound(level, 3, null, body["subjects"] ?? null, body["courses"] ?? null);
    return jsonResponse({ ok: true, round: publicRound(round) }, 200, h.req);
  } catch (e) {
    return fail(errOf(e), 502, h.req);
  }
});

route("/api/hall/math/abilities")(async (h) => {
  return jsonResponse({ ok: true, ...abilityMeta() }, 200, h.req);
});

route("/api/hall/math/answer")(async (h) => {
  const body = await h.body();
  try {
    const out = answer(
      String(body["round_id"] ?? ""), String(body["qid"] ?? ""),
      body["value"], body["elapsed_ms"],
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof MathError) return fail(e.message, 400, h.req);
    throw e;
  }
});

route("/api/hall/math/finish")(async (h) => {
  const body = await h.body();
  try {
    const out = finish(String(body["round_id"] ?? ""));
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof MathError) return fail(e.message, 400, h.req);
    throw e;
  }
});

route("/api/hall/math/paper/meta")(async (h) => {
  return jsonResponse({ ok: true, ...paperMeta() }, 200, h.req);
});

route("/api/hall/math/paper/new")(async (h) => {
  const body = await h.body();
  try {
    const out = newPaper(
      body["course"], body["count"] ?? 15, body["duration"] ?? 90,
      body["level"] ?? 3, body["skill"] ?? "", seedOf(body["seed"]),
    );
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof MathError) return fail(e.message, 400, h.req);
    return fail(`生成试卷失败：${errOf(e)}`, 500, h.req);
  }
});

route("/api/hall/math/paper/grade")(async (h) => {
  const body = await h.body();
  try {
    const out = gradePaper(body["paper_id"], body["answers"] ?? null, body["time_ms"] ?? 0);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof MathError) return fail(e.message, 400, h.req);
    throw e;
  }
});

route("/api/hall/math/proofs")(async (h) => {
  const body = await h.body();
  return jsonResponse({ ok: true, ...proofMeta(body["course"]) }, 200, h.req);
});

route("/api/hall/math/proof/grade")(async (h) => {
  const body = await h.body();
  try {
    const out = await gradeProof(body["proof_id"], body["text"]);
    return jsonResponse({ ok: true, ...out }, 200, h.req);
  } catch (e) {
    if (e instanceof MathError) return fail(e.message, 400, h.req);
    throw e;
  }
});
