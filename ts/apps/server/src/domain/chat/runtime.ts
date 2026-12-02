/**
 * 聊天流的租约与停止信号：对齐 app/api/chat.py 的 claim_active / release_active /
 * request_stop / consume_stop（app/store.py 的 ACTIVE_STREAMS / PENDING_STOPS）。
 *
 * 单进程内共享；网关还没切 /api/chat，因此不需要与 Python 进程协调。
 */

export interface StopFlag {
  set(): void;
  isSet(): boolean;
}

export function makeStopFlag(): StopFlag {
  let flag = false;
  return {
    set(): void {
      flag = true;
    },
    isSet(): boolean {
      return flag;
    },
  };
}

const ACTIVE = new Map<string, StopFlag>();
const PENDING_STOPS = new Map<string, number>();
const PENDING_STOP_TTL = 120_000;

/** 已有流则返回 false（同一会话不允许并发生成）。 */
export function claimActive(sid: string, flag: StopFlag): boolean {
  if (!sid) return false;
  if (ACTIVE.has(sid)) return false;
  ACTIVE.set(sid, flag);
  return true;
}

/** 只清理自己的登记，避免误删后来者。 */
export function releaseActive(sid: string, flag: StopFlag): void {
  if (ACTIVE.get(sid) === flag) ACTIVE.delete(sid);
}

export interface StopInfo {
  found: boolean;
  pending: boolean;
}

/** 已有流就置位；还没登记就留 pending stop（只生效一次）。 */
export function requestStop(rawSid: unknown): StopInfo {
  const sid = String(rawSid ?? "").trim();
  if (!sid) return { found: false, pending: false };
  const flag = ACTIVE.get(sid);
  if (flag) {
    flag.set();
    PENDING_STOPS.delete(sid);
    return { found: true, pending: false };
  }
  const now = Date.now();
  for (const [k, ts] of PENDING_STOPS) {
    if (now - ts > PENDING_STOP_TTL) PENDING_STOPS.delete(k);
  }
  PENDING_STOPS.set(sid, now);
  return { found: false, pending: true };
}

/** 消费一次 pending stop（只生效一次）。 */
export function consumeStop(rawSid: unknown): boolean {
  const sid = String(rawSid ?? "").trim();
  if (!sid) return false;
  const ts = PENDING_STOPS.get(sid);
  PENDING_STOPS.delete(sid);
  return ts !== undefined && Date.now() - ts <= PENDING_STOP_TTL;
}

export function activeStreamCount(): number {
  return ACTIVE.size;
}

/** 正在生成的会话 id（/api/state.streaming 用，刷新后前端据此自动 attach）。 */
export function activeSids(): string[] {
  return [...ACTIVE.keys()];
}

/** 该会话是否正在生成（对齐 Python 的 stream_alive 的近似：有活跃流即算）。 */
export function streamAlive(rawSid: unknown): boolean {
  const sid = String(rawSid ?? "").trim();
  return Boolean(sid) && ACTIVE.has(sid);
}
