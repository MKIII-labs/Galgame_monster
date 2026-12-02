/** 日程接口：对齐 app/api/calendar.py。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  createEvent,
  dayStart,
  deleteEvent,
  deleteOccurrence,
  exportIcs,
  getEvent,
  importIcs,
  listEvents,
  moveOccurrence,
  parseTime,
  purgeExpired,
  updateEvent,
  updateOccurrence,
} from "../domain/calendar.ts";

type Dict = Record<string, unknown>;

function bad(h: { req: Request }, msg: string, code = 400) {
  return jsonResponse({ ok: false, error: msg }, code, h.req);
}

route("/api/calendar/events")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "range").trim();

  if (op === "range") {
    let start = parseTime(body["start_at"]);
    let end = parseTime(body["end_at"]);
    const now = Date.now() / 1000;
    if (start === null) start = dayStart(now);
    if (end === null) end = start + 7 * 86400;
    if (end <= start) return bad(h, "结束时间必须晚于开始时间");
    return jsonResponse({ ok: true, events: listEvents(start, end) }, 200, h.req);
  }

  if (op === "today") {
    const start = dayStart(Date.now() / 1000);
    return jsonResponse({ ok: true, events: listEvents(start, start + 86400) }, 200, h.req);
  }

  if (op === "get") {
    const ev = getEvent(body["id"]);
    return ev
      ? jsonResponse({ ok: true, event: ev }, 200, h.req)
      : jsonResponse({ ok: false, error: "找不到日程" }, 200, h.req);
  }

  if (op === "create") {
    try {
      const ev = createEvent({
        title: body["title"],
        start_at: body["start_at"],
        end_at: body["end_at"],
        all_day: Boolean(body["all_day"]),
        location: body["location"] ?? "",
        notes: body["notes"] ?? "",
        rrule: body["rrule"] ?? "",
        remind_before: body["remind_before"] ?? 0,
        session_id: body["session_id"] ?? "",
      });
      return jsonResponse({ ok: true, event: ev }, 200, h.req);
    } catch (err) {
      return bad(h, (err as Error).message);
    }
  }

  if (op === "update") {
    const eid = String(body["id"] ?? "").trim();
    if (!eid) return bad(h, "缺少 id");
    const fields: Dict = {};
    for (const [k, v] of Object.entries(body)) {
      if (k !== "op" && k !== "id") fields[k] = v;
    }
    const ev = updateEvent(eid, fields);
    if (!ev) return bad(h, "找不到日程", 404);
    return jsonResponse({ ok: true, event: ev }, 200, h.req);
  }

  if (op === "delete") {
    const eid = String(body["id"] ?? "").trim();
    if (!eid) return bad(h, "缺少 id");
    const occ = body["occurrence_at"];
    if (body["scope"] === "one" && occ) {
      return jsonResponse({ ok: deleteOccurrence(eid, occ) }, 200, h.req);
    }
    return jsonResponse({ ok: deleteEvent(eid) }, 200, h.req);
  }

  if (op === "move_occurrence" || op === "update_occurrence") {
    const eid = String(body["id"] ?? "").trim();
    const occ = body["occurrence_at"];
    if (!eid || !occ) return bad(h, "缺少 id 或 occurrence_at");
    try {
      let ev: Dict | null;
      if (op === "move_occurrence") {
        ev = moveOccurrence(eid, occ, body["start_at"], body["end_at"]);
      } else {
        const fields: Dict = {};
        for (const [k, v] of Object.entries(body)) {
          if (!["op", "id", "occurrence_at", "scope"].includes(k)) fields[k] = v;
        }
        ev = updateOccurrence(eid, occ, fields);
      }
      return ev
        ? jsonResponse({ ok: true, event: ev }, 200, h.req)
        : jsonResponse({ ok: false, error: "找不到日程" }, 200, h.req);
    } catch (err) {
      return bad(h, (err as Error).message);
    }
  }

  if (op === "ics_export") {
    return jsonResponse({ ok: true, ics: exportIcs() }, 200, h.req);
  }

  if (op === "ics_import") {
    const text = body["text"] ?? body["ics"] ?? "";
    if (!String(text ?? "").trim()) return bad(h, "没有可导入的内容");
    return jsonResponse({ ok: true, ...importIcs(text) }, 200, h.req);
  }

  if (op === "cleanup") {
    return jsonResponse({ ok: true, removed: purgeExpired(body["before"]) }, 200, h.req);
  }

  return bad(h, `未知操作：${op}`);
});
