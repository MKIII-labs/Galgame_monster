/**
 * 进程级兜底：未处理的 Promise 拒绝只记录，不应让服务进程退出。
 * 用子进程验证，避免测试进程本身被全局 handler 干扰。
 */
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

test("unhandledRejection 被记录且进程继续运行", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "gm-guards-"));
  const mod = pathToFileURL(resolve(
    import.meta.dir, "../../apps/server/src/domain/runtimeGuards.ts",
  )).href;
  const script = `
    import { installProcessGuards } from ${JSON.stringify(mod)};
    installProcessGuards();
    Promise.reject(new Error("boom-from-test"));
    setTimeout(() => { console.log("ALIVE"); }, 250);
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
    expect(out.text).toContain("ALIVE");
    expect(out.code).toBe(0);
    expect(out.text).toContain("unhandledRejection");
    const log = join(dataDir, "runtime-errors.log");
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, "utf8")).toContain("boom-from-test");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
