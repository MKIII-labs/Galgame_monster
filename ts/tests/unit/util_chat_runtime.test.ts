/**
 * 聊天流租约 / 任务缓冲：P0 断连修复的回归锁。
 *
 * 锁定三点：
 * 1. /api/state.streaming 依赖的 activeSids 能反映真实租约；
 * 2. 新回合开始前 resetJob 会清掉上一轮事件，避免 attach 回放旧内容；
 * 3. done 事件会把 job 标记完成。
 */
import { describe, expect, test } from "bun:test";
import {
  activeSids, claimActive, makeStopFlag, releaseActive,
} from "../../apps/server/src/domain/chat/runtime.ts";
import {
  ensureJob, pushEvent, resetJob,
} from "../../apps/server/src/domain/chat/jobs.ts";

describe("聊天流租约与任务缓冲", () => {
  test("activeSids：登记 / 释放 / 只释放自己的租约", () => {
    const sid = "test_active_sids";
    const a = makeStopFlag();
    const b = makeStopFlag();
    expect(claimActive(sid, a)).toBe(true);
    expect(claimActive(sid, b)).toBe(false);      // 同会话不允许并发
    expect(activeSids()).toContain(sid);
    releaseActive(sid, b);                         // 不是自己的租约：不能删
    expect(activeSids()).toContain(sid);
    releaseActive(sid, a);
    expect(activeSids()).not.toContain(sid);
  });

  test("resetJob：清空旧事件 / done / base", () => {
    const sid = "test_reset_job";
    const job = ensureJob(sid);
    pushEvent(job, { type: "delta", text: "old" });
    pushEvent(job, { type: "done" });
    expect(job.done).toBe(true);
    expect(job.events.length).toBe(2);

    resetJob(job, "base text");
    expect(job.events.length).toBe(0);
    expect(job.live.length).toBe(0);
    expect(job.seq).toBe(0);
    expect(job.done).toBe(false);
    expect(job.base).toBe("base text");

    const item = pushEvent(job, { type: "delta", text: "new" });
    expect(item["_seq"]).toBe(1);
    expect(job.done).toBe(false);
    // 瞬态事件只给当前连接，不进 attach 回放缓冲
    pushEvent(job, { type: "tool_output", text: "chunk" }, true);
    expect(job.live.length).toBe(2);
    expect(job.events.length).toBe(1);
  });
});
