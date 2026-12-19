/** 日程接口：对齐 app/api/calendar.py。 */
import { jsonResponse, bad } from "../http.ts";
import { route } from "../router.ts";
import {
  dayStart,
  exportIcs,
  getEvent,
  importIcs,
  listEvents,
  moveOccurrence,
  parseTime,
  purgeExpired,
  updateOccurrence,
} from "../domain/calendar.ts";
import { createAgendaItem, deleteAgendaItem, updateAgendaItem } from "../domain/agendaWrite.ts";

type Dict = Record<string, unknown>;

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
      const out = createAgendaItem({ ...body, type: "event" });
      return jsonResponse({ ok: true, event: out["event"] }, 200, h.req);
    } catch (err) {
      return bad(h, (err as Error).message);
    }
  }

  if (op === "update") {
    const eid = String(body["id"] ?? "").trim();
    if (!eid) return bad(h, "缺少 id");
    const out = updateAgendaItem({ ...body, type: "event" });
    if (!out) return bad(h, "找不到日程", 404);
    return jsonResponse({ ok: true, event: out["event"] }, 200, h.req);
  }

  if (op === "delete") {
    const eid = String(body["id"] ?? "").trim();
    if (!eid) return bad(h, "缺少 id");
    const out = deleteAgendaItem({ ...body, type: "event" });
    return jsonResponse({ ok: Boolean(out["removed"]) }, 200, h.req);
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
