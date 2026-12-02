/**
 * 数学竞技场（对齐 tests/test_math_arena.py 的行为规格）。
 * 在临时数据目录里跑，answer() 写入的观测记录不会碰真实 data/。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-math-test-"));
process.env.GM_DATA_DIR = dataDir;

// 其他单测文件可能先把 db.ts 指向自己的临时库；这里显式切回本文件的临时库，
// 避免 answer() 写观测时落在已删除的连接上。
const dbModule = await import("../../apps/server/src/domain/db.ts");
dbModule.configureDatabase(join(dataDir, "assistant.db"));

afterAll(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

type Dict = Record<string, unknown>;
const load = () => import("../../apps/server/src/domain/mathArena.ts");
const loadCore = () => import("../../apps/server/src/domain/mathCore.ts");

function correctValue(q: Dict): unknown {
  return q["kind"] === "tf" ? (q["answer"] ? "true" : "false") : q["answer"];
}

test("数论 / 秩 helper", async () => {
  const ma = await load();
  expect(ma.gcd(84, 132)).toBe(12);
  expect(ma.phi(36)).toBe(12);
  expect(ma.phi(97)).toBe(96);
  expect(ma.divisorCount(36)).toBe(9);
  expect(ma.divisorCount(97)).toBe(2);
  expect(ma.rank([[1, 2], [2, 4]])).toBe(1);
  expect(ma.rank([[1, 0], [0, 1]])).toBe(2);
  expect(ma.rank([[0, 0], [0, 0]])).toBe(0);
  expect(ma.rank([[1, 2, 3], [2, 4, 6], [0, 1, 1]])).toBe(2);
  expect(ma.argDegrees(1, 0)).toBe(0);
  expect(ma.argDegrees(0, 1)).toBe(90);
  expect(ma.argDegrees(-1, 0)).toBe(180);
  expect(ma.argDegrees(1, 1)).toBe(45);
  expect(ma.argDegrees(-1, -1)).toBe(-135);
});

test("概念题库结构完整，12 学科各 ≥6 题", async () => {
  const ma = await load();
  const core = await loadCore();
  const prompts = new Set<string>();
  for (const q of ma.CONCEPTS) {
    expect(String(q["subject"]) in core.SUBJECT_NAMES).toBe(true);
    expect(["tf", "counter"]).toContain(String(q["kind"]));
    expect(String(q["prompt"]).length).toBeGreaterThan(0);
    expect(String(q["explain"]).length).toBeGreaterThan(0);
    expect(String(q["skill"]).length).toBeGreaterThan(0);
    expect(prompts.has(String(q["prompt"]))).toBe(false);
    prompts.add(String(q["prompt"]));
    if (q["kind"] === "tf") {
      expect(typeof q["answer"]).toBe("boolean");
    } else {
      const ids = (q["options"] as Dict[]).map((o) => String(o["id"]));
      expect(ids.length).toBeGreaterThanOrEqual(3);
      expect(ids).toContain(String(q["answer"]));
    }
  }
  for (const subject of Object.keys(core.SUBJECT_NAMES)) {
    expect(ma.CONCEPTS.filter((q) => q["subject"] === subject).length)
      .toBeGreaterThanOrEqual(6);
  }
});

test("课程题库覆盖：15 门课各有 tf + counter + 生成器", async () => {
  const ma = await load();
  const core = await loadCore();
  expect(core.COURSE_ORDER.length).toBe(15);
  for (const course of core.COURSE_ORDER) {
    const items = ma.CONCEPTS.filter((q) => ma.conceptCourse(q) === course);
    expect(items.length).toBeGreaterThanOrEqual(6);
    expect(items.some((q) => q["kind"] === "tf")).toBe(true);
    expect(items.some((q) => q["kind"] === "counter")).toBe(true);
    expect(typeof ma.COURSE_GENERATORS[course]).toBe("function");
  }
});

test("对局题量固定且不泄露答案", async () => {
  const ma = await load();
  const core = await loadCore();
  for (const level of [1, 3, 5]) {
    for (let seed = 0; seed < 8; seed += 1) {
      const r = ma.newRound(level, 3, seed);
      const qs = r["questions"] as Dict[];
      expect(qs.length).toBe(core.QUESTION_COUNT);
      const kinds = qs.map((q) => q["kind"]);
      expect(kinds.filter((k) => k === "calc").length).toBe(3);
      expect(kinds.filter((k) => k === "tf").length).toBe(1);
      expect(kinds.filter((k) => k === "counter").length).toBe(1);
      const pub = ma.publicRound(r);
      expect("answer" in pub).toBe(false);
      for (const q of pub["questions"] as Dict[]) {
        expect("answer" in q).toBe(false);
        expect("explain" in q).toBe(false);
        expect(Object.values(core.SUBJECT_NAMES)).toContain(String(q["subject_name"]));
        if (q["kind"] === "counter") {
          expect((q["options"] as Dict[]).length).toBeGreaterThanOrEqual(3);
        }
        if (q["kind"] === "tf") {
          expect((q["options"] as Dict[]).map((o) => o["id"]))
            .toEqual(["true", "false"]);
        }
      }
      expect((pub["players"] as Dict[]).length).toBe(4);
    }
  }
});

test("计算题答案有限且带解析", async () => {
  const ma = await load();
  for (const level of [1, 3, 5]) {
    for (let seed = 0; seed < 40; seed += 1) {
      const r = ma.newRound(level, 3, seed);
      for (const q of r["questions"] as Dict[]) {
        if (q["kind"] !== "calc") continue;
        expect(Number.isFinite(Number(q["answer"]))).toBe(true);
        expect(String(q["explain"]).length).toBeGreaterThan(0);
      }
    }
  }
});

test("单课程 / 单学科过滤与展开", async () => {
  const ma = await load();
  const core = await loadCore();
  for (const course of core.COURSE_ORDER) {
    for (let seed = 0; seed < 5; seed += 1) {
      const r = ma.newRound(3, 3, seed, null, [course]);
      expect((r["questions"] as Dict[]).every((q) => q["course"] === course)).toBe(true);
      const pub = ma.publicRound(r);
      expect((pub["courses"] as Dict[]).map((c) => c["id"])).toEqual([course]);
    }
  }
  const analysis = ma.newRound(3, 3, 2, ["analysis"]);
  const courses = new Set((analysis["questions"] as Dict[]).map((q) => q["course"]));
  expect([...courses].every((c) => ["analysis1", "analysis2", "analysis3"].includes(String(c))))
    .toBe(true);
  expect(new Set((analysis["questions"] as Dict[]).map((q) => q["subject"])).size).toBe(1);
  const pubA = ma.publicRound(analysis);
  expect((pubA["subjects"] as Dict[]).map((s) => s["id"])).toEqual(["analysis"]);

  const algebra = ma.newRound(3, 3, 2, ["algebra"]);
  expect([...(new Set((algebra["questions"] as Dict[]).map((q) => q["course"])))]
    .every((c) => ["algebra1", "algebra2"].includes(String(c)))).toBe(true);

  const picked = ["probability", "ode", "modeling"];
  const subset = ma.newRound(4, 3, 5, null, picked);
  expect((subset["questions"] as Dict[]).every((q) => picked.includes(String(q["subject"]))))
    .toBe(true);

  const invalid = ma.newRound(2, 3, 1, null, ["no-such-course"]);
  expect((invalid["questions"] as Dict[]).length).toBe(5);
  const empty = ma.newRound(2, 3, 1, null, []);
  expect((empty["questions"] as Dict[]).length).toBe(5);
});

test("课程映射", async () => {
  const ma = await load();
  expect(ma.courseOf("analysis", "数列极限")).toBe("analysis1");
  expect(ma.courseOf("analysis", "级数")).toBe("analysis2");
  expect(ma.courseOf("analysis", "重积分")).toBe("analysis3");
  expect(ma.courseOf("algebra", "行列式")).toBe("algebra1");
  expect(ma.courseOf("algebra", "多项式")).toBe("algebra1");
  expect(ma.courseOf("algebra", "二次型")).toBe("algebra2");
});

test("答对 / 结算排名", async () => {
  const ma = await load();
  const r = ma.newRound(3, 3, 1);
  for (const q of r["questions"] as Dict[]) {
    const out = ma.answer(String(r["id"]), String(q["id"]), correctValue(q), 100);
    expect(out["correct"]).toBe(true);
    expect(Number(out["score"])).toBeGreaterThanOrEqual(100);
    const ai = out["ai"] as Dict[];
    expect(ai.length).toBe(3);
    for (const a of ai) {
      expect(String(a["reason"]).length).toBeGreaterThan(0);
      expect(Number.isInteger(Number(a["score"]))).toBe(true);
      expect(String(a["player_id"]).startsWith("ai_")).toBe(true);
    }
  }
  const fin = ma.finish(String(r["id"]));
  expect(fin["correct"]).toBe(5);
  expect(Number(fin["score"])).toBeGreaterThan(0);
  expect(fin["rank"]).toBe(1);
});

test("错答 / 重复提交 / 未答完 / 未知题目", async () => {
  const ma = await load();
  const r = ma.newRound(2, 3, 2);
  const q = (r["questions"] as Dict[]).find((x) => x["kind"] === "calc") as Dict;
  const wrong = ma.answer(String(r["id"]), String(q["id"]), "not-a-number", 1000);
  expect(wrong["correct"]).toBe(false);
  expect(wrong["score"]).toBe(0);
  expect(() => ma.answer(String(r["id"]), String(q["id"]), q["answer"], 1000)).toThrow();
  expect(() => ma.finish(String(r["id"]))).toThrow();
  expect(() => ma.answer("nope", "q1", 1, 0)).toThrow();
  expect(() => ma.answer(String(r["id"]), "q9", 1, 0)).toThrow();
});

test("整数精确、小数保留部分分", async () => {
  const ma = await load();
  const findCalc = (exact: boolean) => {
    for (let seed = 0; seed < 80; seed += 1) {
      const r = ma.newRound(3, 3, seed);
      for (const q of r["questions"] as Dict[]) {
        if (q["kind"] === "calc" && ma.isExactInt(q["answer"]) === exact) return { r, q };
      }
    }
    return null;
  };
  const intCase = findCalc(true);
  expect(intCase).not.toBeNull();
  const intOut = ma.answer(String(intCase!.r["id"]), String(intCase!.q["id"]),
    Number(intCase!.q["answer"]) + 0.4, 1000);
  expect(intOut["correct"]).toBe(false);
  expect(intOut["score"]).toBe(0);

  const decCase = findCalc(false);
  expect(decCase).not.toBeNull();
  const near = Number(decCase!.q["answer"]) * 1.05;
  const decOut = ma.answer(String(decCase!.r["id"]), String(decCase!.q["id"]), near, 1000);
  expect(decOut["correct"]).toBe(false);
  expect(Number(decOut["score"])).toBeGreaterThan(0);
  expect(Number(decOut["score"])).toBeLessThan(100);
});

test("AI 整数答对时给精确值；答错不泄露解析", async () => {
  const ma = await load();
  let checked = 0;
  for (let seed = 0; seed < 40; seed += 1) {
    const r = ma.newRound(3, 3, seed);
    const q = (r["questions"] as Dict[]).find(
      (x) => x["kind"] === "calc" && ma.isExactInt(x["answer"]),
    );
    if (!q) continue;
    const out = ma.answer(String(r["id"]), String(q["id"]), q["answer"], 500);
    for (const a of out["ai"] as Dict[]) {
      if (a["correct"]) {
        checked += 1;
        expect(Number(a["value"])).toBe(Number(q["answer"]));
      }
    }
    ma.resetStore();
  }
  expect(checked).toBeGreaterThan(0);

  let leak = false;
  for (let seed = 0; seed < 20 && !leak; seed += 1) {
    const r = ma.newRound(2, 3, seed);
    const q = (r["questions"] as Dict[]).find((x) => x["kind"] !== "calc") as Dict;
    if (!q) continue;
    const out = ma.answer(String(r["id"]), String(q["id"]), correctValue(q), 500);
    for (const a of out["ai"] as Dict[]) {
      if (!a["correct"] && String(a["reason"]).includes(String(q["explain"]))) leak = true;
    }
    ma.resetStore();
  }
  expect(leak).toBe(false);
});

test("level 夹紧；AI 正确率随 level 上升", async () => {
  const ma = await load();
  expect(ma.newRound(99, 3, 5)["level"]).toBe(5);
  expect(ma.newRound(-3, 3, 5)["level"]).toBe(1);
  expect(ma.newRound("x", 3, 5)["level"]).toBe(3);

  const accuracy = (level: number) => {
    let hits = 0;
    let total = 0;
    for (let seed = 0; seed < 30; seed += 1) {
      const r = ma.newRound(level, 3, seed);
      for (const q of r["questions"] as Dict[]) {
        const out = ma.answer(String(r["id"]), String(q["id"]), correctValue(q), 5000);
        for (const a of out["ai"] as Dict[]) {
          total += 1;
          if (a["correct"]) hits += 1;
        }
      }
      ma.resetStore();
    }
    return hits / total;
  };
  expect(accuracy(5)).toBeGreaterThan(accuracy(1) + 0.05);
});

test("提示 / 步骤 / 场景可用；publicRound 不泄露 ai_hint", async () => {
  const ma = await load();
  const r = ma.newRound(3, 3, 11, null, ["probability", "ode", "complex"]);
  const pub = ma.publicRound(r);
  for (const q of r["questions"] as Dict[]) {
    const pq = (pub["questions"] as Dict[]).find((x) => x["id"] === q["id"]) as Dict;
    expect((pq["hints"] as string[]).length).toBeGreaterThanOrEqual(1);
    expect((pq["hints"] as string[]).length).toBeLessThanOrEqual(2);
    expect("answer" in pq).toBe(false);
    expect("explain" in pq).toBe(false);
    expect("ai_hint" in pq).toBe(false);
    const out = ma.answer(String(r["id"]), String(q["id"]), correctValue(q), 100);
    expect((out["steps"] as string[]).length).toBeGreaterThanOrEqual(1);
    expect(String(out["exam_tip"]).length).toBeGreaterThan(0);
  }
});

test("lpMax 与暴力枚举一致", async () => {
  const ma = await load();
  const core = await loadCore();
  const rng = new core.RNG(2026);
  for (let i = 0; i < 80; i += 1) {
    const aCap = rng.randint(1, 12);
    const bCap = rng.randint(1, 12);
    const sCap = rng.randint(Math.max(aCap, bCap), aCap + bCap);
    const p = rng.randint(1, 10);
    const q = rng.randint(1, 10);
    const [, val] = ma.lpMax(aCap, bCap, sCap, p, q);
    let brute = 0;
    for (let x = 0; x <= aCap; x += 1) {
      for (let y = 0; y <= bCap; y += 1) {
        if (x + y <= sCap) brute = Math.max(brute, p * x + q * y);
      }
    }
    expect(val).toBe(brute);
  }
});

test("decorate 给旧知识点补提示与场景", async () => {
  const ma = await load();
  const q = ma.decorate({
    kind: "calc", subject: "number", skill: "最大公因数",
    explain: "用辗转相除。", hints: [],
  });
  expect((q["hints"] as string[])[0]).toContain("辗转");
  expect(String(q["scene"]).length).toBeGreaterThan(0);
});

test("期末卷：题量分布 / 单课程 / 去重 / 不泄露答案", async () => {
  const ma = await load();
  expect(ma.paperMix(10)).toEqual([7, 2, 1]);
  expect(ma.paperMix(15)).toEqual([10, 3, 2]);
  expect(ma.paperMix(20)).toEqual([13, 4, 3]);
  expect((ma.paperMix(15) as number[]).reduce((a, b) => a + b, 0)).toBe(15);

  for (const course of ["analysis1", "algebra2", "probability", "modeling"]) {
    const p = ma.newPaper(course, 10, 90, 3, "", 123);
    expect(Number(p["count"])).toBeGreaterThanOrEqual(5);
    const qs = p["questions"] as Dict[];
    expect(qs.every((q) => q["course"] === course)).toBe(true);
    const prompts = qs.map((q) => q["prompt"]);
    expect(new Set(prompts).size).toBe(prompts.length);
    for (const q of qs) {
      expect("answer" in q).toBe(false);
      expect("explain" in q).toBe(false);
      expect("hints" in q).toBe(false);
    }
  }
  expect(() => ma.newPaper("no-such-course", 10)).toThrow();
});

test("期末卷判分：空答案 0 分；元信息与能力表", async () => {
  const ma = await load();
  const core = await loadCore();
  const p = ma.newPaper("probability", 10, 90, 3, "", 8);
  const out = ma.gradePaper(p["paper_id"], [], 0);
  expect(out["correct"]).toBe(0);
  expect(out["score"]).toBe(0);
  expect(Number(out["total"])).toBeGreaterThanOrEqual(5);
  expect((out["by_skill"] as Dict[]).length).toBeGreaterThan(0);

  const meta = ma.paperMeta();
  expect((meta["courses"] as Dict[]).length).toBe(15);
  expect(meta["default_count"]).toBe(15);

  const abilities = core.abilityMeta();
  expect((abilities["abilities"] as Dict[]).length).toBe(8);
  expect((abilities["skills"] as Dict)["数列极限"]).toBe("method");
});

test("证明题：元信息不泄露 outline；太短抛错", async () => {
  const ma = await load();
  const meta = ma.proofMeta("analysis1");
  const proofs = meta["proofs"] as Dict[];
  expect(proofs.length).toBeGreaterThan(0);
  for (const p of proofs) {
    expect("outline" in p).toBe(false);
    expect(String(p["prompt"]).length).toBeGreaterThan(0);
    expect(String(p["skill"]).length).toBeGreaterThan(0);
  }
  await expect(ma.gradeProof("pf_analysis_sqrt2", "反证")).rejects.toThrow();
  await expect(ma.gradeProof("no-such-proof", "这是一个足够长的证明尝试文本。")).rejects
    .toThrow();
});
