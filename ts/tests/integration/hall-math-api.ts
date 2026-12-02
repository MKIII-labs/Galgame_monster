/**
 * 数学竞技场接口验证（TS 单侧）：题库元信息 / 对局闭环 / 期末卷 / 证明评分。
 * 模型评分用进程内桩；无密钥时证明评分走 degraded。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/hall-math-api.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "math-token";
const tmpRoot = mkdtempSync(join(tmpdir(), "gm-math-"));
const dataDir = resolve(tmpRoot, "data");
const configPath = resolve(dataDir, "config.json");
mkdirSync(dataDir, { recursive: true });
writeFileSync(configPath, JSON.stringify({ chat_api_key: "" }, null, 2), "utf8");

const stub = Bun.serve({
  port: 0,
  async fetch(req) {
    await req.json();
    return Response.json({
      choices: [{
        message: {
          role: "assistant",
          content: JSON.stringify({
            score: 85,
            verdict: "基本通过",
            steps: [{ point: "反证", status: "有", comment: "思路正确" }],
            missing: [],
            suggestions: ["补一句 p、q 互素的理由"],
            confidence: "高",
          }),
        },
      }],
      usage: { prompt_tokens: 20, completion_tokens: 30 },
    });
  },
});

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: { ...process.env, GM_PORT: "0", GM_TOKEN: TOKEN, GM_DATA_DIR: dataDir },
  stdout: "pipe",
  stderr: "inherit",
});

async function waitPort(): Promise<number> {
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const m = /serving (\d+)/.exec(buf);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`server 未就绪：\n${buf}`);
}

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function post(base: string, path: string, body: Dict = {}): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

function dummyValue(q: Dict): unknown {
  if (q["kind"] === "tf") return "false";
  if (q["kind"] === "counter") {
    const opts = (q["options"] as Dict[]) ?? [];
    return opts[0]?.["id"] ?? "a";
  }
  return "0";
}

async function main(): Promise<void> {
  const base = `http://127.0.0.1:${await waitPort()}`;

  // ---------------------------------------------------------------- 元信息
  const abilities = await post(base, "/api/hall/math/abilities");
  check("8 维能力表", abilities["ok"] === true
    && (abilities["abilities"] as Dict[]).length === 8
    && (abilities["skills"] as Dict)?.["数列极限"] === "method",
  JSON.stringify(abilities).slice(0, 200));

  const paperMeta = await post(base, "/api/hall/math/paper/meta");
  check("期末卷元信息", paperMeta["ok"] === true
    && (paperMeta["courses"] as Dict[]).length === 15
    && paperMeta["default_count"] === 15, JSON.stringify(paperMeta).slice(0, 200));

  const proofs = await post(base, "/api/hall/math/proofs", { course: "analysis1" });
  const proofItems = (proofs["proofs"] as Dict[]) ?? [];
  check("证明题列表", proofs["ok"] === true && proofItems.length > 0
    && proofItems.every((p) => !("outline" in p)), JSON.stringify(proofs).slice(0, 200));

  // ---------------------------------------------------------------- 对局闭环
  const created = await post(base, "/api/hall/math/new", {
    level: 3, courses: ["probability"],
  });
  const round = (created["round"] as Dict) ?? {};
  const questions = (round["questions"] as Dict[]) ?? [];
  check("开一局", created["ok"] === true && questions.length === 5
    && questions.every((q) => q["course"] === "probability")
    && questions.every((q) => !("answer" in q) && !("explain" in q) && !("ai_hint" in q))
    && questions.every((q) => ((q["hints"] as string[]) ?? []).length >= 1)
    && (round["players"] as Dict[]).length === 4
    && (round["subjects"] as Dict[])[0]?.["id"] === "probability",
  JSON.stringify(created).slice(0, 400));
  const rid = String(round["id"] ?? "");

  const first = questions[0];
  const firstAns = await post(base, "/api/hall/math/answer", {
    round_id: rid, qid: first["id"], value: dummyValue(first), elapsed_ms: 800,
  });
  check("提交答案", firstAns["ok"] === true
    && (firstAns["ai"] as Dict[]).length === 3
    && typeof firstAns["correct"] === "boolean"
    && Array.isArray(firstAns["steps"]) && String(firstAns["exam_tip"]).length > 0,
  JSON.stringify(firstAns).slice(0, 300));

  const dup = await post(base, "/api/hall/math/answer", {
    round_id: rid, qid: first["id"], value: "0", elapsed_ms: 100,
  });
  check("重复作答被拒绝", dup["__status"] === 400
    && dup["error"] === "这道题已经答过了", JSON.stringify(dup));

  const early = await post(base, "/api/hall/math/finish", { round_id: rid });
  check("未答完不能结算", early["__status"] === 400
    && early["error"] === "还有题目没答完", JSON.stringify(early));

  for (const q of questions.slice(1)) {
    await post(base, "/api/hall/math/answer", {
      round_id: rid, qid: q["id"], value: dummyValue(q), elapsed_ms: 500,
    });
  }
  const finished = await post(base, "/api/hall/math/finish", { round_id: rid });
  const players = (finished["players"] as Dict[]) ?? [];
  check("结算排名", finished["ok"] === true && finished["total"] === 5
    && players.length === 4 && players.every((p, i) => p["rank"] === i + 1)
    && Array.isArray(finished["by_skill"]) && Array.isArray(finished["by_ability"]),
  JSON.stringify(finished).slice(0, 400));

  const unknown = await post(base, "/api/hall/math/answer", {
    round_id: "nope", qid: "q1", value: 1,
  });
  check("对局不存在", unknown["__status"] === 400
    && String(unknown["error"]).includes("对局已过期"), JSON.stringify(unknown));

  const fallback = await post(base, "/api/hall/math/new", { level: 2, courses: ["nope"] });
  check("非法课程回落到全部", fallback["ok"] === true
    && ((fallback["round"] as Dict)?.["questions"] as Dict[]).length === 5,
  JSON.stringify(fallback).slice(0, 200));

  // ---------------------------------------------------------------- 期末卷
  const paper = await post(base, "/api/hall/math/paper/new", {
    course: "probability", count: 10, duration: 30, level: 3,
  });
  const paperQs = (paper["questions"] as Dict[]) ?? [];
  check("生成期末卷", paper["ok"] === true && paperQs.length >= 5
    && paperQs.every((q) => q["course"] === "probability")
    && paperQs.every((q) => !("answer" in q) && !("explain" in q) && !("hints" in q))
    && new Set(paperQs.map((q) => q["prompt"])).size === paperQs.length,
  JSON.stringify(paper).slice(0, 300));

  const badCourse = await post(base, "/api/hall/math/paper/new", { course: "nope" });
  check("期末卷拒绝未知课程", badCourse["__status"] === 400
    && badCourse["error"] === "请选择一门课程", JSON.stringify(badCourse));

  const graded = await post(base, "/api/hall/math/paper/grade", {
    paper_id: paper["paper_id"], answers: [], time_ms: 0,
  });
  check("空答案判分", graded["ok"] === true && graded["correct"] === 0
    && graded["score"] === 0 && Number(graded["total"]) >= 5
    && ((graded["by_skill"] as Dict[]) ?? []).length > 0,
  JSON.stringify(graded).slice(0, 300));

  const badPaper = await post(base, "/api/hall/math/paper/grade", { paper_id: "nope" });
  check("未知试卷", badPaper["__status"] === 400
    && String(badPaper["error"]).includes("试卷已过期"), JSON.stringify(badPaper));

  // ---------------------------------------------------------------- 证明评分
  const short = await post(base, "/api/hall/math/proof/grade", {
    proof_id: "pf_analysis_sqrt2", text: "反证",
  });
  check("证明太短", short["__status"] === 400
    && String(short["error"]).includes("太短"), JSON.stringify(short));

  const noModel = await post(base, "/api/hall/math/proof/grade", {
    proof_id: "pf_analysis_sqrt2",
    text: "反设根号 2 等于 p/q，平方后推出 p 和 q 都为偶数，与互素矛盾。",
  });
  check("无模型时降级", noModel["ok"] === true && noModel["degraded"] === true
    && noModel["score"] === null
    && ((noModel["outline"] as string[]) ?? []).length > 0,
  JSON.stringify(noModel).slice(0, 300));

  writeFileSync(configPath, JSON.stringify({
    chat_api_key: "stub-key",
    chat_url: `http://127.0.0.1:${stub.port}/v1`,
    chat_model: "stub-model",
  }, null, 2), "utf8");

  const gradedProof = await post(base, "/api/hall/math/proof/grade", {
    proof_id: "pf_analysis_sqrt2",
    text: "反设根号 2 等于 p/q，平方后推出 p 和 q 都为偶数，与互素矛盾。",
  });
  check("模型步骤评分", gradedProof["ok"] === true && gradedProof["degraded"] === false
    && gradedProof["score"] === 85 && gradedProof["verdict"] === "基本通过"
    && ((gradedProof["steps"] as Dict[]) ?? []).length === 1,
  JSON.stringify(gradedProof).slice(0, 300));

  if (failures.length) {
    console.log("FAIL hall-math-api");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   hall-math-api");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    stub.stop(true);
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
