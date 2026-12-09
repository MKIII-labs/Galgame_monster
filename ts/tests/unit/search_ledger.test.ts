/**
 * 检索台账单测：只验证纯状态合并与紧凑注入文本，不触碰会话落盘。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import * as ledger from "../../apps/server/src/domain/agent/searchLedger.ts";

type Dict = Record<string, unknown>;

let session: Dict;

beforeEach(() => {
  session = {};
});

describe("检索台账", () => {
  test("没有内容时不注入", () => {
    expect(ledger.text(session)).toBe("");
  });

  test("记录目标、锚点、区间与缺失项后能生成紧凑 note", () => {
    ledger.noteTarget(session, "初等数论(第四版).pdf", 103);
    ledger.noteAnchor(session, 102, 6454);
    ledger.noteAnchor(session, 103, 6455);
    ledger.noteRange(session, 6150, 6460);
    ledger.noteMissing(session, "P103 题面原文");
    const out = ledger.text(session);
    expect(out).toContain("初等数论(第四版).pdf");
    expect(out).toContain("第 103 页");
    expect(out).toContain("P102→第 6454 行");
    expect(out).toContain("P103→第 6455 行");
    expect(out).toContain("6150-6460 行");
    expect(out).toContain("P103 题面原文");
  });

  test("重叠 / 相邻区间合并，不重复占用行数", () => {
    ledger.noteRange(session, 1, 40);
    ledger.noteRange(session, 30, 60);
    ledger.noteRange(session, 61, 80);
    ledger.noteRange(session, 100, 120);
    const ranges = ledger.get(session)["ranges"] as number[][];
    expect(ranges).toEqual([[1, 80], [100, 120]]);
    expect(ledger.text(session)).toContain("1-80 行、100-120 行");
  });

  test("同一锚点重复记录只保留最新行号", () => {
    ledger.noteAnchor(session, 103, 6455);
    ledger.noteAnchor(session, 103, 6460);
    const anchors = ledger.get(session)["anchors"] as Dict;
    expect(anchors["P103"]).toBe(6460);
  });

  test("区间数量有上限，保留最近的合并结果", () => {
    for (let i = 0; i < 20; i += 1) ledger.noteRange(session, i * 10 + 1, i * 10 + 5);
    const ranges = ledger.get(session)["ranges"] as number[][];
    expect(ranges.length).toBeLessThanOrEqual(12);
    expect(ranges[ranges.length - 1]).toEqual([191, 195]);
  });
});
