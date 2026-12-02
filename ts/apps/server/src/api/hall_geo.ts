/**
 * 功能大厅：图寻 API（自注册）。
 * 对齐 app/api/hall.py 的 geo 五条路由：new / guess / ai / analyze / reveal。
 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  aiBegin, aiCapability, aiCatalog, aiEnd, aiLocateRound, geoDescribe, newRound,
  publicRound, putGuess, reveal,
} from "../domain/geo.ts";

type Dict = Record<string, unknown>;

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

route("/api/hall/geo/new")(async (h) => {
  const body = await h.body();
  const count = toInt(body["ai_count"] ?? 2, 2);
  // ai_off：按人关闭的 AI 名单；没传时仍按 ai_count 取前 N 位
  const rawOff = body["ai_off"];
  const aiOff = Array.isArray(rawOff) ? rawOff : null;
  try {
    const round = await newRound(count, null, aiOff);
    const payload = publicRound(round);
    payload["ai_vision"] = aiCapability();
    payload["ai_roster"] = aiCatalog();
    return jsonResponse({ ok: true, round: payload }, 200, h.req);
  } catch (e) {
    return fail(errOf(e), 502, h.req);
  }
});

route("/api/hall/geo/guess")(async (h) => {
  const body = await h.body();
  const [guess, err] = putGuess(
    body["round_id"], body["player_id"], body["lat"], body["lng"], "human",
  );
  if (err) return fail(err, 400, h.req);
  return jsonResponse({ ok: true, guess }, 200, h.req);
});

route("/api/hall/geo/ai")(async (h) => {
  const body = await h.body();
  const rid = body["round_id"];
  const pid = body["player_id"];
  const [ctx, err] = aiBegin(rid, pid);
  if (err || !ctx) return fail(err || "对局状态异常", 400, h.req);
  if (ctx["guess"]) {
    return jsonResponse({ ok: true, guess: ctx["guess"], reused: true }, 200, h.req);
  }
  let loc: Dict;
  try {
    loc = await aiLocateRound(rid, String(ctx["style"] ?? ""), String(ctx["template"] ?? ""));
  } finally {
    aiEnd(rid, pid);
  }
  const [guess, err2] = putGuess(
    rid, pid, loc["lat"], loc["lng"], String(loc["mode"] ?? ""),
    String(loc["note"] ?? ""), Array.isArray(loc["reason"]) ? loc["reason"] : [],
  );
  if (err2) return fail(err2, 400, h.req);
  return jsonResponse({ ok: true, guess }, 200, h.req);
});

route("/api/hall/geo/analyze")(async (h) => {
  const body = await h.body();
  const [out, err] = await geoDescribe(body["round_id"]);
  if (err || !out) return fail(err || "识图失败", 400, h.req);
  return jsonResponse({ ok: true, ...out }, 200, h.req);
});

route("/api/hall/geo/reveal")(async (h) => {
  const body = await h.body();
  const [result, err] = reveal(body["round_id"]);
  if (err) return fail(err, 400, h.req);
  return jsonResponse({ ok: true, result }, 200, h.req);
});
