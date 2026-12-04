/**
 * 对话后处理纯函数的离线 parity（期望值由 dump_chat_cases.py 导出）。
 *
 * 完成声明 / 记忆核对已由 finish + qualityGate 承担，这里只保留仍在使用的纯函数。
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test } from "bun:test";
import fixture from "../parity/fixtures/chat_nudge.json";
import * as n from "../../apps/server/src/domain/chat/nudge.ts";

type Case = { input: any; out: any };
const f = fixture as unknown as Record<string, Case[]>;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test("nudge: 提问卡反问识别", () => {
  for (const c of f["looks_like_question"]) expect(n.looksLikeQuestion(c.input)).toBe(c.out);
});

test("nudge: 裸调用提升 / 清理", () => {
  for (const c of f["adopt_bare_calls"]) {
    const rr = clone(c.input);
    const ret = n.adoptBareCalls(rr);
    expect({ ret, rr }).toEqual(c.out);
  }
  for (const c of f["strip_final_bare_calls"]) {
    expect(n.stripFinalBareCalls(c.input)).toEqual(c.out);
  }
  for (const c of f["clean_assistant_text"]) expect(n.cleanAssistantText(c.input)).toBe(c.out);
});

test("nudge: 能力域判定", () => {
  for (const c of f["cap_domains_for"]) {
    const [text, intent] = c.input;
    expect([...n.capDomainsFor(text, intent)].sort()).toEqual(c.out);
  }
  for (const c of f["cap_domains_with_skills"]) {
    const [doms, hasSkills] = c.input as [string[], boolean];
    const got = n.capDomainsWithSkills(new Set(doms), hasSkills);
    expect(got === null ? null : [...got].sort()).toEqual(c.out);
  }
  expect(n.capDomainsWithSkills(null, true)).toBeNull();
});
