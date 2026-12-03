/** 设置中心：对齐 app/api/settings_center.py（current / validate / save / history / diff / rollback）。 */
import legacy from "../../../../packages/shared/src/generated/legacy-static.json";
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { defaultConfig, loadConfig } from "../domain/config.ts";
import {
  HISTORY_LIMIT,
  SETTINGS_VERSION,
  diffVersion,
  historyList,
  rollback,
  savePatch,
  validatePatch,
} from "../domain/settings.ts";
import { afterConfigSave } from "../domain/reminderSync.ts";

route("/api/settings/defaults")((h) => {
  return jsonResponse(
    { ok: true, config: defaultConfig(), profile: { ...legacy.default_profile } },
    200,
    h.req,
  );
});

function errJson(
  h: { req: Request },
  errors: Array<{ key: string; message: string }>,
  code = 400,
) {
  const msg = errors
    .filter(Boolean)
    .map((e) => `${e.key || "配置"}：${e.message}`)
    .join("；");
  return jsonResponse({ ok: false, error: msg || "校验失败", errors: errors || [] }, code, h.req);
}

route("/api/settings")(async (h) => {
  const body = await h.body();
  const op = String(body["op"] ?? "current").trim();

  if (op === "current") {
    const cfg = loadConfig();
    return jsonResponse(
      {
        ok: true,
        config: cfg,
        level: cfg["settings_level"] || "advanced",
        version: SETTINGS_VERSION,
      },
      200,
      h.req,
    );
  }

  if (op === "validate") {
    const errors = validatePatch(body["config"] ?? {});
    return jsonResponse({ ok: !errors.length, errors }, 200, h.req);
  }

  if (op === "save") {
    const res = savePatch(
      body["patch"] ?? body["config"] ?? {},
      String(body["source"] || "settings"),
    );
    if (!res.ok) return errJson(h, res.errors);
    afterConfigSave(res.changed);
    return jsonResponse(
      { ok: true, history_id: res.history_id, changed: res.changed },
      200,
      h.req,
    );
  }

  if (op === "history") {
    return jsonResponse(
      { ok: true, items: historyList(body["limit"] || HISTORY_LIMIT), limit: HISTORY_LIMIT },
      200,
      h.req,
    );
  }

  if (op === "diff") {
    const data = diffVersion(body["id"] ?? "");
    if (!data) return errJson(h, [{ key: "", message: "找不到这个历史版本" }], 404);
    return jsonResponse({ ok: true, diff: data }, 200, h.req);
  }

  if (op === "rollback") {
    const res = rollback(body["id"] ?? "");
    if (!res.ok) return errJson(h, res.errors);
    afterConfigSave(res.changed ?? []);
    return jsonResponse(
      { ok: true, config: res.config ?? {}, changed: res.changed ?? [] },
      200,
      h.req,
    );
  }

  return errJson(h, [{ key: "", message: `未知操作：${op}` }]);
});
