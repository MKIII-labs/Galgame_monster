/**
 * sandboxWin（Windows 沙箱编排）/ codeMode（Code Mode 协议）单测。
 *
 * 所有外部命令与 Python 进程都通过注入的 runner / spawn 模拟：
 * 不会真的改 ACL、启动沙箱或执行用户代码。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sw from "../../apps/server/src/domain/sandboxWin.ts";
import type { CommandRunner } from "../../apps/server/src/domain/sandboxWin.ts";
import * as cm from "../../apps/server/src/domain/codeMode.ts";
import type { CodeProcess, CodeProcEvent } from "../../apps/server/src/domain/codeMode.ts";

let dirs: string[] = [];

function tempDir(prefix = "gm-sandbox-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  sw.resetSandboxState();
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  dirs = [];
});

// ============================================================
// sandboxWin
// ============================================================

describe("sandboxWin：路径 / ACL 编排", () => {
  test("toolchainPaths 去重、过滤不存在的目录", () => {
    const a = tempDir("gm-tc-a-");
    const b = tempDir("gm-tc-b-");
    const out = sw.toolchainPaths({ toolchain: [a, a, b, join(a, "nope")] });
    expect(out).toEqual([a, b]);
  });

  test("ensureAcls：授权成功后缓存，不再重复调用 icacls", async () => {
    const root = tempDir("gm-acl-");
    const tool = tempDir("gm-acl-tool-");
    const calls: string[][] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status: 0, stdout: "", stderr: "" };
    };
    const [ok, msg] = await sw.ensureAcls(root, { sid: "S-1-15-2-999", runner, toolchain: [tool] });
    expect(ok).toBe(true);
    expect(msg).toBe("");
    expect(calls.some((c) => c[0] === "icacls" && c.includes("/grant"))).toBe(true);
    const before = calls.length;
    const [ok2] = await sw.ensureAcls(root, { sid: "S-1-15-2-999", runner, toolchain: [tool] });
    expect(ok2).toBe(true);
    expect(calls.length).toBe(before);
  });

  test("ensureAcls：没有权限且未提权 → 可读失败信息", async () => {
    const root = tempDir("gm-acl-deny-");
    const runner: CommandRunner = async () => ({ status: 1, stdout: "", stderr: "denied" });
    const [ok, msg] = await sw.ensureAcls(root, { sid: "S-1-15-2-999", runner, toolchain: [] });
    expect(ok).toBe(false);
    expect(msg).toContain("没有权限");
  });

  test("ensureAcls：沙箱目录不存在", async () => {
    const [ok, msg] = await sw.ensureAcls(join(tmpdir(), "gm-not-exist-xyz"), { sid: "S-1-15-2-9" });
    expect(ok).toBe(false);
    expect(msg).toContain("沙箱目录不存在");
  });

  test("SID / hasGrant / grantExtra", async () => {
    sw.resetSandboxState();
    const calls: string[][] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status: 0, stdout: "APPLICATION PACKAGE AUTHORITY\\S-1-15-2-777", stderr: "" };
    };
    expect(await sw.sidString({ sid: "S-1-15-2-777", runner })).toBe("S-1-15-2-777");
    expect(await sw.hasGrant("C:\\x", "s-1-15-2-777", { runner })).toBe(true);
    expect(await sw.grantExtra([], "RX", { runner })).toBe(true);
    const root = tempDir("gm-extra-");
    expect(await sw.grantExtra([root, join(root, "nope")], "RX", { sid: "S-1-15-2-777", runner }))
      .toBe(true);
    expect(calls.length).toBeGreaterThan(0);
  });

  test("run：注入进程 runner 后返回退出码与输出", async () => {
    const root = tempDir("gm-run-");
    const seen: string[][] = [];
    const [code, out] = await sw.run(["echo", "hi"], root, {
      processRunner: async (argv) => {
        seen.push(argv);
        return { code: 0, output: "hi\n" };
      },
    });
    expect(code).toBe(0);
    expect(out).toBe("hi\n");
    expect(seen[0][0]).toContain("echo");
  });

  test("run：超时抛 SandboxError，停止返回 -1", async () => {
    const root = tempDir("gm-run-to-");
    await expect(sw.run(["x"], root, {
      timeout: 1,
      processRunner: async () => ({ code: -1, output: "", timedOut: true }),
    })).rejects.toThrow(/超时/);

    const stop = { isSet: () => true };
    const [code, out] = await sw.run(["x"], root, {
      timeout: 1,
      stop,
      processRunner: async () => ({ code: -1, output: "partial", stopped: true }),
    });
    expect(code).toBe(-1);
    expect(out).toBe("partial");
  });

  test("run：工作目录不存在直接报可读错误", async () => {
    await expect(sw.run(["x"], join(tmpdir(), "gm-nope-dir-xyz"), {
      processRunner: async () => ({ code: 0, output: "" }),
    })).rejects.toThrow(/工作目录不存在/);
  });
});

// ============================================================
// codeMode
// ============================================================

interface FakeSpec {
  stdout?: string[];
  stderr?: string[];
  exitCode?: number;
  neverEnd?: boolean;
  onWrite?: (line: string) => string[] | null;
}

function fakeProcess(spec: FakeSpec): {
  proc: CodeProcess;
  written: string[];
  killed: () => boolean;
} {
  const written: string[] = [];
  const pending: CodeProcEvent[] = [];
  let listener: ((ev: CodeProcEvent) => void) | null = null;
  let exit: number | null = null;
  let killed = false;
  const emit = (ev: CodeProcEvent): void => {
    if (listener) listener(ev);
    else pending.push(ev);
  };
  const proc: CodeProcess = {
    write(text: string): void {
      const line = text.trim();
      written.push(line);
      const extra = spec.onWrite?.(line);
      for (const out of extra ?? []) emit({ type: "stdout", line: out });
    },
    kill(): void {
      killed = true;
      exit = -1;
    },
    poll(): number | null {
      return exit;
    },
    onEvent(cb: (ev: CodeProcEvent) => void): void {
      listener = cb;
      for (const ev of pending.splice(0)) cb(ev);
      void (async () => {
        for (const line of spec.stdout ?? []) emit({ type: "stdout", line });
        for (const line of spec.stderr ?? []) emit({ type: "stderr", line });
        if (spec.neverEnd) return;
        // 给 run 循环留出处理 call / 写回结果的时间
        await new Promise((r) => setTimeout(r, 30));
        emit({ type: "stdout_end" });
        emit({ type: "stderr_end" });
        exit = spec.exitCode ?? 0;
      })();
    },
    close(): void {
      /* ignore */
    },
  };
  return { proc, written, killed: () => killed };
}

