/**
 * agent 子进程并发闸：上限串行、同池嵌套不死锁、排队可被停止取消。
 */
import { afterAll, expect, test } from "bun:test";
import {
  CommandGateAbort, gateStats, setGateLimits, withCommandSlot,
} from "../../apps/server/src/domain/agent/commandGate.ts";

afterAll(() => {
  setGateLimits({ command: 2, script: 1 });
});

test("并发上限：limit=1 时任务串行", async () => {
  setGateLimits({ command: 1 });
  let active = 0;
  let max = 0;
  const task = (): Promise<void> => withCommandSlot(null, async () => {
    active += 1;
    max = Math.max(max, active);
    await Bun.sleep(20);
    active -= 1;
  });
  await Promise.all([task(), task(), task()]);
  expect(max).toBe(1);
  expect(gateStats().command.active).toBe(0);
  setGateLimits({ command: 2 });
});

test("同池嵌套调用直接执行，不会死锁", async () => {
  setGateLimits({ command: 1 });
  const result = await withCommandSlot(null, async () => {
    return withCommandSlot(null, async () => "ok");
  });
  expect(result).toBe("ok");
  setGateLimits({ command: 2 });
});

test("排队期间停止会立即取消", async () => {
  setGateLimits({ command: 1 });
  let release!: () => void;
  const first = withCommandSlot(null, () => new Promise<void>((r) => {
    release = r;
  }));
  await Bun.sleep(10);

  const stop = {
    stopped: false,
    isSet(): boolean {
      return this.stopped;
    },
  };
  const second = withCommandSlot(stop, async () => "never");
  await Bun.sleep(50);
  stop.stopped = true;
  let aborted = false;
  try {
    await second;
  } catch (e) {
    aborted = e instanceof CommandGateAbort;
  }
  expect(aborted).toBe(true);

  release();
  await first;
  setGateLimits({ command: 2 });
});
