/**
 * 结构化日志：JSONL 落盘、错误计数、持久化失败计数。
 * 用子进程隔离 DATA_DIR，避免模块缓存把日志写进真实 data/。
 */
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

test("logError 写 JSONL 并累计统计", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "gm-logger-"));
  const mod = pathToFileURL(resolve(
    import.meta.dir, "../../apps/server/src/domain/logger.ts",
  )).href;
  const script = `
    import { logError, logStorageFailure, logStats } from ${JSON.stringify(mod)};
    logError("unit.test", "boom", new Error("stack-here"), { sid: "s1", turn: 2 });
    logStorageFailure("undo", new Error("disk full"), { sid: "s1" });
    console.log("STATS " + JSON.stringify(logStats()));
  `;
  try {
    const out = await new Promise<{ code: number | null; text: string }>((done) => {
      const child = spawn(process.execPath, ["-e", script], {
        env: { ...process.env, GM_DATA_DIR: dataDir },
        windowsHide: true,
      });
      let text = "";
      child.stdout.on("data", (b) => { text += String(b); });
      child.stderr.on("data", (b) => { text += String(b); });
      child.on("close", (code) => done({ code, text }));
    });
    expect(out.code).toBe(0);
    expect(out.text).toContain('"errors":2');
    expect(out.text).toContain('"storage_failures":1');

    const log = join(dataDir, "logs", "app.log");
    expect(existsSync(log)).toBe(true);
    const body = readFileSync(log, "utf8");
    expect(body).toContain('"code":"unit.test"');
    expect(body).toContain("stack-here");
    expect(body).toContain("disk full");
    expect(body).toContain('"sid":"s1"');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
