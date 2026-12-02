/** 工作流 API（对齐 app/api/workflow.py）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  createWorkflow, deleteWorkflow, EVENT_NAMES, getWorkflow, listRuns,
  listWorkflows, runWorkflow, setEnabled, TEMPLATES, updateWorkflow,
} from "../domain/workflow.ts";
import * as orchestrator from "../domain/orchestrator.ts";

type Dict = Record<string, unknown>;

function bad(h: { req: Request }, msg: string, code = 400) {
  return jsonResponse({ ok: false, error: msg }, code, h.req);
}

route("/api/work/workflows")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "list").trim();

  if (op === "list") {
    return jsonResponse({
      ok: true,
      workflows: listWorkflows(),
      templates: TEMPLATES,
      runs: listRuns("", 10),
      events: [...EVENT_NAMES],
    }, 200, h.req);
  }

  if (op === "get") {
    const wf = getWorkflow(body["id"]);
    if (!wf) return jsonResponse({ ok: false, error: "找不到工作流" }, 200, h.req);
    return jsonResponse({ ok: true, workflow: wf }, 200, h.req);
  }

  if (op === "create") {
    try {
      const wf = createWorkflow({
        name: body["name"],
        trigger_type: body["trigger_type"] || "manual",
        trigger_at: body["trigger_at"] || "",
        trigger_weekdays: body["trigger_weekdays"] || "",
        trigger_event: body["trigger_event"] || "",
        actions: body["actions"] ?? [],
        enabled: body["enabled"] === undefined ? true : Boolean(body["enabled"]),
      });
      return jsonResponse({ ok: true, workflow: wf }, 200, h.req);
    } catch (e) {
      return bad(h, (e as Error).message);
    }
  }

  if (op === "update") {
    const wid = String(body["id"] ?? "").trim();
    if (!wid) return bad(h, "缺少 id");
    const fields: Dict = {};
    for (const [k, v] of Object.entries(body)) {
      if (k !== "op" && k !== "id") fields[k] = v;
    }
    try {
      const wf = updateWorkflow(wid, fields);
      if (!wf) return jsonResponse({ ok: false, error: "找不到工作流" }, 200, h.req);
      return jsonResponse({ ok: true, workflow: wf }, 200, h.req);
    } catch (e) {
      return bad(h, (e as Error).message);
    }
  }

  if (op === "delete") {
    return jsonResponse({ ok: deleteWorkflow(body["id"]) }, 200, h.req);
  }

  if (op === "toggle") {
    const wf = setEnabled(body["id"], Boolean(body["enabled"]));
    return jsonResponse({ ok: Boolean(wf), workflow: wf }, 200, h.req);
  }

  if (op === "run") {
    const rid = runWorkflow(body["id"]);
    return jsonResponse({ ok: Boolean(rid), run_id: rid }, 200, h.req);
  }

  if (op === "runs") {
    return jsonResponse({
      ok: true, runs: listRuns(String(body["id"] ?? ""), body["limit"] ?? 20),
    }, 200, h.req);
  }

  return bad(h, `未知操作：${op}`);
});

// ---------------- 编排层（对齐 app/orchestrator.py 的 4 个 REST 适配） ----------------

route("/api/workflow/status")(async (h) => {
  const body = await h.body();
  const wf = orchestrator.load(body["id"] ?? body["workflow_id"]);
  if (!wf) return jsonResponse({ ok: false, error: "not found" }, 404, h.req);
  return jsonResponse({ ok: true, workflow: wf }, 200, h.req);
});

route("/api/workflow/pause")(async (h) => {
  const body = await h.body();
  return jsonResponse({ ok: Boolean(orchestrator.pause(body["id"])) }, 200, h.req);
});

route("/api/workflow/cancel")(async (h) => {
  const body = await h.body();
  return jsonResponse({ ok: Boolean(orchestrator.cancel(body["id"])) }, 200, h.req);
});

route("/api/workflow/resume")(async (h) => {
  const body = await h.body();
  const wf = orchestrator.load(body["id"]);
  if (!wf) return jsonResponse({ ok: false, error: "not found" }, 404, h.req);
  return jsonResponse({
    ok: true, need_turn: true, id: wf["id"], status: wf["status"],
  }, 200, h.req);
});
