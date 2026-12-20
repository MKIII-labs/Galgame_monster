/**
 * 聊天事件缓冲：对齐 app/api/chat.py 的 JOBS / JOB_LOCK / _gc_jobs。
 *
 * 前端断线后可用 /api/chat/attach 按 _seq 补发；任务结束后保留 JOB_TTL 秒。
 */
export type Dict = Record<string, unknown>;
export interface ChatJob {
  sid: string;
  events: Dict[];
  /** 瞬态事件（tool_output 等）：只推当前连接，不参与 attach 回放 */
  live: Dict[];
  seq: number;
  done: boolean;
  ts: number;
  /** 当前跟着这条任务的 SSE 连接数（主连接 + attach 重连）。 */
  clients: number;
  /** 轮次代号：resetJob 时自增，旧连接据此退出且不再改动 clients。 */
  gen: number;
  base?: string | null;
}
export const JOB_MAX_EVENTS = 4000;
export const JOB_TTL = 600; // 秒
const JOBS = new Map<string, ChatJob>();
function nowSec(): number {
  return Date.now() / 1000;
}
/** 清掉过期的已完成任务。 */
export function gcJobs(): void {
  const now = nowSec();
  for (const [sid, job] of JOBS) {
    if (job.done && now - job.ts > JOB_TTL) JOBS.delete(sid);
  }
}
/** 取或新建本会话的任务缓冲（续写任务用 base 记起点正文）。 */
export function ensureJob(sid: string, base?: string | null): ChatJob {
  gcJobs();
  let job = JOBS.get(sid);
  if (!job) {
    job = { sid, events: [], live: [], seq: 0, done: false, ts: nowSec(), clients: 0, gen: 0 };
    JOBS.set(sid, job);
  }
  if (base !== undefined && base !== null) job.base = base;
  return job;
}
export function getJob(sid: string): ChatJob | undefined {
  return JOBS.get(sid);
}
/** 新一轮开始前重置缓冲：旧事件不能再回放给新连接。 */
export function resetJob(job: ChatJob, base?: string | null): void {
  job.events = [];
  job.live = [];
  job.seq = 0;
  job.done = false;
  job.ts = nowSec();
  job.base = base ?? null;
  job.clients = 0;
  job.gen = (job.gen ?? 0) + 1;
}
/** 一个新 SSE 连接开始跟随这条任务；任务已切到新一轮时拒绝。 */
export function jobAttach(job: ChatJob, gen: number = job.gen): boolean {
  if (gen !== job.gen) return false;
  job.clients += 1;
  return true;
}
/** 连接断开 / 推流结束；旧轮次连接的迟到 detach 不影响新轮次计数。 */
export function jobDetach(job: ChatJob, gen: number = job.gen): void {
  if (gen !== job.gen) return;
  job.clients = Math.max(0, job.clients - 1);
}
/** 追加一条事件（瞬态事件只推当前连接，不进回放缓冲）。 */
export function pushEvent(job: ChatJob, obj: Dict, transient = false): Dict {
  job.seq += 1;
  const item: Dict = { ...obj, _seq: job.seq };
  job.ts = nowSec();
  // 当前连接读 live（含瞬态）；attach 只回放 events，避免把大量工具输出重放一遍。
  job.live.push(item);
  if (job.live.length > JOB_MAX_EVENTS) job.live.splice(0, job.live.length - JOB_MAX_EVENTS);
  if (!transient) {
    job.events.push(item);
    if (job.events.length > JOB_MAX_EVENTS) job.events.splice(0, job.events.length - JOB_MAX_EVENTS);
  }
  if (obj["type"] === "done") {
    job.done = true;
    job.ts = nowSec();
  }
  return item;
}
