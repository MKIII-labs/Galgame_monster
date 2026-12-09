/** 诊断包导出：版本 / 环境 / 计数 + 最近日志（脱敏）+ 前端流式观测。 */
import { SECURITY_HEADERS } from "../http.ts";
import { route } from "../router.ts";
import { buildDiagnostics } from "../domain/diagnostics.ts";

route("/api/diagnostics/export")(async (h) => {
  // 前端会把 window.__gmStreamObs 一并提交；没有 body（旧客户端 / 集成脚本）也能正常导出。
  let streamObs: unknown = null;
  try {
    const body = await h.body();
    streamObs = body["stream_obs"] ?? null;
  } catch {
    streamObs = null;
  }
  const { name, bytes } = buildDiagnostics(streamObs);
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${name}"`,
      ...SECURITY_HEADERS,
    },
  });
});
