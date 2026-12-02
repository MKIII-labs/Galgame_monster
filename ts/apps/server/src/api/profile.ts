/** 用户画像保存：对齐 app/api/misc.py 的 /api/profile。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { cleanRules, loadProfile, saveProfile } from "../domain/profile.ts";

const COPY_KEYS = ["manual", "auto", "auto_learn_enabled", "learning_prompt_custom"];

route("/api/profile")(async (h) => {
  const incoming = await h.body();
  const profile = loadProfile();
  for (const k of COPY_KEYS) {
    if (k in incoming) profile[k] = incoming[k];
  }
  if ("rules" in incoming) profile["rules"] = cleanRules(incoming["rules"]);
  saveProfile(profile);
  return jsonResponse({ ok: true, rules: profile["rules"] ?? [] }, 200, h.req);
});
