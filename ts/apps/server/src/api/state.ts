/** /api/state：GET，对齐 app/httpd.py 的 GET 分支（misc._api_state）。 */
import { jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import { loadConfig } from "../domain/config.ts";
import { buildState } from "../domain/state.ts";

route("/api/state", ["GET"])((h) => {
  return jsonResponse(buildState(loadConfig()), 200, h.req);
});
