/** 配置保存：对齐 app/api/misc.py 的 /api/config（内部走设置中心）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { savePatch } from "../domain/settings.ts";
import { afterConfigSave } from "../domain/reminderSync.ts";

route("/api/config")(async (h) => {
  const incoming = await h.body();
  const res = await savePatch(incoming, "api/config");
  if (!res.ok) {
    const msg = res.errors
      .filter(Boolean)
      .map((e) => `${e.key || "配置"}：${e.message}`)
      .join("；");
    return jsonResponse(
      { ok: false, error: msg || "配置校验失败", errors: res.errors },
      400,
      h.req,
    );
  }
  afterConfigSave(res.changed);
  return jsonResponse(
    { ok: true, history_id: res.history_id, changed: res.changed },
    200,
    h.req,
  );
});
