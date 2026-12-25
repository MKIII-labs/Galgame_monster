/**
 * 聊天流的租约与停止信号：单进程内共享。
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
    }, isSet(): boolean {
      return flag;
    },
  };
}
const ACTIVE = new Map<string, StopFlag>();
const ACTIVE_TURN = new Map<string, string>();
interface ActiveCheckpointer {
  fn: () => void;
  stop: StopFlag;
}
const CHECKPOINTERS = new Map<string, ActiveCheckpointer>();
/** 登记当前流的「立刻写检查点」回调（退出前 / SIGTERM 兜底用）。随 releaseActive 自动注销。 */
export function registerCheckpointer(sid: string, stop: StopFlag, fn: () => void): void {
  if (!sid || typeof fn !== "function") return;
  CHECKPOINTERS.set(sid, { fn, stop });
}
/** 让所有活跃流立刻落一份当前进度快照；返回成功条数。 */
export function flushActiveCheckpoints(): number {
  let ok = 0;
  for (const [sid, rec] of CHECKPOINTERS) {
    try {
      rec.fn();
      ok += 1;
    } catch (e) {
      console.log(`[检查点] 立刻落盘失败 sid=${sid}: ${(e as Error).message}`);
    }
  }
  return ok;
}
const PENDING_STOPS = new Map<string, { at: number; turnId: string }>();
const PENDING_STOP_TTL = 120_000;
/** 已有流则返回 false（同一会话不允许并发生成）。 */
export function claimActive(sid: string, flag: StopFlag, rawTurnId?: unknown): boolean {
  if (!sid) return false;
  if (ACTIVE.has(sid)) return false;
  ACTIVE.set(sid, flag);
  ACTIVE_TURN.set(sid, String(rawTurnId ?? "").trim());
  return true;
}
/** 只清理自己的登记，避免误删后来者。 */
export function releaseActive(sid: string, flag: StopFlag): void {
  if (ACTIVE.get(sid) === flag) {
    ACTIVE.delete(sid);
    ACTIVE_TURN.delete(sid);
    const cp = CHECKPOINTERS.get(sid);
    if (cp && cp.stop === flag) CHECKPOINTERS.delete(sid);
  }
}
interface StopInfo {
  found: boolean;
  pending: boolean;
  /** 仅当请求携带 turn_id 时回显，便于客户端确认停止作用到了哪一轮。 */
  turn_id?: string;
}
/**
 * 这次 stop 是否作用于当前状态。
 * 带 turn_id 的迟到 stop 属于已结束的旧轮次：不能顺手取消当前轮的审批 / 提问 / 压缩。
 * 不带 turn_id 的旧客户端按会话停止，保持兼容。
 */
export function stopAffectsCurrent(info: StopInfo, rawTurnId?: unknown): boolean {
  return info.found || info.pending || String(rawTurnId ?? "").trim() === "";
}
/**
 * 已有流就置位；还没登记时，只有携带 turn_id 才留 pending stop。
 *
 * pending stop 只用于覆盖「停止请求先于 /api/chat 登记 ACTIVE」的短竞态。
 * 空闲状态下的停止（没有 turn_id）不再登记，否则会吞掉 120 秒内的下一条无关消息。
 */
export function requestStop(rawSid: unknown, rawTurnId?: unknown): StopInfo {
  const sid = String(rawSid ?? "").trim();
  if (!sid) return { found: false, pending: false };
  const turnId = String(rawTurnId ?? "").trim();
  const flag = ACTIVE.get(sid);
  if (flag) {
    const activeTurn = ACTIVE_TURN.get(sid) || "";
    // 带 turn_id 的迟到停止不能误停当前另一轮；没有 id 的旧客户端仍按会话停止。
    if (turnId && activeTurn && turnId !== activeTurn) {
      return { found: false, pending: false, turn_id: turnId };
    }
    flag.set();
    PENDING_STOPS.delete(sid);
    return turnId
      ? { found: true, pending: false, turn_id: turnId }
      : { found: true, pending: false };
  }
  if (!turnId) return { found: false, pending: false };
  const now = Date.now();
  for (const [k, rec] of PENDING_STOPS) {
    if (now - rec.at > PENDING_STOP_TTL) PENDING_STOPS.delete(k);
  }
  PENDING_STOPS.set(sid, { at: now, turnId });
  return { found: false, pending: true, turn_id: turnId };
}
/** 消费一次 pending stop：必须带同一个 turn_id，且未过期。 */
export function consumeStop(rawSid: unknown, rawTurnId?: unknown): boolean {
  const sid = String(rawSid ?? "").trim();
  const turnId = String(rawTurnId ?? "").trim();
  if (!sid || !turnId) return false;
  const rec = PENDING_STOPS.get(sid);
  if (!rec) return false;
  if (Date.now() - rec.at > PENDING_STOP_TTL) {
    PENDING_STOPS.delete(sid);
    return false;
  }
  // 不消费别的轮次的停止请求，避免旧 turn 的迟到 stop 影响新消息。
  if (rec.turnId !== turnId) return false;
  PENDING_STOPS.delete(sid);
  return true;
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
