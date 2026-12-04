/**
 * 使用时长接口：
 *   POST /api/activity/ping    前端心跳 / 活跃状态变化
 *   GET  /api/activity/stats   今日 / 本周 / 本月 / 累计与趋势、分类、明细
 *   GET  /api/activity/export  导出所选范围的原始小时明细（csv / json）
 */
import { jsonResponse, textResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  activityCsv,
  activityExportRows,
  activityStats,
  normalizeCategory,
  normalizeRange,
  recordActivity,
} from "../domain/activity.ts";

route("/api/activity/ping", ["POST"])(async (h) => {
  const body = await h.body();
  const session = String(body["session"] ?? "").trim();
  if (!session) {
    return jsonResponse({ ok: false, error: "missing_session" }, 400, h.req);
  }
  const state = String(body["state"] ?? "active").trim().toLowerCase();
  if (!["active", "idle", "hidden", "blur"].includes(state)) {
    return jsonResponse({ ok: false, error: "bad_state" }, 400, h.req);
  }
  const result = recordActivity({
    session,
    state,
    category: normalizeCategory(body["category"]),
    ts: Number(body["ts"] ?? 0),
    stop_at: Number(body["stop_at"] ?? 0),
    seq: Number(body["seq"] ?? 0),
  });
  return jsonResponse(
    { ok: true, counted: Math.round(result.counted * 10) / 10 },
    200,
    h.req,
  );
});

route("/api/activity/stats", ["GET"])((h) => {
  const range = normalizeRange(h.url.searchParams.get("range"));
  return jsonResponse({ ok: true, ...activityStats(range) }, 200, h.req);
});

route("/api/activity/export", ["GET"])((h) => {
  const range = normalizeRange(h.url.searchParams.get("range"));
  const format = h.url.searchParams.get("format") === "json" ? "json" : "csv";
  const data = activityExportRows(range);
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `activity-${range}-${stamp}.${format}`;
  const body = format === "json"
    ? JSON.stringify({
      range: data.range,
      from: data.from,
      to: data.to,
      generated_at: Date.now(),
      rows: data.rows,
    }, null, 2)
    : activityCsv(data.rows);
  return textResponse(
    body,
    200,
    format === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8",
    { "Content-Disposition": `attachment; filename="${filename}"` },
  );
});
