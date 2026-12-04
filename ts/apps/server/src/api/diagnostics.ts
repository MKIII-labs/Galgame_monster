/** 诊断包导出：版本 / 环境 / 计数 + 最近日志（脱敏）。 */
import { SECURITY_HEADERS } from "../http.ts";
import { route } from "../router.ts";
import { buildDiagnostics } from "../domain/diagnostics.ts";

route("/api/diagnostics/export")(() => {
  const { name, bytes } = buildDiagnostics();
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${name}"`,
      ...SECURITY_HEADERS,
    },
  });
});
