/** 用户画像保存：对齐 app/api/misc.py 的 /api/profile。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { cleanRules, loadProfile, saveProfile, PROFILE_COPY_KEYS } from "../domain/profile.ts";

route("/api/profile")(async (h) => {
  const incoming = await h.body();
  const profile = loadProfile();
  for (const k of PROFILE_COPY_KEYS) {
    if (k in incoming) profile[k] = incoming[k];
  }
  if ("rules" in incoming) profile["rules"] = cleanRules(incoming["rules"]);
  saveProfile(profile);
  return jsonResponse({ ok: true, rules: profile["rules"] ?? [] }, 200, h.req);
});
