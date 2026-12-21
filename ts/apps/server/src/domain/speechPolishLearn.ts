/**
 * 语音矫正自动学习：记录用户采纳/拒绝/手动修正的 (raw_span, corrected_span)，
 * 同一修正本地累计出现 2 次后才生成词典候选；候选必须由用户确认才写入词典。
 * 数据存本地 data/speech-learn.json，不上传。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, writeJsonAsync } from "@gm/shared";
import { loadGlossary, normalizeGlossary, saveGlossary, type GlossaryEntry } from "./speechPolish.ts";

type Dict = Record<string, unknown>;

export const LEARN_MIN_COUNT = 2;
const LEARN_FILE = "speech-learn.json";
const MAX_SPAN_CHARS = 30;
const MAX_PAIRS = 200;
const MAX_FEEDBACK_EDITS = 20;

export interface LearnPair {
  raw: string;
  corrected: string;
  accepted: number;
  rejected: number;
  updated_at: number;
  dismissed: boolean;
}

export interface LearnCandidate {
  id: string;
  raw: string;
  corrected: string;
  count: number;
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function learnPairId(raw: string, corrected: string): string {
  return `${raw}\u241F${corrected}`;
}

function validSpan(value: unknown): string {
  const s = String(value ?? "").trim();
  if (!s || s.length > MAX_SPAN_CHARS) return "";
  if (/[\r\n]/.test(s)) return "";
  return s;
}

function normalizePairs(value: unknown): LearnPair[] {
  let list: unknown = value;
  if (isDict(value) && Array.isArray(value["pairs"])) list = value["pairs"];
  if (!Array.isArray(list)) return [];
  const map = new Map<string, LearnPair>();
  for (const item of list) {
    if (!isDict(item)) continue;
    const raw = validSpan(item["raw"]);
    const corrected = validSpan(item["corrected"]);
    if (!raw || !corrected || raw === corrected) continue;
    const accepted = Math.max(0, Math.floor(Number(item["accepted"]) || 0));
    const rejected = Math.max(0, Math.floor(Number(item["rejected"]) || 0));
    if (accepted + rejected <= 0) continue;
    const updatedAt = Number(item["updated_at"]) || 0;
    const dismissed = item["dismissed"] === true;
    const id = learnPairId(raw, corrected);
    const existing = map.get(id);
    if (existing) {
      existing.accepted += accepted;
      existing.rejected += rejected;
      existing.updated_at = Math.max(existing.updated_at, updatedAt);
      existing.dismissed = existing.dismissed || dismissed;
    } else {
      map.set(id, { raw, corrected, accepted, rejected, updated_at: updatedAt, dismissed });
    }
  }
  return [...map.values()].sort((a, b) => b.updated_at - a.updated_at).slice(0, MAX_PAIRS);
}

function learnFilePath(filePath?: string): string {
  return filePath || join(DATA_DIR, LEARN_FILE);
}

export function loadLearnPairs(filePath?: string): LearnPair[] {
  const file = learnFilePath(filePath);
  if (!existsSync(file)) return [];
  try {
    return normalizePairs(JSON.parse(readFileSync(file, "utf8")) as unknown);
  } catch {
    return [];
  }
}

function isCandidatePair(p: LearnPair): boolean {
  return !p.dismissed && p.accepted - p.rejected >= LEARN_MIN_COUNT;
}

export function listLearnCandidates(filePath?: string): LearnCandidate[] {
  return loadLearnPairs(filePath)
    .filter(isCandidatePair)
    .sort((a, b) => b.updated_at - a.updated_at)
    .map((p) => ({
      id: learnPairId(p.raw, p.corrected),
      raw: p.raw,
      corrected: p.corrected,
      count: p.accepted - p.rejected,
    }));
}

async function saveLearnPairs(pairs: LearnPair[], filePath?: string): Promise<boolean> {
  return writeJsonAsync(learnFilePath(filePath), { pairs }, 2, false);
}

/** 记录一次用户反馈（accept / reject / manual）；返回最新候选列表。 */
export async function recordSpeechFeedback(
  body: unknown, filePath?: string,
): Promise<{ ok: boolean; recorded: boolean; candidates: LearnCandidate[]; error?: string }> {
  if (!isDict(body)) return { ok: false, recorded: false, candidates: [], error: "请求体无效" };
  const action = String(body["action"] ?? "").trim().toLowerCase();
  if (action !== "accept" && action !== "reject" && action !== "manual") {
    return { ok: false, recorded: false, candidates: [], error: "action 必须是 accept / reject / manual" };
  }
  const pairs: Array<{ raw: string; corrected: string }> = [];
  const editsRaw = body["edits"];
  if (Array.isArray(editsRaw)) {
    for (const item of editsRaw.slice(0, MAX_FEEDBACK_EDITS)) {
      if (!isDict(item)) continue;
      const raw = validSpan(item["from"]);
      const corrected = validSpan(item["to"]);
      if (raw && corrected && raw !== corrected) pairs.push({ raw, corrected });
    }
  }
  if (!pairs.length) {
    const raw = validSpan(body["raw"]);
    const corrected = validSpan(body["corrected"]);
    if (raw && corrected && raw !== corrected) pairs.push({ raw, corrected });
  }
  if (!pairs.length) {
    return { ok: false, recorded: false, candidates: listLearnCandidates(filePath), error: "没有可记录的有效修正" };
  }

  const state = loadLearnPairs(filePath);
  const map = new Map<string, LearnPair>();
  for (const p of state) map.set(learnPairId(p.raw, p.corrected), p);
  const now = Date.now();
  for (const pair of pairs) {
    const id = learnPairId(pair.raw, pair.corrected);
    const existing = map.get(id);
    if (existing) {
      if (action === "reject") existing.rejected += 1;
      else existing.accepted += 1;
      existing.updated_at = now;
    } else {
      map.set(id, {
        raw: pair.raw,
        corrected: pair.corrected,
        accepted: action === "reject" ? 0 : 1,
        rejected: action === "reject" ? 1 : 0,
        updated_at: now,
        dismissed: false,
      });
    }
  }
  const next = [...map.values()].sort((a, b) => b.updated_at - a.updated_at).slice(0, MAX_PAIRS);
  const saved = await saveLearnPairs(next, filePath);
  if (!saved) return { ok: false, recorded: false, candidates: listLearnCandidates(filePath), error: "写入学习记录失败" };
  return { ok: true, recorded: true, candidates: listLearnCandidates(filePath) };
}

