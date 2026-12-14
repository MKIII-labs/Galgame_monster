/** 全量备份接口：对齐 app/api/backup.py（export / preflight / preflight job / restore）。 */
import { randomBytes } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECURITY_HEADERS, jsonResponse } from "../http.ts";
import { route } from "../router.ts";
import {
  backupName,
  buildBackupToFile,
  createLocalBackup,
  inspectBackup,
  localBackupDir,
  preflightJobStatus,
  restoreBackup,
  startPreflightJob,
} from "../domain/backup.ts";

function tmpPath(): string {
  return join(tmpdir(), `gm-bk-${randomBytes(8).toString("hex")}.zip`);
}

function drop(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* ignore */
  }
}

let localBackupRunning = false;

route("/api/backup/local/info")(async (h) => {
  const dir = localBackupDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    return jsonResponse({ ok: false, error: (err as Error).message }, 500, h.req);
  }
  return jsonResponse({ ok: true, dir }, 200, h.req);
});

route("/api/backup/local")(async (h) => {
  if (localBackupRunning) {
    return jsonResponse({ ok: false, error: "正在备份中，请稍候…" }, 409, h.req);
  }
  localBackupRunning = true;
  try {
    const info = await createLocalBackup();
    return jsonResponse({ ok: true, ...info }, 200, h.req);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `本地备份失败：${(err as Error).message}` },
      500,
      h.req,
    );
  } finally {
    localBackupRunning = false;
  }
});

route("/api/backup/open-dir")(async (h) => {
  const dir = localBackupDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `创建备份目录失败：${(err as Error).message}` },
      500,
      h.req,
    );
  }
  if (process.platform !== "win32") {
    return jsonResponse({ ok: false, error: "当前系统不支持打开文件夹" }, 500, h.req);
  }
  try {
    Bun.spawn({ cmd: ["explorer.exe", dir], stdout: "ignore", stderr: "ignore" });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: `打开文件夹失败：${(err as Error).message}` },
      500,
      h.req,
    );
  }
  return jsonResponse({ ok: true, path: dir }, 200, h.req);
});

route("/api/backup/export")(async () => {
  const path = tmpPath();
  try {
    // 流式打包到临时文件，再按块发给前端：大备份不再全量进内存
    const { name } = await buildBackupToFile(path);
    const reader = Bun.file(path).stream().getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            ctrl.close();
            drop(path);
            return;
          }
          ctrl.enqueue(value);
        } catch (err) {
          try {
            ctrl.error(err);
          } catch {
            /* 流可能已取消 */
          }
          drop(path);
        }
      },
      cancel() {
        drop(path);
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${name}"`,
        ...SECURITY_HEADERS,
      },
    });
  } catch (err) {
    drop(path);
    console.log(`[备份] 导出失败：${(err as Error).message}`);
    return new Response(new Uint8Array(0), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${backupName()}"`,
        ...SECURITY_HEADERS,
      },
    });
  }
});

route("/api/backup/preflight")(async (h) => {
  const raw = await h.bodyBytes();
  try {
    const info = inspectBackup(raw);
    return jsonResponse({ ok: true, ...info }, 200, h.req);
  } catch (err) {
    return jsonResponse({ ok: false, error: (err as Error).message }, 400, h.req);
  }
});

route("/api/backup/preflight/job")(async (h) => {
  const raw = await h.bodyBytes();
  const path = tmpPath();
  try {
    writeFileSync(path, raw);
  } catch (err) {
    drop(path);
    return jsonResponse({ ok: false, error: `上传失败：${(err as Error).message}` }, 400, h.req);
  }
  if (!raw.length) {
    drop(path);
    return jsonResponse({ ok: false, error: "没有收到备份文件" }, 400, h.req);
  }
  const jid = startPreflightJob(path);
  return jsonResponse({ ok: true, id: jid, bytes: raw.length }, 200, h.req);
});

route("/api/backup/preflight/status")(async (h) => {
  const body = await h.body();
  const st = preflightJobStatus(String(body["id"] ?? ""));
  if (!st) {
    return jsonResponse({ ok: false, error: "预检任务不存在或已过期" }, 404, h.req);
  }
  st["ok"] = true;
  return jsonResponse(st, 200, h.req);
});

route("/api/backup/restore")(async (h) => {
  if (h.header("X-Backup-Confirm").toLowerCase() !== "yes") {
    return jsonResponse({ ok: false, error: "缺少确认标记" }, 400, h.req);
  }
  const raw = await h.bodyBytes();
  if (!raw.length) {
    return jsonResponse({ ok: false, error: "没有收到备份文件" }, 400, h.req);
  }
  const path = tmpPath();
  try {
    writeFileSync(path, raw);
    return jsonResponse(restoreBackup(path), 200, h.req);
  } catch (err) {
    return jsonResponse({ ok: false, error: (err as Error).message }, 400, h.req);
  } finally {
    drop(path);
  }
});
