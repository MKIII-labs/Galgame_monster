/**
 * 断线 / 停止时，等待中的审批与提问要立即释放，而不是拖到超时。
 */
import { expect, test } from "bun:test";
import {
  cancelPendingApprovals, newApproval, waitApproval,
} from "../../apps/server/src/domain/agent/approvals.ts";
import {
  cancelPendingAsks, newAsks, waitAnswers,
} from "../../apps/server/src/domain/agent/asks.ts";
import {
  ensureJob, jobAttach, jobDetach, resetJob,
} from "../../apps/server/src/domain/chat/jobs.ts";

test("取消其它会话的审批不影响当前会话", async () => {
  const aid = newApproval("sid-a", "write_file", { path: "a.txt" }, "test");
  const waiting = waitApproval(aid, null, 5000);
  await Bun.sleep(30);
  expect(cancelPendingApprovals("sid-b")).toEqual([]);
  expect(cancelPendingApprovals("sid-a")).toEqual([aid]);
  expect(await waiting).toBeNull();
});

test("取消提问后 waitAnswers 立即按未回答返回", async () => {
  const [qid] = newAsks("sid-ask", [{ question: "继续吗？" }], 60);
  const waiting = waitAnswers(qid, null);
  await Bun.sleep(30);
  expect(cancelPendingAsks("sid-other")).toEqual([]);
  expect(cancelPendingAsks("sid-ask")).toEqual([qid]);
  const res = await waiting;
  expect(res.answers).toBeNull();
});

test("job 连接数在 attach / detach 后回到 0", () => {
  const job = ensureJob("sid-job");
  resetJob(job);
  expect(job.clients).toBe(0);
  jobAttach(job);
  jobAttach(job);
  expect(job.clients).toBe(2);
  jobDetach(job);
  jobDetach(job);
  jobDetach(job);
  expect(job.clients).toBe(0);
});
