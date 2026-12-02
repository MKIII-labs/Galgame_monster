/**
 * 会话待办状态（纯内存）：mark / clear / drop / snapshot。
 * 文件名单以 util_ 开头，保证在 core.test.ts 之后加载（见 NOTES）。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import * as status from "../../apps/server/src/domain/sessionStatus.ts";

describe("session_status", () => {
  beforeEach(() => {
    status.reset();
  });

  test("mark 同类累加，快照给出 kind", () => {
    status.mark("s1", "approval", "要写文件");
    status.mark("s1", "approval", "要跑命令");
    expect(status.snapshot()).toEqual({ s1: "approval" });
  });

  test("clear 一次减一，归零后消失", () => {
    status.mark("s1", "ask", "q");
    status.mark("s1", "ask", "q2");
    status.clear("s1", "ask");
    expect(status.snapshot()).toEqual({ s1: "ask" });
    status.clear("s1", "ask");
    expect(status.snapshot()).toEqual({});
  });

  test("clear kind 不匹配时不动", () => {
    status.mark("s1", "ask", "q");
    status.clear("s1", "approval");
    expect(status.snapshot()).toEqual({ s1: "ask" });
  });

  test("drop 清空整个会话", () => {
    status.mark("s1", "ask", "q");
    status.mark("s2", "approval", "cmd");
    status.drop("s1");
    expect(status.snapshot()).toEqual({ s2: "approval" });
  });

  test("非法 kind 被忽略", () => {
    status.mark("s1", "other", "x");
    expect(status.snapshot()).toEqual({});
  });
});