/** 确认候选：写入词典（term=corrected，alias=raw，source=auto_learned）并关闭候选。 */
export async function confirmLearnCandidate(
  id: string, filePath?: string, glossaryPath?: string,
): Promise<{ ok: boolean; entries?: GlossaryEntry[]; candidates?: LearnCandidate[]; error?: string }> {
  const state = loadLearnPairs(filePath);
  const pair = state.find((p) => learnPairId(p.raw, p.corrected) === id && isCandidatePair(p));
  if (!pair) return { ok: false, error: "候选不存在或已处理" };
  const loaded = loadGlossary(glossaryPath);
  const entries = normalizeGlossary(loaded.entries);
  const existing = entries.find((e) => e.term === pair.corrected);
  if (existing) {
    if (!existing.aliases.includes(pair.raw)) existing.aliases.push(pair.raw);
    existing.source = existing.source === "manual" ? "manual" : "auto_learned";
  } else {
    entries.push({
      term: pair.corrected,
      aliases: [pair.raw],
      type: "term",
      locked: false,
      weight: 1,
      source: "auto_learned",
    });
  }
  const savedGlossary = await saveGlossary({ entries }, glossaryPath);
  if (!savedGlossary.ok) return { ok: false, error: savedGlossary.error || "写入词典失败" };
  pair.dismissed = true;
  pair.updated_at = Date.now();
  await saveLearnPairs(state, filePath);
  return {
    ok: true,
    entries: savedGlossary.entries || entries,
    candidates: listLearnCandidates(filePath),
  };
}

/** 忽略候选：标记 dismissed，不再重复生成。 */
export async function dismissLearnCandidate(
  id: string, filePath?: string,
): Promise<{ ok: boolean; candidates?: LearnCandidate[]; error?: string }> {
  const state = loadLearnPairs(filePath);
  const pair = state.find((p) => learnPairId(p.raw, p.corrected) === id && isCandidatePair(p));
  if (!pair) return { ok: false, error: "候选不存在或已处理" };
  pair.dismissed = true;
  pair.updated_at = Date.now();
  const saved = await saveLearnPairs(state, filePath);
  if (!saved) return { ok: false, error: "写入学习记录失败" };
  return { ok: true, candidates: listLearnCandidates(filePath) };
}
