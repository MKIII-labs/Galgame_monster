/**
 * 停止信号必须绑定到具体轮次：空闲 / 迟到的 stop 不能吞掉下一条消息。
 */
import { expect, test } from "bun:test";
import {
  claimActive, consumeStop, makeStopFlag, releaseActive, requestStop,
} from "../../apps/server/src/domain/chat/runtime.ts";

function sidOf(name: string): string {
  return `s_${name}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

test("空闲停止不再登记 pending stop", () => {
  const sid = sidOf("idle");
  expect(requestStop(sid)).toEqual({ found: false, pending: false });
  // 没有 turn_id 的新请求也不会被旧 pending 影响（这里本来就没有 pending）
  expect(consumeStop(sid, "turn-any")).toBe(false);
});

test("不同轮次的 pending stop 不生效", () => {
  const sid = sidOf("scope");
  const info = requestStop(sid, "turn-a");
  expect(info.pending).toBe(true);
  expect(info.found).toBe(false);

  // 下一轮不能消费上一轮留下的停止信号
  expect(consumeStop(sid, "turn-b")).toBe(false);
  // 只有同一轮才生效，且只生效一次
  expect(consumeStop(sid, "turn-a")).toBe(true);
  expect(consumeStop(sid, "turn-a")).toBe(false);
});

test("活跃流上的停止仍然立即生效", () => {
  const sid = sidOf("active");
  const flag = makeStopFlag();
  expect(claimActive(sid, flag)).toBe(true);
  const info = requestStop(sid);
  expect(info).toEqual({ found: true, pending: false });
  expect(flag.isSet()).toBe(true);
  releaseActive(sid, flag);
});

test("活跃流上的停止会清掉同会话的旧 pending", () => {
  const sid = sidOf("clear");
  requestStop(sid, "turn-old");
  const flag = makeStopFlag();
  expect(claimActive(sid, flag)).toBe(true);
  expect(requestStop(sid, "turn-old").found).toBe(true);
  releaseActive(sid, flag);
  // pending 已被清掉，旧轮次不能再消费
  expect(consumeStop(sid, "turn-old")).toBe(false);
});

test("迟到的旧轮次停止不会误停当前轮", () => {
  const sid = sidOf("late");
  const flag = makeStopFlag();
  expect(claimActive(sid, flag, "turn-new")).toBe(true);

  // 上一轮的迟到 stop：不能作用于当前这一轮
  expect(requestStop(sid, "turn-old")).toEqual({
    found: false, pending: false, turn_id: "turn-old",
  });
  expect(flag.isSet()).toBe(false);

  // 同一轮的 stop 仍然生效
  expect(requestStop(sid, "turn-new").found).toBe(true);
  expect(flag.isSet()).toBe(true);
  releaseActive(sid, flag);
});
