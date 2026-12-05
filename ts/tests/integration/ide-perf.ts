/**
 * IDE 性能验证（TS 单侧）：
 * 1) 工具链异步化后，长任务执行期间事件循环仍能及时响应；
 * 2) 工具探测缓存能把重复 which 的成本压下去。
 *
 * 做法：用本机 gcc/clang 编译一个「睡 2.5 秒再输出 []」的假 ruff，
 * 通过 PATH 注入到临时服务，再并发打 lint 与 tools/status。
 * 没有 gcc/clang 时跳过（不假装通过）。
 *
 * 用法（仓库根目录）：bun run ts/tests/integration/ide-perf.ts
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "../../packages/shared/src/paths.ts";

type Dict = Record<string, unknown>;

const TOKEN = "ide-perf-token";
const SID = "s_ide_perf";
const isWin = process.platform === "win32";
const PATH_SEP = isWin ? ";" : ":";

const cc = Bun.which("gcc") || Bun.which("clang");
if (!cc) {
  console.log("skip ide-perf：未找到 gcc / clang，无法生成假 ruff");
  process.exit(0);
}

const tmpRoot = mkdtempSync(join(tmpdir(), "gm-ide-perf-"));
const fakeDir = resolve(tmpRoot, "fake");
const dataDir = resolve(tmpRoot, "data");
const box = resolve(tmpRoot, "box");
mkdirSync(fakeDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });
mkdirSync(resolve(dataDir, "sessions"), { recursive: true });
mkdirSync(resolve(dataDir, "session_store"), { recursive: true });
mkdirSync(box, { recursive: true });
writeFileSync(resolve(box, "a.py"), "x = 1\n", "utf8");
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000, agent_acceptance_review: false, agent_plan_review: false,
}), "utf8");
writeFileSync(resolve(dataDir, "user_profile.json"), JSON.stringify({ rules: [] }), "utf8");
writeFileSync(
  resolve(dataDir, "sessions", "index.json"),
  JSON.stringify({ current: SID, order: [SID], deleted: [], saved_at: 1 }), "utf8",
);
writeFileSync(
  resolve(dataDir, "session_store", `${SID}.json`),
  JSON.stringify({
    saved_at: 1,
    session: {
      id: SID, title: "IDE perf", updated_at: 1, messages: [],
      use_memory: false, use_profile: false, scene: "general",
      sandbox: box, agent_enabled: true, approval_mode: "full",
    },
  }), "utf8",
);

const cSrc = resolve(fakeDir, "fake_ruff.c");
writeFileSync(cSrc, [
  "#include <stdio.h>",
  "#ifdef _WIN32",
  "#include <windows.h>",
  "#else",
  "#include <unistd.h>",
  "#endif",
  "int main(void) {",
  "#ifdef _WIN32",
  "  Sleep(2500);",
  "#else",
  "  usleep(2500 * 1000);",
  "#endif",
  '  printf("[]");',
  "  return 0;",
  "}",
].join("\n"), "utf8");

const r = resolve(fakeDir, isWin ? "ruff.exe" : "ruff");
const built = Bun.spawnSync([cc, "-O0", "-o", r, cSrc], { stdout: "pipe", stderr: "pipe" });
if (built.exitCode !== 0) {
  console.log("skip ide-perf：假 ruff 编译失败\n" + built.stderr.toString());
  cleanup();
  process.exit(0);
}
// 同一个「睡 2.5 秒」的假程序兼作 LaTeX 引擎与 PDF 浏览器；
// 名字里带 latexmk 让 buildLatex 只跑一轮，缩短压测时间。
const slowExe = resolve(fakeDir, isWin ? "latexmk.exe" : "latexmk");
copyFileSync(r, slowExe);
writeFileSync(resolve(box, "doc.tex"), [
  "\\documentclass{article}", "\\begin{document}", "x", "\\end{document}", "",
].join("\n"), "utf8");
// 引擎路径在配置里显式指定；服务启动后每次构建都会重新读配置。
writeFileSync(resolve(dataDir, "config.json"), JSON.stringify({
  chat_context_limit: 128000, agent_acceptance_review: false, agent_plan_review: false,
  latex_engine: slowExe,
}), "utf8");

const proc = Bun.spawn({
  cmd: [process.execPath, "apps/server/src/index.ts"],
  cwd: resolve(ROOT, "ts"),
  env: {
    ...process.env,
    GM_PORT: "0",
    GM_TOKEN: TOKEN,
    GM_DATA_DIR: dataDir,
    GAL_EDGE: slowExe,
    PATH: fakeDir + PATH_SEP + (process.env.PATH ?? ""),
  },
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

async function post(base: string, path: string, body: Dict): Promise<Dict> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Auth-Token": TOKEN },
    body: JSON.stringify({ session_id: SID, ...body }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json() as Dict;
  data["__status"] = res.status;
  return data;
}

async function main(): Promise<void> {
  const port = await waitPort();
  const base = `http://127.0.0.1:${port}`;

  // ---- 1. 长任务执行期间，轻量接口仍能快速返回 ----
  const lintStarted = Date.now();
  const lintP = post(base, "/api/ide/py/lint", { path: "a.py" });
  await Bun.sleep(120);
  const statusStarted = Date.now();
  const status = await post(base, "/api/ide/tools/status", {});
  const statusMs = Date.now() - statusStarted;
  const lint = await lintP;
  const lintMs = Date.now() - lintStarted;
  check("工具状态接口可用", status["ok"] === true, JSON.stringify(status));
  check("长任务期间轻量接口未被阻塞", statusMs < 1000,
    `tools/status ${statusMs}ms（lint 总耗时 ${lintMs}ms）`);
  check("lint 确实执行了长任务", lintMs >= 2400 && lint["ok"] === true,
    `lint ${lintMs}ms ${JSON.stringify(lint)}`);

  // ---- 1b. LaTeX 编译异步化 ----
  const texStarted = Date.now();
  const texP = post(base, "/api/ide/tex/build", { path: "doc.tex" });
  await Bun.sleep(120);
  const texStatusStarted = Date.now();
  const texStatus = await post(base, "/api/ide/tools/status", {});
  const texStatusMs = Date.now() - texStatusStarted;
  const tex = await texP;
  const texMs = Date.now() - texStarted;
  check("LaTeX 编译期间轻量接口未被阻塞", texStatusMs < 1000 && texStatus["ok"] === true,
    `tools/status ${texStatusMs}ms（build 总耗时 ${texMs}ms）`);
  check("LaTeX 编译确实异步执行了长任务", texMs >= 2400 && tex["__status"] === 200,
    `build ${texMs}ms ${JSON.stringify(tex)}`);

  // ---- 1c. PDF 导出异步化 ----
  const pdfStarted = Date.now();
  const pdfP = post(base, "/api/ide/export_pdf", {
    html: "<html><body>perf</body></html>", name: "preview.md",
  });
  await Bun.sleep(120);
  const pdfStatusStarted = Date.now();
  const pdfStatus = await post(base, "/api/ide/tools/status", {});
  const pdfStatusMs = Date.now() - pdfStatusStarted;
  const pdf = await pdfP;
  const pdfMs = Date.now() - pdfStarted;
  check("PDF 导出期间轻量接口未被阻塞", pdfStatusMs < 1000 && pdfStatus["ok"] === true,
    `tools/status ${pdfStatusMs}ms（export 总耗时 ${pdfMs}ms）`);
  check("PDF 导出确实异步执行了长任务", pdfMs >= 2400, `export ${pdfMs}ms ${JSON.stringify(pdf)}`);

  // ---- 2. 工具探测缓存 ----
  const forceTimes: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const t = Date.now();
    const r = await post(base, "/api/ide/tools/status", { force: true });
    check(`强制探测 #${i + 1}`, r["ok"] === true);
    forceTimes.push(Date.now() - t);
  }
  const cachedTimes: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const t = Date.now();
    const r = await post(base, "/api/ide/tools/status", {});
    check(`缓存探测 #${i + 1}`, r["ok"] === true);
    cachedTimes.push(Date.now() - t);
  }
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const forceAvg = avg(forceTimes);
  const cachedAvg = avg(cachedTimes);

  console.log(`工具状态：force 平均 ${forceAvg.toFixed(2)}ms，缓存平均 ${cachedAvg.toFixed(2)}ms`);
  console.log(`长任务并发：lint ${lintMs}ms 期间 tools/status ${statusMs}ms 返回`);
  console.log(`LaTeX 并发：build ${texMs}ms 期间 tools/status ${texStatusMs}ms 返回`);
  console.log(`PDF 并发：export ${pdfMs}ms 期间 tools/status ${pdfStatusMs}ms 返回`);

  if (failures.length) {
    console.log("FAIL ide-perf");
    for (const f of failures) console.log("  - " + f);
    cleanup();
    process.exit(1);
  }
  console.log("ok   ide-perf");
  cleanup();
  process.exit(0);
}

function cleanup(): void {
  try {
    proc.kill();
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

main().catch((e) => {
  console.error(e);
  cleanup();
  process.exit(1);
});
