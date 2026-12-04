/**
 * 轨迹事件闭环：审批 / 提问落库，未闭合轮次可被识别，turn/end 后消失。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SID_OPEN = "s_unfinished_probe";
const SID_EVENTS = "s_traj_events_probe";
const dataDir = mkdtempSync(join(tmpdir(), "gm-traj-unfinished-"));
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

test("未闭合轮次能被识别，turn/end 后消失", () => {
  const turn = traj.newTurn(SID_OPEN);
  traj.stepStart(SID_OPEN, turn, 1);

  const open = traj.unfinishedTurns(SID_OPEN);
  expect(open.map((x) => x.turn)).toEqual([turn]);

  traj.turnEnd(SID_OPEN, turn, "completed");
  expect(traj.unfinishedTurns(SID_OPEN)).toEqual([]);
});

test("审批与提问事件进入事件账本", () => {
  const turn = traj.newTurn(SID_EVENTS);
  traj.approval(SID_EVENTS, turn, { phase: "request", aid: "a1", tool: "write_file" });
  traj.approval(SID_EVENTS, turn, {
    phase: "resolve", aid: "a1", tool: "write_file", allowed: true,
  });
  traj.question(SID_EVENTS, turn, { phase: "request", qid: "q1", count: 1 });
  traj.question(SID_EVENTS, turn, {
    phase: "resolve", qid: "q1", total: 1, answered: 1, cancelled: false,
  });
  traj.turnEnd(SID_EVENTS, turn, "completed");

  const rows = traj.iterEvents(SID_EVENTS).filter(
    (ev) => ev.type === "approval" || ev.type === "question",
  );
  expect(rows.map((ev) => `${ev.type}:${String(ev.data["phase"])}`)).toEqual([
    "approval:request",
    "approval:resolve",
    "question:request",
    "question:resolve",
  ]);
  expect(rows[0]?.data["tool"]).toBe("write_file");
  expect(rows[3]?.data["answered"]).toBe(1);
});
