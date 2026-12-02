/**
 * 扩展桥：长轮询 / 结果回传 / 命令超时（对齐 app/computer/bridge.py）。
 */
import { afterEach, expect, test } from "bun:test";
import {
  BridgeError, available, call, heartbeat, poll, postResult, reset, statusCore,
} from "../../apps/server/src/domain/bridgeQueue.ts";

afterEach(() => {
  reset();
});

test("状态与心跳", () => {
  reset();
  expect(statusCore()["connected"]).toBe(false);
  expect(available()).toBe(false);
  heartbeat("https://example.com", "标题", true);
  const st = statusCore();
  expect(st["connected"]).toBe(true);
  expect(st["url"]).toBe("https://example.com");
  expect(st["title"]).toBe("标题");
  expect(st["attached"]).toBe(true);
  expect(Number(st["last_seen"])).toBeGreaterThan(0);
});

test("未连接时 call 直接报错", async () => {
  reset();
  await expect(call("navigate")).rejects.toThrow(/未连接/);
});

test("call → poll → result 成功与失败", async () => {
  reset();
  heartbeat();
  const p = call("navigate", { url: "https://a" }, 1);
  const cmd = await poll(0.5);
  expect(cmd?.["op"]).toBe("navigate");
  expect((cmd?.["args"] as Record<string, unknown>)["url"]).toBe("https://a");
  expect(postResult(cmd?.["id"], true, { done: 1 })).toBe(true);
  await expect(p).resolves.toEqual({ done: 1 });
  expect(postResult(cmd?.["id"], true)).toBe(false);

  const p2 = call("click", { x: 1 }, 1);
  const cmd2 = await poll(0.5);
  postResult(cmd2?.["id"], false, null, "boom");
  await expect(p2).rejects.toThrow(/boom/);
});

test("命令超时与空轮询", async () => {
  reset();
  heartbeat();
  const p = call("slow", {}, 0.05);
  await expect(p).rejects.toThrow(/没有响应/);
  // 与 Python 一致：超时只清 pending，命令仍留在队列里（扩展下次拉取会拿到）
  expect((await poll(0))?.["op"]).toBe("slow");
  reset();
  expect(await poll(0)).toBeNull();
});

test("BridgeError 名称", () => {
  expect(new BridgeError("x").name).toBe("BridgeError");
});
