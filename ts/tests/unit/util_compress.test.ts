/**
 * 压缩熔断器（对齐 context._compress_blocked / _note_compress_result）。
 * 用注入的时间戳测试状态机，不依赖真实等待。
 */
import { expect, test } from "bun:test";
import {
  compressBlocked, noteCompressResult, recoverOverflow, summaryInfo, trimHistoryToBudget,
} from "../../apps/server/src/domain/context.ts";
import {
  beginCompress, cancelCompress, compressHistory, compressStopEvent, endCompress,
} from "../../apps/server/src/domain/compress.ts";

test("压缩熔断：连续失败 3 次熔断 600s，成功清零", () => {
  const sid = "s_breaker";
  const t0 = 1000;
  expect(compressBlocked(sid, t0)).toBe(false);
  noteCompressResult(sid, false, t0);
  noteCompressResult(sid, false, t0 + 1);
  noteCompressResult(sid, false, t0 + 3);
  expect(compressBlocked(sid, t0 + 4)).toBe(true);
  expect(compressBlocked(sid, t0 + 602)).toBe(true); // 未到期
  expect(compressBlocked(sid, t0 + 603)).toBe(false); // 到期清除
  // 注意：非熔断期调用 compressBlocked 会清掉失败计数（与 Python 一致）
  noteCompressResult(sid, false, t0 + 700);
  expect(compressBlocked(sid, t0 + 701)).toBe(false);
  noteCompressResult(sid, true, t0 + 702);
  expect(compressBlocked(sid, t0 + 703)).toBe(false);
  expect(compressBlocked("", t0)).toBe(false);
});

test("cancelCompress：停止信号能中断手动压缩", async () => {
  const sid = "s_cancel_" + Date.now().toString(36);
  expect(beginCompress(sid)).toBe(true);
  expect(cancelCompress(sid)).toBe(true);
  const stop = compressStopEvent(sid);
  expect(stop?.isSet()).toBe(true);
  expect(await compressHistory({ id: sid, messages: [] }, { stop })).toBe(false);
  endCompress(sid);
  expect(compressStopEvent(sid)).toBeNull();
});

test("trimHistoryToBudget：保留 system 与最近消息，中间折成提示", () => {
  const msgs = [
    { role: "system", content: "sys" },
    ...Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `m${i}:` + "x".repeat(120),
    })),
  ];
  const [out, dropped] = trimHistoryToBudget(msgs as never[], 30);
  expect(dropped).toBeGreaterThan(0);
  expect(out[0]["role"]).toBe("system");
  expect(String(out[1]["content"])).toContain("本轮临时省略了较早的");
  expect((out[out.length - 1] as Record<string, unknown>)["content"])
    .toBe((msgs[msgs.length - 1] as Record<string, unknown>)["content"]);
  // 预算够时不裁剪
  const [same, zero] = trimHistoryToBudget(msgs as never[], 1_000_000);
  expect(zero).toBe(0);
  expect(same.length).toBe(msgs.length);
});

test("recoverOverflow：先折叠工具结果，必要时再丢中间", () => {
  const mk = (i: number, body: string, role = "user") => ({
    role, content: body, tag: i,
  });
  const msgs = [
    mk(0, "工具执行结果如下，请据此继续：\n" + "a".repeat(4000)),
    mk(1, "工具执行结果如下，请据此继续：\n" + "b".repeat(4000)),
    mk(2, "工具执行结果如下，请据此继续：\n" + "c".repeat(4000)),
    mk(3, "最近一条", "assistant"),
  ];
  const [out, folded, dropped] = recoverOverflow(msgs as never[], 500);
  expect(folded).toBeGreaterThan(0);
  expect(dropped).toBeGreaterThanOrEqual(0);
  expect(out.length).toBeGreaterThan(0);
});

test("summaryInfo：压缩点 / 剩余条数 / token 估算", () => {
  const s = {
    summary: "摘要内容",
    summary_upto: 2,
    summary_at: 123.5,
    messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" },
      { role: "user", content: "c" }, { role: "assistant", content: "d" },
      { role: "user", content: "e" }],
  };
  const info = summaryInfo(s as never);
  expect(info["upto"]).toBe(2);
  expect(info["compressed"]).toBe(2);
  expect(info["remaining"]).toBe(3);
  expect(info["total"]).toBe(5);
  expect(info["chars"]).toBe(4);
  expect(info["at"]).toBe(123.5);
  expect(info["tokens"]).toBeGreaterThan(0);
});
