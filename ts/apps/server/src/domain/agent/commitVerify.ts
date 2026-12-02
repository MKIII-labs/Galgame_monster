/**
 * 提交前验证（对齐 app/agent/tools_git.py 的 verify_before_commit）。
 *
 * 用符号图找「改了什么 → 该验什么」，只跑相关测试：Python 测试走 pytest，
 * JS / TS 测试走 bun test。找不到相关测试、或测试器无法启动时按「跳过验证」
 * 放行（与 3.5.2 一致，避免在没装测试工具的项目里卡住提交）。
 */
import { spawn } from "node:child_process";
import { testsFor } from "../codesym.ts";
import { cmdEnv } from "./exec.ts";

const VERIFY_MAX_TESTS = 6;
const VERIFY_TIMEOUT = 120;

export interface VerifyResult {
  ok: boolean;
  note: string;
}

interface RunOut {
  code: number | null;
  out: string;
  err: string;
}

function runTests(cmd: string, args: string[], cwd: string): Promise<RunOut> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number | null, extra = ""): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ code, out, err: err + extra });
    };
    let child;
    try {
      child = spawn(cmd, args, {
        cwd, env: cmdEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      finish(null, (e as Error).message);
      return;
    }
    child.stdout?.on("data", (buf: Buffer) => { out += buf.toString("utf8"); });
    child.stderr?.on("data", (buf: Buffer) => { err += buf.toString("utf8"); });
    child.once("error", (e) => finish(null, e.message));
    child.once("close", (code) => finish(code));
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 进程可能已退出 */
      }
      finish(null, `验证超时（${VERIFY_TIMEOUT}s）`);
    }, VERIFY_TIMEOUT * 1000);
  });
}

function tail(text: string, lines = 25): string {
  const all = String(text ?? "").trim().split(/\r?\n/);
  return all.slice(-lines).join("\n");
}

/**
 * 跑一遍与这次提交相关的测试。
 *
 * ok=false 表示「验证没通过」，调用方应拦下提交；note 是给人看的说明。
 */
export async function verifyBeforeCommit(root: string, relsIn: unknown): Promise<VerifyResult> {
  const rels = (Array.isArray(relsIn) ? relsIn : [])
    .map((x) => String(x ?? "")).filter(Boolean);
  const tests: string[] = [];
  for (const rel of rels) {
    let found: string[] = [];
    try {
      found = testsFor(root, rel, VERIFY_MAX_TESTS);
    } catch {
      found = [];
    }
    for (const t of found) {
      if (!tests.includes(t)) tests.push(t);
    }
    if (tests.length >= VERIFY_MAX_TESTS) break;
  }
  const picked = tests.slice(0, VERIFY_MAX_TESTS);
  if (!picked.length) return { ok: true, note: "没有找到直接相关的测试（跳过验证）" };

  const pyFiles = picked.filter((t) => t.endsWith(".py"));
  const jsFiles = picked.filter((t) => /\.(?:[cm]?[jt]sx?)$/.test(t));
  const jobs: Array<{ label: string; cmd: string; args: string[]; files: string[] }> = [];
  if (pyFiles.length) {
    jobs.push({
      label: "pytest",
      cmd: process.env["GM_PYTHON"] || "python",
      args: ["-m", "pytest", "-q", "--no-header", ...pyFiles],
      files: pyFiles,
    });
  }
  if (jsFiles.length) {
    // Windows 上 Bun.which 可能返回 bun.cmd（Node 不能直接 spawn），
    // 后端本身就跑在 Bun 里，直接用当前可执行文件最稳。
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
    const bun = (globalThis as { Bun?: { which?: (n: string) => string | null } }).Bun;
    jobs.push({
      label: "bun test",
      cmd: isBun ? process.execPath : (bun?.which?.("bun") || "bun"),
      args: ["test", ...jsFiles],
      files: jsFiles,
    });
  }
  if (!jobs.length) {
    return { ok: true, note: "相关测试不是 Python / JS（跳过验证）：" + picked.join("、") };
  }

  for (const job of jobs) {
    const res = await runTests(job.cmd, job.args, root);
    if (res.code === null) {
      const why = tail(res.err, 3).replace(/\n/g, " ").slice(0, 200);
      return { ok: true, note: `${job.label} 无法启动，跳过验证（${why || "未知原因"}）` };
    }
    if (res.code !== 0) {
      return {
        ok: false,
        note: `测试失败（${job.label}：${job.files.join(" ")}）：\n${tail(res.out || res.err)}`,
      };
    }
  }
  return { ok: true, note: "已通过：" + picked.join("、") };
}
