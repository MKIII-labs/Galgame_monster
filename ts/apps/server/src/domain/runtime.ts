/**
 * 主服务运行时信息：供移动网关拿到「主服务端口 + 主 TOKEN」。
 * 由 index.ts 启动成功后写入；api 层只读，避免循环 import。
 */
let MAIN_PORT = 0;
let SERVER_TOKEN = "";

export function setServerRuntime(port: number, token: string): void {
  MAIN_PORT = Math.trunc(Number(port) || 0);
  SERVER_TOKEN = String(token ?? "");
}

export function mainPort(): number {
  return MAIN_PORT;
}

export function serverToken(): string {
  return SERVER_TOKEN;
}
