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
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    hits += 1;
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

const { aiDiff, parseReview, hunksText, review } = await import(
  "../../apps/server/src/domain/ideReview.ts"
);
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
  check("review 成功", res["ok"] === true && res["summary"] === "改了 a.txt"
    && (res["risks"] as unknown[]).length === 2
    && String(res["flow"]).startsWith("flowchart TD"), JSON.stringify(res));
  check("review 打了模型", hits === 1, String(hits));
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
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  writeFileSync(join(repo, "a.txt"), "line1\nLINE2\n", "utf8");
  writeFileSync(join(repo, "u.txt"), "new\n", "utf8");
  const work = diffText(repo, "work");
  check("work 包含已跟踪与未跟踪", work["ok"] === true && work["scope"] === "work"
    && work["label"] === "未提交的改动"
    && JSON.stringify(work["files"]) === JSON.stringify(["a.txt", "u.txt"]),
  JSON.stringify(work["files"]));
  check("work 文本含补丁", String(work["text"]).includes("+LINE2")
    && String(work["text"]).includes("+new"), String(work["text"]).slice(0, 120));
  const none = diffText(repo, "branch", "", "HEAD", "HEAD");
  check("branch 空差异", none["ok"] === true && none["label"] === "HEAD...HEAD"
    && String(none["text"]) === "" && (none["files"] as unknown[]).length === 0,
  JSON.stringify(none));
  let threw = "";
  try {
    diffText(repo, "commit", "zz");
  } catch (e) {
    threw = (e as Error).message;
  }
  check("非法提交号报错", threw.includes("提交号不合法"), threw);
  const head = git(["rev-parse", "--short=12", "HEAD"]).trim();
  const one = diffText(repo, "commit", head);
  check("commit 单个提交", one["ok"] === true && one["label"] === "提交 " + head
    && (one["files"] as unknown[]).includes("a.txt"), JSON.stringify(one["label"]));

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
