/**
 * chat_nudge / stepctx 纯函数的离线 parity（期望值由 dump_chat_cases.py 导出）。
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test } from "bun:test";
import fixture from "../parity/fixtures/chat_nudge.json";
import * as n from "../../apps/server/src/domain/chat/nudge.ts";

type Case = { input: any; out: any };
const f = fixture as unknown as Record<string, Case[]>;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test("nudge: reasoning / pseudo-final / 意图", () => {
  for (const c of f["reasoning_wants_ask"]) expect(n.reasoningWantsAsk(c.input)).toBe(c.out);
  for (const c of f["needs_reasoning_ask_nudge"]) {
    const [reasoning, calls, nudged, rounds] = c.input;
    expect(n.needsReasoningAskNudge(reasoning, calls, nudged, rounds)).toBe(c.out);
  }
  for (const c of f["is_pseudo_final"]) expect(n.isPseudoFinal(c.input)).toBe(c.out);
  for (const c of f["needs_intent_nudge"]) {
    const [text, hint, hasTools, nudged] = c.input;
    expect(n.needsIntentNudge(text, hint, hasTools, nudged)).toBe(c.out);
  }
});

test("nudge: injectPrevEndNote 与 Python 一致", () => {
  for (const c of f["inject_prev_end_note"]) {
    const [messages, endReason] = c.input;
    expect(n.injectPrevEndNote(clone(messages), endReason)).toEqual(c.out);
  }
});

test("nudge: 完成声明 / 记忆 / 待办声明核对", () => {
  for (const c of f["done_claim_verdict"]) {
    const [text, logs, mem, agentMode] = c.input;
    expect(n.doneClaimVerdict(text, logs, mem, agentMode)).toBe(c.out);
  }
  for (const c of f["claims_memory"]) expect(n.claimsMemory(c.input)).toBe(c.out);
  for (const c of f["claims_pending_tool"]) {
    const [text, agentMode] = c.input;
    expect(n.claimsPendingTool(text, agentMode)).toBe(c.out);
  }
  for (const c of f["needs_tool_claim_nudge"]) {
    const [text, hasTools, nudged, agentMode] = c.input;
    expect(n.needsToolClaimNudge(text, hasTools, nudged, agentMode)).toBe(c.out);
  }
  for (const c of f["needs_memory_nudge"]) {
    const [text, memWrote, nudged] = c.input;
    expect(n.needsMemoryNudge(text, memWrote, nudged)).toBe(c.out);
  }
  for (const c of f["needs_empty_final_nudge"]) {
    const [visible, reasoning, acts, control, nudged] = c.input;
    expect(n.needsEmptyFinalNudge(visible, reasoning, acts, control, nudged)).toBe(c.out);
  }
});

test("nudge: 提问卡 / 反问识别", () => {
  for (const c of f["needs_ask_nudge"]) {
    const [text, hasAsk, nudged] = c.input;
    expect(n.needsAskNudge(text, hasAsk, nudged)).toBe(c.out);
  }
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
