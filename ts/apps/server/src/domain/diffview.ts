/**
 * 行级 diff（以及它依赖的 difflib.SequenceMatcher，
 * autojunk=False 的 Ratcliff/Obershelp 算法）。
 *
 * 前端展示的是「变更前整块在上、变更后整块在下」，未改动的上下文行也属于块，
 * 因此每行还要带种类（ctx / del / ins）。
 */
import { intOf as intOr } from "@gm/shared/util";
// 超大文件不做逐行对齐：这种规模下把界面拖住。
// 40000 = 两边行数之和；实测 ~1.3 万行的 NOTES.md（两边合计 ~2.6 万行）逐行 diff 只需约 140ms，
// 而旧上限 20000 会让它退化成「整篇一块」，前端等于看不到具体改了哪几行。
export const MAX_LINES = 40000;
/** 单次 diff 的匹配计算预算：大量重复行会让 SequenceMatcher 退化成平方级。 */
const MATCH_STEP_LIMIT = 12_000_000;
type Tag = "equal" | "replace" | "delete" | "insert";
type Op = [Tag, number, number, number, number];
class DiffBudgetExceeded extends Error {}
function linesOf(text: unknown): string[] {
  const t = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!t) return [];
  return t.split("\n");
}
/** Python difflib.SequenceMatcher（无 junk、autojunk=False）的最小移植。 */
class SequenceMatcher {
  private a: string[];
  private b: string[];
  private b2j: Map<string, number[]>;
  private steps = 0;
  constructor(a: string[], b: string[]) {
    this.a = a;
    this.b = b;
    this.b2j = new Map();
    b.forEach((ch, j) => {
      const list = this.b2j.get(ch);
      if (list) list.push(j);
      else this.b2j.set(ch, [j]);
    });
  }
  private findLongestMatch(alo: number, ahi: number, blo: number, bhi: number,): [number, number, number] {
    const a = this.a;
    const b = this.b;
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i += 1) {
      const newj2len = new Map<number, number>();
      for (const j of this.b2j.get(a[i]) ?? []) {
        this.steps += 1;
        if (this.steps > MATCH_STEP_LIMIT) throw new DiffBudgetExceeded();
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        newj2len.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = newj2len;
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti -= 1;
      bestj -= 1;
      bestsize += 1;
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) {
      bestsize += 1;
    }
    return [besti, bestj, bestsize];
  }
  getMatchingBlocks(): Array<[number, number, number]> {
    const la = this.a.length;
    const lb = this.b.length;
    const queue: Array<[number, number, number, number]> = [[0, la, 0, lb]];
    const blocks: Array<[number, number, number]> = [];
    while (queue.length) {
      const [alo, ahi, blo, bhi] = queue.pop() as [number, number, number, number];
      const match = this.findLongestMatch(alo, ahi, blo, bhi);
      const [i, j, k] = match;
      if (k) {
        blocks.push(match);
        if (alo < i && blo < j) queue.push([alo, i, blo, j]);
        if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
      }
    }
    blocks.sort((x, y) => (x[0] - y[0]) || (x[1] - y[1]) || (x[2] - y[2]));
    const merged: Array<[number, number, number]> = [];
    for (const [i, j, k] of blocks) {
      const last = merged[merged.length - 1];
      if (last && i === last[0] + last[2] && j === last[1] + last[2]) {
        last[2] += k;
      } else {
        merged.push([i, j, k]);
      }
    }
    merged.push([la, lb, 0]);
    return merged;
  }
  getOpcodes(): Op[] {
    let i = 0;
    let j = 0;
    const out: Op[] = [];
    for (const [ai, bj, size] of this.getMatchingBlocks()) {
      let tag: Tag | "" = "";
      if (i < ai && j < bj) tag = "replace";
      else if (i < ai) tag = "delete";
      else if (j < bj) tag = "insert";
      if (tag) out.push([tag, i, ai, j, bj]);
      i = ai + size;
      j = bj + size;
      if (size) out.push(["equal", ai, i, bj, j]);
    }
    return out;
  }
}
interface DiffHunk {
  old_start: number;
  new_start: number;
  old: string[];
  new: string[];
  old_kinds: string[];
  new_kinds: string[];
  gap_before: number;
}
interface DiffResult {
  hunks: DiffHunk[];
  adds: number;
  dels: number;
  old_total: number;
  new_total: number;
  gap_after: number;
}
function whole(a: string[], b: string[]): DiffResult {
  return {
    hunks: [{
      old_start: 1, new_start: 1, old: a, new: b, old_kinds: a.map(() => "del"), new_kinds: b.map(() => "ins"),
      gap_before: 0,
    }], adds: b.length, dels: a.length, old_total: a.length, new_total: b.length, gap_after: 0,
  };
}
/** 预算耗尽时的退化 diff：保留公共前后缀，中间整块按替换展示。 */
function coarse(a: string[], b: string[], ak: string[], bk: string[], ctx: number, statOnly: boolean): DiffResult {
  let pre = 0;
  while (pre < a.length && pre < b.length && ak[pre] === bk[pre]) pre += 1;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && ak[a.length - 1 - suf] === bk[b.length - 1 - suf]) suf += 1;
  const aMidEnd = a.length - suf;
  const bMidEnd = b.length - suf;
  const adds = bMidEnd - pre;
  const dels = aMidEnd - pre;
  if (!adds && !dels) {
    return {
      hunks: [], adds: 0, dels: 0, old_total: a.length, new_total: b.length, gap_after: 0,
    };
  }
  if (statOnly) {
    return {
      hunks: [], adds, dels, old_total: a.length, new_total: b.length, gap_after: 0,
    };
  }
  const i1 = Math.max(0, pre - ctx);
  const i2 = Math.min(a.length, aMidEnd + ctx);
  const j1 = Math.max(0, pre - ctx);
  const j2 = Math.min(b.length, bMidEnd + ctx);
  const ok = new Array<string>(i2 - i1).fill("ctx");
  const nk = new Array<string>(j2 - j1).fill("ctx");
  for (let k = pre; k < aMidEnd; k += 1) ok[k - i1] = "del";
  for (let k = pre; k < bMidEnd; k += 1) nk[k - j1] = "ins";
  return {
    hunks: [{
      old_start: i1 + 1, new_start: j1 + 1, old: a.slice(i1, i2), new: b.slice(j1, j2), old_kinds: ok, new_kinds: nk,
      gap_before: i1,
    }], adds, dels, old_total: a.length, new_total: b.length, gap_after: a.length - i2,
  };
}
export interface DiffBuildOptions {
  /** 忽略行内空白差异（比较时归一化，展示行仍用原文）。 */
  ignoreWhitespace?: boolean;
  /** 自定义比较键（默认原行）；用于未来更多规范化选项。 */
  normalize?: (line: string) => string;
  /** 覆盖默认 MAX_LINES（仅 DiffService 分级用）。 */
  maxLines?: number;
}
function normalizeLine(s: string): string {
  return s.replace(/[ \t]+/g, " ").trim();
}
/** 返回 {hunks, adds, dels, old_total, new_total, gap_after}。 */
export function build(oldText: string, newText: string, context: unknown = 3, statOnly = false,
  options?: DiffBuildOptions,): DiffResult {
  const a = linesOf(oldText);
  const b = linesOf(newText);
  const ctx = Math.max(0, intOr(context, 3));
  const maxLines = Math.max(1, intOr(options?.maxLines, MAX_LINES));
  const norm = options?.normalize ?? (options?.ignoreWhitespace ? normalizeLine : null);
  const ak = norm ? a.map(norm) : a;
  const bk = norm ? b.map(norm) : b;
  if (a.length + b.length > maxLines) {
    if (statOnly) {
      return {
        hunks: [], adds: b.length, dels: a.length, old_total: a.length, new_total: b.length, gap_after: 0,
      };
    }
    return whole(a, b);
  }
  let ops: Op[];
  try {
    const sm = new SequenceMatcher(ak, bk);
    ops = sm.getOpcodes().filter((op) => op[0] !== "equal") as Op[];
  } catch (err) {
    if (!(err instanceof DiffBudgetExceeded)) throw err;
    return coarse(a, b, ak, bk, ctx, statOnly);
  }
  let adds = 0;
  let dels = 0;
  for (const op of ops) {
    adds += op[4] - op[3];
    dels += op[2] - op[1];
  }
  if (!ops.length) {
    return {
      hunks: [], adds: 0, dels: 0, old_total: a.length, new_total: b.length, gap_after: 0,
    };
  }
  if (statOnly) {
    return {
      hunks: [], adds, dels, old_total: a.length, new_total: b.length, gap_after: 0,
    };
  }
  // 相邻改动之间未改动的行不多于 2*context 就并成一块，避免碎成一堆小块
  const groups: Op[][] = [];
  for (const op of ops) {
    const lastGroup = groups[groups.length - 1];
    const last = lastGroup ? lastGroup[lastGroup.length - 1] : null;
    if (last && op[1] - last[2] <= ctx * 2 && op[3] - last[4] <= ctx * 2) {
      lastGroup.push(op);
    } else {
      groups.push([op]);
    }
  }
  const out: DiffHunk[] = [];
  let prevOldEnd = 0;
  for (const g of groups) {
    const i1 = Math.max(0, g[0][1] - ctx);
    const i2 = Math.min(a.length, g[g.length - 1][2] + ctx);
    const j1 = Math.max(0, g[0][3] - ctx);
    const j2 = Math.min(b.length, g[g.length - 1][4] + ctx);
    const ok = new Array<string>(i2 - i1).fill("ctx");
    const nk = new Array<string>(j2 - j1).fill("ctx");
    for (const [, oi1, oi2, nj1, nj2] of g) {
      for (let k = oi1; k < oi2; k += 1) ok[k - i1] = "del";
      for (let k = nj1; k < nj2; k += 1) nk[k - j1] = "ins";
    }
    out.push({
      old_start: i1 + 1, new_start: j1 + 1, old: a.slice(i1, i2), new: b.slice(j1, j2), old_kinds: ok, new_kinds: nk,
      gap_before: i1 - prevOldEnd,
    });
    prevOldEnd = i2;
  }
  return {
    hunks: out, adds, dels, old_total: a.length, new_total: b.length, gap_after: a.length - prevOldEnd,
  };
}
