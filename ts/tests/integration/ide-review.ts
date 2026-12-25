/**
 * AI 改动审阅的功能验证（TS 单侧，不需要 Python）：
 * ai_diff 收集 / 解析宽松 JSON / review 调用模型 / git diff_text 三种 scope。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/ide-review.ts
 */
import { spawnSync } from "node:child_process";
import {
  mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-ide-review-"));
const dataDir = join(tmpRoot, "data");
const box = join(tmpRoot, "box");
const repo = join(tmpRoot, "repo");
mkdirSync(dataDir, { recursive: true });
mkdirSync(box, { recursive: true });
mkdirSync(repo, { recursive: true });
process.env.GM_DATA_DIR = dataDir;

let hits = 0;
let lastReq: Record<string, unknown> | null = null;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req: Request) {
    hits += 1;
    try { lastReq = await req.json() as Record<string, unknown>; } catch { lastReq = null; }
    return Response.json({
      choices: [{
        message: {
          role: "assistant",
          content: '```json\n{"summary":"改了 a.txt","risks":["风险一","风险二"],'
            + '"flow":"```mermaid\\nflowchart TD\\n  A-->B\\n```"}\n```',
        },
      }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
  },
});

let stampSeq = 0;
function writeConfig(cfg: Record<string, unknown>): void {
  const p = join(dataDir, "config.json");
  writeFileSync(p, JSON.stringify(cfg, null, 2), "utf8");
  const at = new Date(Date.now() + 1000 + stampSeq++ * 1000);
  utimesSync(p, at, at);
}
const CFG: Record<string, unknown> = {
  chat_api_key: "k",
  chat_url: `http://127.0.0.1:${stub.port}`,
  chat_model: "m",
  chat_kind: "openai",
  hybrid_mode: "off",
};
writeConfig(CFG);

const {
  aiDiff, buildReviewChunks, clearReviewCache, gitReviewFiles, hunksText, parseReview, review,
  reviewCacheStats, reviewPrepared, stripSecretGitDiff,
} = await import("../../apps/server/src/domain/ideReview.ts");
const { diffText } = await import("../../apps/server/src/domain/git.ts");
const { registerUndo, resetUndo } = await import(
  "../../apps/server/src/domain/agent/undoStore.ts"
);
const { snap } = await import("../../apps/server/src/domain/agent/writeTools.ts");
const { build } = await import("../../apps/server/src/domain/diffview.ts");

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

function git(args: string[]): string {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
  if ((r.status ?? -1) !== 0) throw new Error(`git ${args.join(" ")} 失败：${r.stderr}`);
  return String(r.stdout ?? "");
}

async function main(): Promise<void> {
  // ---- ai_diff ----
  resetUndo();
  const p = join(box, "a.txt");
  writeFileSync(p, "line1\nline2\n", "utf8");
  const op = snap(p);
  writeFileSync(p, "line1\nLINE2\n", "utf8");
  const token = registerUndo("s_review", [op], "改 a.txt") ?? "";
  const d = aiDiff(box, "s_review", [{ path: "a.txt", undo: token }]);
  const files = (d["files"] ?? []) as Record<string, unknown>[];
  check("ai_diff 成功", d["ok"] === true && d["label"] === "AI 改动 · 1 个文件"
    && d["skipped"] === 0, JSON.stringify({ label: d["label"], skipped: d["skipped"] }));
  check("ai_diff 统计", files.length === 1 && files[0]["adds"] === 1
    && files[0]["dels"] === 1, JSON.stringify(files));
  const text = String(d["text"]);
  check("ai_diff 文本", text.startsWith("### a.txt (+1 −1)")
    && text.includes("- line2") && text.includes("+ LINE2"), text);
  const miss = aiDiff(box, "s_review", [{ path: "a.txt", undo: "a_deadbeef00" }]);
  check("过期快照算 skipped", miss["ok"] === false && miss["skipped"] === 1
    && String(miss["error"]).includes("没有可审查"), JSON.stringify(miss));

  // ---- Phase 0：二进制 / 密钥文件不进入 AI 审阅 ----
  const binPath = join(box, "bin.dat");
  writeFileSync(binPath, Buffer.from([0, 1, 2, 3]));
  const binOp = snap(binPath);
  writeFileSync(binPath, Buffer.from([0, 1, 2, 4]));
  const binTok = registerUndo("s_review", [binOp], "改二进制") ?? "";
  const envPath = join(box, ".env");
  writeFileSync(envPath, "A=1\n", "utf8");
  const envOp = snap(envPath);
  writeFileSync(envPath, "A=2\n", "utf8");
  const envTok = registerUndo("s_review", [envOp], "改密钥") ?? "";
  const mixed = aiDiff(box, "s_review", [
    { path: "a.txt", undo: token }, { path: "bin.dat", undo: binTok }, { path: ".env", undo: envTok },
  ]);
  const mixedFiles = (mixed["files"] ?? []) as Array<Record<string, unknown>>;
  check("aiDiff 跳过二进制与密钥文件", mixed["ok"] === true && mixed["skipped"] === 2
    && mixedFiles.length === 1 && mixedFiles[0]["path"] === "a.txt",
  JSON.stringify({ skipped: mixed["skipped"], files: mixedFiles.map((x) => x["path"]) }));

  // ---- 解析宽松 JSON ----
  const ok = parseReview('说明 {"summary":"s","risks":"单条","flow":"```mermaid\\nflowchart LR\\n```"}');
  check("解析夹带说明", ok["summary"] === "s"
    && JSON.stringify(ok["risks"]) === JSON.stringify(["单条"])
    && ok["flow"] === "flowchart LR", JSON.stringify(ok));
  const bad = parseReview("就是一段摘要");
  check("非 JSON 当摘要", bad["summary"] === "就是一段摘要"
    && (bad["risks"] as unknown[]).length === 0, JSON.stringify(bad));
  const hunks = hunksText(build("a\nb\nc\n", "a\nB\nc\n", 3) as unknown as Record<string, unknown>);
  check("hunks 文本只留增删", hunks.includes("- b") && hunks.includes("+ B")
    && !hunks.includes("- a"), hunks);

  // ---- review 调模型 ----
  const res = await review("AI 改动 · 1 个文件", text);
  check("review 返回分块/缓存字段", res["ok"] === true && Number(res["chunks"]) >= 1
    && Number(res["cached"]) >= 0, JSON.stringify({ chunks: res["chunks"], cached: res["cached"] }));
  check("review 成功", res["ok"] === true && res["summary"] === "改了 a.txt"
    && (res["risks"] as unknown[]).length === 2
    && String(res["flow"]).startsWith("flowchart TD"), JSON.stringify(res));
  check("review 打了模型", hits === 1, String(hits));
  // Phase 4：<untrusted_data> 边界 + 结果缓存 + 按块调用
  const sentMsgs = ((lastReq?.["messages"] ?? []) as Array<{ role: string; content: string }>);
  const sentUser = sentMsgs.filter((m) => m.role === "user").map((m) => String(m.content || "")).join("\n");
  const sentSys = sentMsgs.filter((m) => m.role === "system").map((m) => String(m.content || "")).join("\n");
  check("审阅 prompt 包 <untrusted_data> 边界", sentUser.includes("<untrusted_data>")
    && sentUser.includes("</untrusted_data>") && sentUser.includes("- line2")
    && /不可信/.test(sentSys), JSON.stringify({ sys: sentSys.slice(0, 60), user: sentUser.slice(0, 80) }));
  const cached = await review("AI 改动 · 1 个文件", text);
  check("审阅结果命中缓存不重复请求", cached["ok"] === true && Number(cached["cached"]) === 1
    && hits === 1 && reviewCacheStats().hits >= 1,
  JSON.stringify({ cached: cached["cached"], hits, stats: reviewCacheStats() }));
  const longDiff = Array.from({ length: 900 }, (_, i) => `- old line ${i}\n+ new line ${i}`).join("\n");
  clearReviewCache();
  const beforeChunkHits = hits;
  const chunked = await review("AI 改动 · 分块", longDiff);
  const chunkHits = hits - beforeChunkHits;
  check("长 diff 按块调用模型且合并摘要", chunked["ok"] === true
    && Number(chunked["chunks"]) >= 2 && chunkHits === Number(chunked["chunks"])
    && /第 1\//.test(String(chunked["summary"])),
  JSON.stringify({ chunks: chunked["chunks"], hits: chunkHits, summary: String(chunked["summary"]).slice(0, 80) }));
  check("分块文本始终带不可信边界", ((lastReq?.["messages"] ?? []) as Array<{ role: string; content: string }>)
    .some((m) => m.role === "user" && /<untrusted_data>[\s\S]*<\/untrusted_data>/.test(String(m.content || ""))));
  const pureChunks = buildReviewChunks([
    { path: "a.txt", adds: 1, dels: 1, text: "x".repeat(60) },
    { path: "b.txt", adds: 1, dels: 1, text: "y".repeat(60) },
    { path: "c.txt", adds: 1, dels: 1, text: "z".repeat(60) },
  ], 120, 2);
  check("分块预算截断标记", pureChunks.chunks.length === 2 && pureChunks.truncated === true,
    JSON.stringify({ n: pureChunks.chunks.length, t: pureChunks.truncated }));
  // 回滚开关 GM_AI_REVIEW_V2=0：回到一次性直塞、不分块/不走缓存/无边界
  const hitsBeforeLegacy = hits;
  process.env.GM_AI_REVIEW_V2 = "0";
  const legacyRes = await reviewPrepared("legacy", [{ path: "x.txt", adds: 1, dels: 1, text: "-a\n+b" }]);
  delete process.env.GM_AI_REVIEW_V2;
  const legacyUser = ((lastReq?.["messages"] ?? []) as Array<{ role: string; content: string }>)
    .filter((m) => m.role === "user").map((m) => String(m.content || "")).join("\n");
  check("GM_AI_REVIEW_V2=0 回退旧单次审阅", legacyRes["ok"] === true && legacyRes["legacy"] === true
    && hits === hitsBeforeLegacy + 1 && !legacyUser.includes("<untrusted_data>"),
  JSON.stringify({ hits: hits - hitsBeforeLegacy, legacy: legacyRes["legacy"] }));
  const empty = await review("x", "");
  check("空 diff 报错", empty["ok"] === false && empty["error"] === "没有可审查的改动",
    JSON.stringify(empty));
  writeConfig({ ...CFG, chat_api_key: "" });
  const noKey = await review("x", "diff");
  check("无密钥报错", noKey["ok"] === false && noKey["error"] === "未配置接口密钥",
    JSON.stringify(noKey));
  writeConfig(CFG);

  // ---- git diff_text ----
  git(["init", "-q"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "tester"]);
  writeFileSync(join(repo, "a.txt"), "line1\nline2\n", "utf8");
  writeFileSync(join(repo, ".env"), "SECRET=0\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  writeFileSync(join(repo, "a.txt"), "line1\nLINE2\n", "utf8");
  writeFileSync(join(repo, "u.txt"), "new\n", "utf8");
  const work = await diffText(repo, "work");
  check("work 包含已跟踪与未跟踪", work["ok"] === true && work["scope"] === "work"
    && work["label"] === "未提交的改动"
    && JSON.stringify(work["files"]) === JSON.stringify(["a.txt", "u.txt"]),
  JSON.stringify(work["files"]));
  check("work 文本含补丁", String(work["text"]).includes("+LINE2")
    && String(work["text"]).includes("+new"), String(work["text"]).slice(0, 120));
  const none = await diffText(repo, "branch", "", "HEAD", "HEAD");
  check("branch 空差异", none["ok"] === true && none["label"] === "HEAD...HEAD"
    && String(none["text"]) === "" && (none["files"] as unknown[]).length === 0,
  JSON.stringify(none));
  let threw = "";
  try {
    await diffText(repo, "commit", "zz");
  } catch (e) {
    threw = (e as Error).message;
  }
  check("非法提交号报错", threw.includes("提交号不合法"), threw);
  const head = git(["rev-parse", "--short=12", "HEAD"]).trim();
  const one = await diffText(repo, "commit", head);
  check("commit 单个提交", one["ok"] === true && one["label"] === "提交 " + head
    && (one["files"] as unknown[]).includes("a.txt"), JSON.stringify(one["label"]));

  // 密钥文件块在交给模型前被剔除
  writeFileSync(join(repo, ".env"), "SECRET=2\n", "utf8");
  const rawGit = await diffText(repo, "work");
  const cleaned = stripSecretGitDiff(repo, rawGit);
  check("git diff 过滤密钥文件块",
    String(rawGit["text"]).includes("SECRET=2")
      && !String(cleaned["text"]).includes("SECRET=2")
      && !((cleaned["files"] as string[]) ?? []).includes(".env")
      && ((cleaned["files"] as string[]) ?? []).includes("a.txt"),
    JSON.stringify({ before: rawGit["files"], after: cleaned["files"], skipped: cleaned["skipped_secret"] }));
  // Phase 4：Git 范围审阅复用同一套密钥 / 二进制跳过 + 分块
  writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 3]));
  git(["add", "bin.dat"]);
  git(["commit", "-q", "-m", "add bin"]);
  writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 4]));
  writeFileSync(join(repo, "中文 路径.txt"), "中文改动一\n", "utf8");
  git(["add", "中文 路径.txt"]);
  git(["commit", "-q", "-m", "add cn"]);
  writeFileSync(join(repo, "中文 路径.txt"), "中文改动二\n", "utf8");
  const raw2 = await diffText(repo, "work");
  const picked = gitReviewFiles(repo, raw2["entries"] ?? []);
  check("Git 审阅复用跳过与结构化 hunk", picked.files.some((f) => f.path === "中文 路径.txt" && /中文改动二/.test(f.text))
    && picked.files.some((f) => f.path === "a.txt" && /\+\s*LINE2/.test(f.text))
    && picked.skippedFiles.some((s) => s.path === ".env" && s.reason === "secret")
    && picked.skippedFiles.some((s) => s.path === "bin.dat" && s.reason === "binary"),
  JSON.stringify({ files: picked.files.map((f) => f.path), skipped: picked.skippedFiles }));

  if (failures.length) {
    console.log("FAIL ide-review");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   ide-review");
  }
  console.log(`\n${failures.length ? 0 : 1}/1 通过`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

function cleanup(): void {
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
