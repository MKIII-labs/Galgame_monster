/**
 * 轨迹请求头：确认提示词契约版本会随 request/header 落库。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SID = "s_probe_prompt_revision";
const dataDir = mkdtempSync(join(tmpdir(), "gm-traj-header-"));
process.env.GM_DATA_DIR = dataDir;

const dbMod = await import("../../apps/server/src/domain/db.ts");
const prevDb = dbMod.databaseFile();
dbMod.configureDatabase(join(dataDir, "assistant.db"));
const traj = await import("../../apps/server/src/domain/trajectory.ts");

afterAll(() => {
  try {
    dbMod.closeCurrent();
    dbMod.configureDatabase(prevDb);
  } catch {
    /* ignore */
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 上句柄偶尔未释放，残留临时目录不影响结果 */
  }
});

test("request/header 记录提示词版本", () => {
  traj.header(SID, 1, 1, {
    model: "m", provider: "p", system: "system", tools: [], revision: "v-probe",
  });
  const events = traj.iterEvents(SID);
  const ev = events[events.length - 1]!;
  const header = (ev.data["header"] as Record<string, unknown>) ?? {};
  expect(ev.type).toBe("request/header");
  expect(header["revision"]).toBe("v-probe");
  expect(String(header["systemHash"])).toHaveLength(40);
});
