/** 轨迹 API：只读查看模型视角的事件账本（对齐 app/api/trajectory.py）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { loadSessions } from "../domain/sessions.ts";
import {
  build, cellDetail, exportHtml, exportTrajectory, revision, safeSid, search,
  toolDetail, turnIndex, unfinishedTurns,
} from "../domain/trajectory.ts";

type Dict = Record<string, unknown>;

function intOr(v: unknown, fallback: number): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

function sidOf(body: Dict): string {
  const sid = String(body["session_id"] ?? body["sid"] ?? "").trim();
  if (sid) return sid;
  try {
    return String(loadSessions(false)["current"] ?? "");
  } catch {
    return "";
  }
}

function needSid(h: { req: Request }, body: Dict): [string, Response | null] {
  const sid = sidOf(body);
  if (!sid) return ["", jsonResponse({ ok: false, error: "缺少会话 id" }, 400, h.req)];
  return [sid, null];
}

route("/api/trajectory")(async (h) => {
  const body = await h.body();
  const [sid, err] = needSid(h, body);
  if (err) return err;
  const turn = intOr(body["turn"], 0);
  const before = turn > 0 ? turn + 1 : (body["before"] ?? null);
  const view = build(sid, before, Math.max(0, Math.min(intOr(body["limit"], 8), 200)));
  if (turn > 0) view["focus_turn"] = turn;
  return jsonResponse({ ok: true, view, rev: revision(sid) }, 200, h.req);
});

route("/api/trajectory/turns")(async (h) => {
  const body = await h.body();
  const [sid, err] = needSid(h, body);
  if (err) return err;
  const res = turnIndex(
    sid, body["before"] ?? null,
    Math.max(1, Math.min(intOr(body["limit"], 500), 2000)),
  );
  res["ok"] = true;
  res["rev"] = revision(sid);
  res["unfinished"] = unfinishedTurns(sid);
  return jsonResponse(res, 200, h.req);
});

route("/api/trajectory/search")(async (h) => {
  const body = await h.body();
  const [sid, err] = needSid(h, body);
  if (err) return err;
  const res = search(
    sid,
    String(body["q"] ?? ""),
    body["kinds"] ?? null,
    String(body["tool"] ?? ""),
    Boolean(body["errors"]),
    Boolean(body["writes"]),
    Boolean(body["subagent"]),
    Math.max(1, Math.min(intOr(body["limit"], 50), 200)),
    Math.max(0, intOr(body["offset"], 0)),
  );
  res["rev"] = revision(sid);
  return jsonResponse(res, 200, h.req);
});

route("/api/trajectory/cell")(async (h) => {
  const body = await h.body();
  const [sid, err] = needSid(h, body);
  if (err) return err;
  try {
    const res = cellDetail(
      sid,
      body["refs"] ?? {},
      String(body["kind"] ?? ""),
      body["seg"] ?? null,
      body["schema_ref"] ?? 0,
      String(body["tool_name"] ?? ""),
      String(body["trace_id"] ?? ""),
      String(body["record_id"] ?? ""),
    );
    return jsonResponse(res, 200, h.req);
  } catch (e) {
    return jsonResponse({ ok: false, error: (e as Error).message }, 500, h.req);
  }
});

route("/api/trajectory/rev")(async (h) => {
  const body = await h.body();
  const [sid, err] = needSid(h, body);
  if (err) return err;
  return jsonResponse({ ok: true, rev: revision(sid) }, 200, h.req);
});

route("/api/trajectory/tool")(async (h) => {
  const body = await h.body();
  const [sid, err] = needSid(h, body);
  if (err) return err;
  const res = toolDetail(sid, String(body["trace_id"] ?? ""), String(body["call_id"] ?? ""));
  return jsonResponse(res, res["ok"] ? 200 : 404, h.req);
});

route("/api/trajectory/export")(async (h) => {
  const body = await h.body();
  const [sid, err] = needSid(h, body);
  if (err) return err;
  const fmt = String(body["format"] ?? "json").toLowerCase();
  // exportHtml 内部会 normalize sid；这里保持一致
  if (fmt === "html") return jsonResponse({ ok: true, html: exportHtml(safeSid(sid)) }, 200, h.req);
  return jsonResponse({ ok: true, data: exportTrajectory(sid) }, 200, h.req);
});
