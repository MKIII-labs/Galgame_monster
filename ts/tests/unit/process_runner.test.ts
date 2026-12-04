/**
 * 异步子进程：不阻塞事件循环、超时可中止、输出可捕获。
 */
import { expect, test } from "bun:test";
import { runProcess } from "../../apps/server/src/domain/processRunner.ts";

test("执行子进程时事件循环仍能跑定时器", async () => {
  let ticked = false;
  const timer = setTimeout(() => { ticked = true; }, 50);
  const res = await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 300)"], {
    timeoutMs: 5000,
  });
  clearTimeout(timer);
  expect(ticked).toBe(true);
  expect(res.ok).toBe(true);
  expect(res.timedOut).toBe(false);
});

test("捕获 stdout 与退出码", async () => {
  const res = await runProcess(process.execPath, ["-e", "console.log('hello')"], {
    timeoutMs: 5000,
  });
  expect(res.ok).toBe(true);
  expect(res.code).toBe(0);
  expect(res.stdout.toString("utf8").trim()).toBe("hello");
});

test("超时会杀掉进程并标记 timedOut", async () => {
  const started = Date.now();
  const res = await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
    timeoutMs: 150,
  });
  expect(res.ok).toBe(false);
  expect(res.timedOut).toBe(true);
  expect(Date.now() - started).toBeLessThan(3000);
});

test("找不到可执行文件时返回 ENOENT 而不是抛异常", async () => {
  const res = await runProcess("gm-definitely-missing-exe-xyz", [], { timeoutMs: 2000 });
  expect(res.ok).toBe(false);
  expect(res.error).toBe("ENOENT");
});