describe("codeMode：协议与预算", () => {
  test("空 code / 无沙箱 → 可读错误且不 spawn", async () => {
    let spawned = 0;
    const deps = { spawn: () => { spawned += 1; return fakeProcess({}).proc; } };
    const [text] = await cm.run(tempDir("gm-cm-"), "   ", { deps });
    expect(text).toContain("code 为空");
    const [text2] = await cm.run("", "print(1)", { deps });
    expect(text2).toContain("需要先设置 Agent 沙箱目录");
    expect(spawned).toBe(0);
  });

  test("自动注入 import gm、护栏与最小环境", async () => {
    const root = tempDir("gm-cm-env-");
    const captured: { script?: string; env?: Record<string, string> } = {};
    const deps = {
      catalog: [],
      spawn: (opts: cm.CodeSpawnOptions) => {
        captured.script = readFileSync(opts.script, "utf8");
        captured.env = opts.env;
        return fakeProcess({ exitCode: 0 }).proc;
      },
    };
    const [text] = await cm.run(root, "print('ok')", { deps });
    expect(text).toContain("执行完成");
    expect(captured.script).toContain("import gm  # run_script 自动注入");
    expect(captured.script).toContain("Code Mode 安全护栏");
    expect(captured.env?.["GM_GUARD_WRITE"]).toBe("0");
    expect(captured.env?.["GM_GUARD_CMD"]).toBe("0");
    expect(captured.env?.["GM_GUARD_ROOT"]).toBeTruthy();
    expect(captured.env?.["PYTHONPATH"] ?? "").toContain("gm_code_bridge");
    expect(Object.keys(captured.env ?? {})).not.toContain("chat_api_key");
  });

  test("call 协议：执行工具并写回结果", async () => {
    const root = tempDir("gm-cm-call-");
    const calls: Array<[string, Record<string, unknown>]> = [];
    const fake = fakeProcess({
      stdout: ['{"type":"call","id":7,"tool":"read_file","args":{"path":"a.txt"}}', "done"],
    });
    const [text, stat] = await cm.run(root, "print(gm.call('read_file', path='a.txt'))", {
      deps: {
        catalog: [],
        spawn: () => fake.proc,
        runTool: (tool, args) => {
          calls.push([tool, args]);
          return "文件内容";
        },
      },
    });
    expect(calls).toEqual([["read_file", { path: "a.txt" }]]);
    const reply = JSON.parse(fake.written[0]) as Record<string, unknown>;
    expect(reply["type"]).toBe("result");
    expect(reply["id"]).toBe(7);
    expect(reply["ok"]).toBe(true);
    expect(reply["result"]).toBe("文件内容");
    expect(text).toContain("执行完成");
    expect(text).toContain("1 次工具调用");
    expect(text).toContain("- read_file → 文件内容");
    expect(stat.calls).toBe(1);
    expect(stat.ok).toBe(true);
  });

  test("白名单外工具 → TOOL_NOT_ALLOWED", async () => {
    const root = tempDir("gm-cm-deny-");
    const fake = fakeProcess({
      stdout: ['{"type":"call","id":1,"tool":"run_command","args":{}}'],
    });
    const [text] = await cm.run(root, "gm.call('run_command')", {
      deps: { catalog: [], spawn: () => fake.proc, runTool: () => "不该执行" },
    });
    const reply = JSON.parse(fake.written[0]) as Record<string, unknown>;
    expect(reply["code"]).toBe("TOOL_NOT_ALLOWED");
    expect(text).toContain("（失败）");
  });

  test("调用预算：超过上限回 TOOL_BUDGET 且不再执行", async () => {
    const root = tempDir("gm-cm-budget-");
    let ran = 0;
    const fake = fakeProcess({
      stdout: [
        '{"type":"call","id":1,"tool":"read_file","args":{"path":"a"}}',
        '{"type":"call","id":2,"tool":"read_file","args":{"path":"b"}}',
      ],
    });
    const [text] = await cm.run(root, "gm.call('read_file')", {
      caps: { code_max_calls: 1 },
      deps: {
        catalog: [],
        spawn: () => fake.proc,
        runTool: () => { ran += 1; return "ok"; },
      },
    });
    expect(ran).toBe(1);
    const second = JSON.parse(fake.written[1]) as Record<string, unknown>;
    expect(second["code"]).toBe("TOOL_BUDGET");
    expect(text).toContain("1 次工具调用");
  });

  test("parallel 协议：并发执行并回 results", async () => {
    const root = tempDir("gm-cm-par-");
    const fake = fakeProcess({
      stdout: ['{"type":"parallel","id":3,"calls":[{"tool":"read_file","args":{"path":"a"}},{"tool":"read_file","args":{"path":"b"}}],"workers":8}'],
    });
    const [text] = await cm.run(root, "gm.parallel([])", {
      deps: {
        catalog: [],
        spawn: () => fake.proc,
        runTool: (tool, args) => String(args["path"] ?? tool),
      },
    });
    const reply = JSON.parse(fake.written[0]) as Record<string, unknown>;
    expect(reply["type"]).toBe("results");
    expect(Array.isArray(reply["items"])).toBe(true);
    const items = reply["items"] as Array<Record<string, unknown>>;
    expect(items.map((x) => x["result"])).toEqual(["a", "b"]);
    expect(text).toContain("2 次工具调用");
  });

  test("log → emit script_log；stderr 去掉护栏栈帧", async () => {
    const root = tempDir("gm-cm-log-");
    const events: Record<string, unknown>[] = [];
    const fake = fakeProcess({
      stdout: ['{"type":"log","text":"统计中 1"}'],
      stderr: [
        'Traceback (most recent call last):',
        '  File "script.py", line 3, in <module>',
        '  File "script.py", line 1, in _gm_check_open',
        "    _gm_deny('x')",
        "PermissionError: Code Mode 安全护栏拒绝：x",
      ],
    });
    const [text] = await cm.run(root, "print(1)", {
      emit: (obj) => events.push(obj),
      deps: { catalog: [], spawn: () => fake.proc },
    });
    expect(events).toContainEqual({ type: "script_log", text: "统计中 1" });
    expect(text).toContain("PermissionError: Code Mode 安全护栏拒绝：x");
    expect(text).not.toContain("_gm_check_open");
    expect(text).toContain("错误输出");
  });

  test("超时 → 标记已中止并给出秒数", async () => {
    const root = tempDir("gm-cm-timeout-");
    const fake = fakeProcess({ neverEnd: true });
    const [text, stat] = await cm.run(root, "import time; time.sleep(99)", {
      timeout: 1,
      deps: { catalog: [], spawn: () => fake.proc },
    });
    expect(stat.aborted).toBe(true);
    expect(stat.ok).toBe(false);
    expect(text).toContain("已中止");
    expect(text).toContain("超过 1 秒超时");
    expect(fake.killed()).toBe(true);
  });

  test("输出截断：超长 stdout 保留头尾并标注省略", async () => {
    const root = tempDir("gm-cm-clip-");
    const huge = "x".repeat(cm.MAX_OUTPUT + 500);
    const fake = fakeProcess({ stdout: [huge] });
    const [text] = await cm.run(root, "print('x')", {
      deps: { catalog: [], spawn: () => fake.proc },
    });
    expect(text).toContain("中间省略");
    expect(text).toContain("---- 输出 ----");
    expect(text.length).toBeLessThan(cm.MAX_OUTPUT + 3000);
  });

  test("非零退出码 → 执行失败", async () => {
    const root = tempDir("gm-cm-fail-");
    const fake = fakeProcess({ stdout: ["boom"], exitCode: 1 });
    const [text, stat] = await cm.run(root, "raise SystemExit(1)", {
      deps: { catalog: [], spawn: () => fake.proc },
    });
    expect(stat.ok).toBe(false);
    expect(text.startsWith("❌ ")).toBe(true);
    expect(text).toContain("执行失败");
  });

  test("cleanEnv 只保留最小集合 + 护栏参数", () => {
    const env = cm.cleanEnv("C:\\bridge", "C:\\sandbox", true, true, true, ["C:\\work"]);
    expect(env["GM_GUARD_WRITE"]).toBe("1");
    expect(env["GM_GUARD_CMD"]).toBe("1");
    expect(env["GM_GUARD_OUTSIDE"]).toBe("1");
    expect(env["GM_GUARD_ALLOW"]).toContain("C:\\bridge");
    expect(env["PYTHONPATH"]).toContain("C:\\bridge");
    expect(env["GM_GUARD_DENY"] ?? "").toContain(".git");
  });

  test("trimGuardTrace / clipText 纯函数", () => {
    expect(cm.clipText("abcdef", 4)).toContain("中间省略");
    const traces = [
      '  File "s.py", line 1, in _gm_check_open',
      "    raise",
      "PermissionError: 拒绝",
    ].join("\n");
    const out = cm.trimGuardTrace(traces);
    expect(out).not.toContain("_gm_check_open");
    expect(out).toContain("PermissionError: 拒绝");
  });

  test("toolCatalog：只列出允许的工具", () => {
    const rows = cm.toolCatalog(new Set(["read_file", "not_a_real_tool"]));
    const names = rows.map((r) => String(r["name"]));
    expect(names).toContain("read_file");
    expect(names).toContain("not_a_real_tool");
    expect(names).not.toContain("write_file");
  });
});
