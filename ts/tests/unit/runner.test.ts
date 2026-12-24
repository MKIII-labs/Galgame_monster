/**
 * P0-2 Turn Runner：显式阶段状态机、检查点与非法迁移。
 */
import { expect, test } from "bun:test";
import { TurnRunner } from "../../apps/server/src/domain/agent/runner.ts";
import type { TurnCheckpoint } from "../../apps/server/src/domain/agent/runner.ts";

test("runner: 正常回合阶段序列、检查点与终态", () => {
  let clock = 100;
  const cps: TurnCheckpoint[] = [];
  const runner = new TurnRunner({
    sid: "s_runner_1", turn: 2, now: () => ++clock,
    onCheckpoint: (cp) => cps.push(cp),
  });
  expect(runner.phase).toBe("prepare");
  expect(runner.status).toBe("running");
  expect(runner.steps.length).toBe(1);
  expect(runner.steps[0].phase).toBe("prepare");

  runner.enter("model", { round: 1 });
  runner.enter("decide", { round: 1, calls: 1 });
  runner.enter("execute", { round: 1, calls: 1 });
  const cp = runner.checkpoint({ round: 1, tools: 2, failures: 0, messages: 4 });
  runner.enter("model", { round: 2 });
  runner.enter("decide", { round: 2, calls: 0 });
  runner.enter("finalize", { reason: "completed", round: 2 });
  runner.finish("completed", { reason: "completed", rounds: 2, tools: 2 });

  expect(runner.steps.map((s) => s.phase)).toEqual([
    "prepare", "model", "decide", "execute", "checkpoint", "model", "decide", "finalize",
  ]);
  expect(runner.steps.every((s) => s.status === "ok" && s.endedAt !== null)).toBe(true);
  expect(runner.phaseViolations).toEqual([]);
  expect(runner.checkpoints).toBe(1);
  expect(cps.length).toBe(1);
  expect(cp.round).toBe(1);
  expect(cp.phase).toBe("checkpoint");
  expect(cp.meta["tools"]).toBe(2);
  expect(cp.step).toBe(4);
  expect(runner.status).toBe("completed");
  expect(runner.finishedAtTime).not.toBeNull();
  const snap = runner.snapshot();
  expect(snap["status"]).toBe("completed");
  expect((snap["steps"] as unknown[]).length).toBe(8);
});

test("runner: 宽松模式记录非法迁移，strict 模式抛错", () => {
  const lenient = new TurnRunner({ sid: "s_runner_2", turn: 1 });
  lenient.enter("execute", { round: 1 });
  expect(lenient.phase).toBe("execute");
  expect(lenient.phaseViolations.length).toBe(1);
  expect(lenient.phaseViolations[0]).toContain("prepare -> execute");

  const strict = new TurnRunner({ sid: "s_runner_3", turn: 1, strict: true });
  expect(() => strict.enter("execute")).toThrow(/invalid transition/);

  // 终态后不能再进入新阶段；不抛错但记录违例
  lenient.finish("stopped", { reason: "stopped" });
  expect(lenient.status).toBe("stopped");
  lenient.enter("model", { round: 2 });
  expect(lenient.phase).toBe("execute");
  expect(lenient.phaseViolations.at(-1)).toContain("cannot enter model after finish");
});

test("runner: 检查点回调失败不影响主流程", () => {
  const runner = new TurnRunner({
    sid: "s_runner_4", turn: 1,
    onCheckpoint: () => { throw new Error("disk full"); },
  });
  runner.enter("execute", { round: 1 });
  const cp = runner.checkpoint({ round: 1, tools: 1 });
  expect(cp.round).toBe(1);
  expect(runner.checkpoints).toBe(1);
  expect(runner.status).toBe("running");
});
