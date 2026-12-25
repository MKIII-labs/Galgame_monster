/**
 * 只读工具隔离子进程：由 runReadToolAsync 拉起，用来跑可能很慢/带模型正则的检索类工具。
 * 父进程负责硬超时与 kill，避免主服务事件循环被同步正则回溯或超大扫描拖死。
 */
import { searchCodeAsync } from "../apps/server/src/domain/agent/files.ts";
import { runReadTool } from "../apps/server/src/domain/agent/runTool.ts";

type Req = {
  sandbox?: unknown;
  name?: string;
  args?: unknown;
  caps?: unknown;
  opts?: { raw?: boolean };
};

let out: { ok: boolean; text?: string; error?: string };
try {
  const raw = await new Response(Bun.stdin.stream()).text();
  const req = (JSON.parse(raw || "{}") ?? {}) as Req;
  const name = String(req.name ?? "");
  if (name === "search_code") {
    let r = await searchCodeAsync(req.sandbox, req.args);
    // 索引缺失/过期时，首次调用只会在本进程排队后台重建；等它在本子进程内完成后重试，
    // 否则每次新 worker 都只会看到「正在后台构建」。超时由父进程统一 kill。
    for (let i = 0; i < 100 && r.text.includes("索引正在后台构建"); i += 1) {
      await new Promise((res) => setTimeout(res, 100));
      r = await searchCodeAsync(req.sandbox, req.args);
    }
    out = { ok: true, text: r.text };
  } else {
    const text = runReadTool(req.sandbox, name, req.args, req.caps ?? {}, req.opts ?? {});
    out = { ok: true, text };
  }
} catch (e) {
  out = { ok: false, error: (e as Error)?.message ?? String(e) };
}
process.stdout.write(JSON.stringify(out));
