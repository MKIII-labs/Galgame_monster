/**
 * IDE 内联补全的功能验证（TS 单侧，不需要 Python）：
 * 提示裁剪 / 结果清洗 / 候选拆分 / 限流与冷却 / 配置缺失。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/ide-complete.ts
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-ide-complete-"));
process.env.GM_DATA_DIR = dataDir;
mkdirSync(dataDir, { recursive: true });

type Dict = Record<string, unknown>;
let hits = 0;
const ANSWER = "print(1)\n---CANDIDATE---\nprint(2)";

const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch() {
    hits += 1;
    return Response.json({
      choices: [{ message: { role: "assistant", content: ANSWER } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
  },
});

const BASE_CFG: Dict = {
  chat_api_key: "k",
  chat_url: `http://127.0.0.1:${stub.port}`,
  chat_model: "m",
  chat_kind: "openai",
  light_model: "light-m",
  hybrid_mode: "off",
  ide_ai_complete: true,
};

let stampSeq = 0;
function writeConfig(cfg: Dict): void {
  const p = join(dataDir, "config.json");
  writeFileSync(p, JSON.stringify(cfg, null, 2), "utf8");
  const at = new Date(Date.now() + 1000 + stampSeq++ * 1000);
  utimesSync(p, at, at);
}

writeConfig(BASE_CFG);

const {
  buildMessages, cleanCompletion, parseCandidates, allow, noteResult, resetThrottle,
  completeCandidates,
} = await import("../../apps/server/src/domain/ideComplete.ts");

const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (!cond) failures.push(`${name}${detail ? "：" + detail : ""}`);
}

async function main(): Promise<void> {
  // ---- 提示构造 ----
  const longPrefix = "a".repeat(7000);
  const longSuffix = "b".repeat(3000);
  const msgs = buildMessages("src/a.py", "python", longPrefix, longSuffix, 8, 2);
  const sys = String(msgs[0]["content"]);
  const user = String(msgs[1]["content"]);
  check("系统提示含行数上限", sys.includes("最多 8 行"), sys.slice(0, 80));
  check("多候选提示含分隔行", sys.includes("---CANDIDATE---"));
  check("前文裁剪到 6000", user.includes("a".repeat(6000))
    && !user.includes("a".repeat(6001)));
  check("后文裁剪到 2000", user.includes("b".repeat(2000))
    && !user.includes("b".repeat(2001)));
  check("文件标签", user.startsWith("文件：src/a.py（python）"), user.slice(0, 40));
  const one = buildMessages("x", "", "p", "s", 8, 1);
  check("单候选不提示分隔行", !String(one[0]["content"]).includes("---CANDIDATE---"));

  // ---- 结果清洗 ----
  check("去围栏", cleanCompletion("```py\nx = 1\n```") === "x = 1");
  check("短重叠不裁（<8 字）", cleanCompletion("abc tail", "tail") === "abc tail");
  check("长重叠裁掉", cleanCompletion("abc" + "x".repeat(9), "x".repeat(9)) === "abc");
  check("后文短重复不裁", cleanCompletion("a)", ")") === "a)");
  check("限制行数", cleanCompletion("a\nb\nc", "", 2) === "a\nb");
  check("限制字符", cleanCompletion("x".repeat(50), "", 8, 20) === "x".repeat(20));
  check("空输出", cleanCompletion(" \n ") === "");

  // ---- 候选拆分 ----
  const cands = parseCandidates("a\n---CANDIDATE---\nb\n---CANDIDATE---\na", "", 8, 600, 2);
  check("拆分、去重、限个数", JSON.stringify(cands) === JSON.stringify(["a", "b"]),
    JSON.stringify(cands));

  // ---- 限流 ----
  resetThrottle();
  check("首次允许", allow("s1", 100) === true);
  check("间隔内拒绝", allow("s1", 100.2) === false);
  check("间隔后允许", allow("s1", 101) === true);
  resetThrottle();
  for (let i = 0; i < 5; i += 1) noteResult("s2", false, 300 + i * 0.1);
  check("连续失败进入冷却", allow("s2", 300.6) === false);
  check("冷却结束后允许", allow("s2", 361) === true);
  resetThrottle();
  noteResult("s3", false, 400);
  noteResult("s3", true, 400.1);
  check("成功清零失败计数", allow("s3", 400.2) === true
    && allow("s3", 400.3) === false);

  // ---- 真实调用（走桩模型） ----
  resetThrottle();
  const before = hits;
  const [texts, why] = await completeCandidates("a.py", "python", "print(", ")", null, 2);
  check("补全成功", why === "" && texts.length === 2
    && texts[0] === "print(1)" && texts[1] === "print(2)", JSON.stringify([texts, why]));
  check("打了模型", hits === before + 1, String(hits - before));
  check("限流接口可用", allow("s4", 500) === true && allow("s4", 500.1) === false);

  // ---- 配置缺失 ----
  writeConfig({ ...BASE_CFG, ide_ai_complete: false });
  const [offTexts, offWhy] = await completeCandidates("a.py", "python", "x", "", null, 1);
  check("关闭补全", offTexts.length === 0 && offWhy === "已关闭 AI 补全", offWhy);

  const noLight: Dict = { ...BASE_CFG };
  delete noLight["light_model"];
  writeConfig(noLight);
  const [, noLightWhy] = await completeCandidates("a.py", "python", "x", "", null, 1);
  check("未配置轻量模型", noLightWhy === "未配置轻量模型", noLightWhy);

  const noKey: Dict = { ...BASE_CFG, chat_api_key: "" };
  writeConfig(noKey);
  const [, noKeyWhy] = await completeCandidates("a.py", "python", "x", "", null, 1);
  check("未配置接口密钥", noKeyWhy === "未配置接口密钥", noKeyWhy);

  if (failures.length) {
    console.log("FAIL ide-complete");
    for (const f of failures) console.log("  - " + f);
  } else {
    console.log("ok   ide-complete");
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
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(2);
});
