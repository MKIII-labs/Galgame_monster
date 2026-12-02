/** 场景接口：对齐 app/api/work.py 的 /api/scene（get / set）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { findSession, loadSessions, saveSessions } from "../domain/sessions.ts";
import { listScenes, normalizeScene } from "../domain/scenes.ts";

type Dict = Record<string, unknown>;

route("/api/scene")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "get").trim();
  const data = loadSessions();
  const sid = String(body["session_id"] ?? data.current ?? "");
  const s = findSession(data, sid);
  if (!s) return jsonResponse({ ok: false, error: "会话不存在" }, 404, h.req);
  if (op === "get") {
    return jsonResponse(
      {
        ok: true,
        scene: String((s as Dict)["scene"] ?? "") || "general",
        scenes: listScenes(),
      },
      200,
      h.req,
    );
  }
  if (op === "set") {
    const scene = normalizeScene(body["scene"]);
    (s as Dict)["scene"] = scene;
    saveSessions(data);
    return jsonResponse({ ok: true, scene, scenes: listScenes() }, 200, h.req);
  }
  return jsonResponse({ ok: false, error: `未知操作：${op}` }, 400, h.req);
});
