/**
 * 移动端 API 白名单与限流（对齐 app/mobile/policy.py）。
 *
 * 手机只能触达「聊天 / 审批 / 截图 / 语音 / 会话读取」，
 * 配置、终端、IDE、插件、密钥等一律不在名单里（网关直接拒绝，不转发）。
 */
const GET_PATHS = new Set(["/api/mobile/state"]);

const POST_PATHS = new Set([
  "/api/mobile/state",
  "/api/chat",
  "/api/chat/attach",
  "/api/stop",
  "/api/session/new",
  "/api/session/messages",
  "/api/session/search",
  "/api/agent/approve",
  "/api/agent/answer",
  "/api/agent/ask/dismiss",
  "/api/sandbox/raw",
  "/api/attach/get",
  "/api/stt",
  "/api/stt/polish",
]);

/** 需要设备私钥签名（网关校验）+ 手机端生物识别的敏感动作 */
const SENSITIVE_PATHS = new Set([
  "/api/agent/approve",
  "/api/agent/answer",
  "/api/session/new",
  "/api/chat",
]);

export const MAX_BODY = 8 * 1024 * 1024;

export function allowed(method: unknown, path: unknown): boolean {
  const m = String(method ?? "").toUpperCase();
  const p = String(path ?? "");
  if (m === "GET") return GET_PATHS.has(p);
  if (m === "POST") return POST_PATHS.has(p);
  return false;
}

export function isSensitive(path: unknown): boolean {
  return SENSITIVE_PATHS.has(String(path ?? ""));
}

/** 简单令牌桶：rate 个/秒，最多 burst 个。 */
export class TokenBucket {
  rate: number;
  burst: number;
  tokens: number;
  stamp: number;

  constructor(rate = 20.0, burst = 40) {
    this.rate = rate;
    this.burst = burst;
    this.tokens = burst;
    this.stamp = Date.now() / 1000;
  }

  take(cost = 1.0): boolean {
    const now = Date.now() / 1000;
    this.tokens = Math.min(this.burst, this.tokens + (now - this.stamp) * this.rate);
    this.stamp = now;
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}
