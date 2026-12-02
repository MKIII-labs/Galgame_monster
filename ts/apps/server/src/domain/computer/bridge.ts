/**
 * Computer Use · 浏览器扩展桥（对齐 app/computer/bridge.py）。
 *
 * bridge.py 的实现已在迁移早期落到 `domain/computerBridge.ts`（密钥 / 地址 / 事件汇）
 * 与 `domain/bridgeQueue.ts`（队列 / 长轮询 / 状态）。这里做统一出口，避免出现
 * 两套队列状态：HTTP 端点、浏览器会话都从这一个模块取同样的函数。
 */
export {
  BridgeError,
  available,
  call,
  heartbeat,
  lastSeenMs,
  poll,
  postResult,
  reset,
  key,
  checkKey,
  baseUrl,
  pairingString,
  status,
  setEventSink,
  pushEvent,
} from "../computerBridge.ts";
