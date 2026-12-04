/**
 * run_workflow_script / 持久 shell 的单元测试。
 *
 * Python 进程全部通过注入的 spawn 模拟：不会真的执行模型生成的代码；
 * 终端只验证模式判定与纯函数，不启动真实 shell 进程。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentToolSchemas } from "../../apps/server/src/domain/agent/schemas.ts";
import { runWorkflowScript, shellIdle, SHELL_WAIT_DEFAULT, SHELL_WAIT_MAX } from "../../apps/server/src/domain/agent/exec.ts";
import type { CodeProcEvent, CodeProcess, CodeSpawnOptions } from "../../apps/server/src/domain/codeMode.ts";
import {
  SHELL_AGENT, terminalAvailable, terminalMode,
} from "../../apps/server/src/domain/terminal.ts";
import { judgeShell, splitShellCommand } from "../../apps/server/src/domain/agent/approvals.ts";
import { runShell } from "../../apps/server/src/domain/agent/shell.ts";

type Dict = Record<string, unknown>;

let dirs: string[] = [];

function tempDir(prefix = "gm-wf-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  dirs = [];
});

// ---------------------------------------------------------------- 假进程

interface FakeSpec {
  stdout?: string[];
  stderr?: string[];
  exitCode?: number;
  neverEnd?: boolean;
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
      written.push(text.trim());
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

function wfDeps(root: string, spec: FakeSpec, seen?: {
  script?: string;
  env?: Record<string, string>;
}): Dict {
  return {
    bridgeDir: join(root, "bridge"),
    workRoot: join(root, "work"),
    catalog: [],
    spawn: (opts: CodeSpawnOptions) => {
      if (seen) {
        seen.script = readFileSync(opts.script, "utf8");
        seen.env = opts.env;
      }
      return fakeProcess(spec).proc;
    },
  };
}

// ---------------------------------------------------------------- schema

describe("Agent schema：脚本类工具", () => {
  const schemas = agentToolSchemas();
  const byName = new Map<string, Dict>();
  for (const s of schemas) {
    const fn = (s as Dict)["function"] as Dict | undefined;
    if (fn && fn["name"]) byName.set(String(fn["name"]), fn);
  }

  test("run_script / run_workflow_script 都在原生 function calling 里", () => {
    expect(byName.has("run_script")).toBe(true);
    expect(byName.has("run_workflow_script")).toBe(true);
  });

  test("参数与 Python 对齐：code 必填、timeout 可选", () => {
    for (const name of ["run_script", "run_workflow_script"]) {
      const params = (byName.get(name)?.["parameters"] ?? {}) as Dict;
      const props = (params["properties"] ?? {}) as Dict;
      expect(Object.keys(props).sort()).toEqual(["code", "timeout"]);
      expect(params["required"]).toEqual(["code"]);
      expect((props["timeout"] as Dict)["type"]).toBe("integer");
    }
  });

  test("shell 在原生 function calling 里，动作枚举与 Python 一致", () => {
    const fn = byName.get("shell");
    expect(fn).toBeTruthy();
    const params = (fn?.["parameters"] ?? {}) as Dict;
    const props = (params["properties"] ?? {}) as Dict;
    expect(Object.keys(props).sort())
      .toEqual(["action", "command", "enter", "text", "wait"]);
    expect((props["action"] as Dict)["enum"])
      .toEqual(["run", "read", "interrupt", "close", "input", "status"]);
    expect(params["required"]).toEqual(["action"]);
  });
});

// ---------------------------------------------------------------- run_workflow_script

describe("runWorkflowScript：协议、预算与降级", () => {
  test("空 code / 无沙箱 → 可读错误且不 spawn", async () => {
    let spawned = 0;
    const deps = { spawn: () => { spawned += 1; return fakeProcess({}).proc; } };
    const [text] = await runWorkflowScript(tempDir(), { code: "   " }, { deps });
    expect(text).toContain("code 为空");
    const [text2] = await runWorkflowScript("", { code: "print(1)" }, { deps });
    expect(text2).toContain("需要先设置 Agent 沙箱目录");
    expect(spawned).toBe(0);
  });

  test("自动注入 import wf、护栏与最小环境", async () => {
    const root = tempDir();
    const seen: { script?: string; env?: Record<string, string> } = {};
    const [text, stat] = await runWorkflowScript(root, { code: "print('ok')" }, {
      deps: wfDeps(root, { exitCode: 0 }, seen),
    });
    expect(text).toContain("【run_workflow_script】执行完成");
    expect(seen.script).toContain("import wf  # run_workflow_script 自动注入");
    expect(seen.script).toContain("Code Mode 安全护栏");
    expect(seen.env?.["GM_GUARD_WRITE"]).toBe("0");
    expect(seen.env?.["GM_GUARD_CMD"]).toBe("0");
    expect(seen.env?.["GM_GUARD_ROOT"]).toBeTruthy();
    expect(seen.env?.["PYTHONPATH"] ?? "").toContain(join(root, "bridge"));
    expect(stat.ok).toBe(true);
    expect(stat.calls).toBe(0);
  });

  test("call 协议：执行工具并写回结果", async () => {
    const root = tempDir("gm-wf-call-");
    writeFileSync(join(root, "a.txt"), "line1\nline2\n", "utf8");
    const seen: { written: string[] } = { written: [] };
    const fake = fakeProcess({
      stdout: ['{"type":"call","id":7,"tool":"read_file","args":{"path":"a.txt"}}', "done"],
    });
    const deps = {
      ...wfDeps(root, {}),
      spawn: () => {
        // 记录父进程回写的 JSON
        const wrapped = fake.proc;
        const write = wrapped.write.bind(wrapped);
        wrapped.write = (text: string) => {
          seen.written.push(text.trim());
          write(text);
        };
        return wrapped;
      },
    };
    const [text, stat] = await runWorkflowScript(root, { code: "print(wf.call('read_file', path='a.txt'))" }, { deps });
    const reply = JSON.parse(seen.written[0] ?? "{}") as Dict;
    expect(reply["type"]).toBe("result");
    expect(reply["id"]).toBe(7);
    expect(reply["ok"]).toBe(true);
    expect(String(reply["result"])).toContain("line1");
    expect(text).toContain("1 次工具调用");
    expect(text).toContain("- read_file →");
    expect(stat.calls).toBe(1);
  });

  test("白名单外工具 → TOOL_NOT_ALLOWED", async () => {
    const root = tempDir("gm-wf-deny-");
    const fake = fakeProcess({
      stdout: ['{"type":"call","id":1,"tool":"run_command","args":{}}'],
    });
    const deps = { ...wfDeps(root, {}), spawn: () => fake.proc };
    const [text] = await runWorkflowScript(root, { code: "wf.call('run_command')" }, { deps });
    const reply = JSON.parse(fake.written[0] ?? "{}") as Dict;
    expect(reply["code"]).toBe("TOOL_NOT_ALLOWED");
    expect(text).toContain("（失败）");
  });

  test("parallel 协议：并发执行并回 results", async () => {
    const root = tempDir("gm-wf-par-");
    writeFileSync(join(root, "a.txt"), "A", "utf8");
    writeFileSync(join(root, "b.txt"), "B", "utf8");
    const fake = fakeProcess({
      stdout: ['{"type":"parallel","id":3,"calls":[{"tool":"read_file","args":{"path":"a.txt"}},{"tool":"read_file","args":{"path":"b.txt"}}],"workers":8}'],
    });
    const deps = { ...wfDeps(root, {}), spawn: () => fake.proc };
    const [text] = await runWorkflowScript(root, { code: "wf.parallel([])" }, { deps });
    const reply = JSON.parse(fake.written[0] ?? "{}") as Dict;
    expect(reply["type"]).toBe("results");
    const items = reply["items"] as Array<Dict>;
    expect(items.length).toBe(2);
    expect(String(items[0]["result"])).toContain("A");
    expect(String(items[1]["result"])).toContain("B");
    expect(text).toContain("2 次工具调用");
  });

  test("workflow / agents 未接线 → 明确回 UNAVAILABLE", async () => {
    const root = tempDir("gm-wf-unavail-");
    const fake = fakeProcess({
      stdout: [
        '{"type":"workflow","id":1,"spec":{}}',
        '{"type":"agents","id":2,"payload":{"agents":[{"agent":"reviewer","task":"x"}]}}',
      ],
    });
    const deps = { ...wfDeps(root, {}), spawn: () => fake.proc };
    const [text, stat] = await runWorkflowScript(root, { code: "wf.workflow({}); wf.agent('x','y')" }, { deps });
    const first = JSON.parse(fake.written[0] ?? "{}") as Dict;
    const second = JSON.parse(fake.written[1] ?? "{}") as Dict;
    expect(first["code"]).toBe("WORKFLOW_UNAVAILABLE");
    expect(second["code"]).toBe("AGENT_UNAVAILABLE");
    expect(stat.workflows).toBe(0);
    expect(stat.agents).toBe(0);
    expect(text).toContain("0 个工作流");
  });

  test("注入 runWorkflow / runAgents 后脚本可直接调用", async () => {
    const root = tempDir("gm-wf-wired-");
    const fake = fakeProcess({
      stdout: [
        '{"type":"workflow","id":1,"spec":{"steps":[]}}',
        '{"type":"agents","id":2,"payload":{"agents":[{"agent":"reviewer","task":"x"}]}}',
      ],
    });
    const deps = { ...wfDeps(root, {}), spawn: () => fake.proc };
    const [text, stat] = await runWorkflowScript(root, {
      code: "wf.workflow({}); wf.agent('reviewer','x')",
    }, {
      deps,
      runWorkflow: () => ({
        ok: true, id: "wf_1", status: "completed",
        steps: [{ id: "a", status: "done", output: "ok" }],
      }),
      runAgents: () => ({ ok: true, text: "代理结论" }),
    });
    const first = JSON.parse(fake.written[0] ?? "{}") as Dict;
    const second = JSON.parse(fake.written[1] ?? "{}") as Dict;
    expect(first["ok"]).toBe(true);
    expect(second["ok"]).toBe(true);
    expect(String(second["text"])).toContain("代理结论");
    expect(stat.workflows).toBe(1);
    expect(stat.agents).toBe(1);
    expect(text).toContain("1 个工作流");
    expect(text).toContain("1 次子代理");
  });

  test("工作流次数预算：超过上限回 WORKFLOW_BUDGET", async () => {
    const root = tempDir("gm-wf-budget-");
    const fake = fakeProcess({
      stdout: [
        '{"type":"workflow","id":1,"spec":{}}',
        '{"type":"workflow","id":2,"spec":{}}',
      ],
    });
    const deps = { ...wfDeps(root, {}), spawn: () => fake.proc };
    const [text, stat] = await runWorkflowScript(root, { code: "wf.workflow({})" }, {
      deps,
      caps: { workflow_script_max: 1 },
      runWorkflow: () => ({ ok: true, id: "wf_1", status: "done", steps: [] }),
    });
    const second = JSON.parse(fake.written[1] ?? "{}") as Dict;
    expect(second["code"]).toBe("WORKFLOW_BUDGET");
    expect(stat.workflows).toBe(1);
    expect(text).toContain("1 个工作流");
  });

  test("log → emit script_log", async () => {
    const root = tempDir("gm-wf-log-");
    const events: Dict[] = [];
    const fake = fakeProcess({ stdout: ['{"type":"log","text":"统计 1"}'] });
    const deps = { ...wfDeps(root, {}), spawn: () => fake.proc };
    await runWorkflowScript(root, { code: "wf.log('统计 1')" }, {
      deps, emit: (obj) => events.push(obj),
    });
    expect(events).toContainEqual({ type: "script_log", text: "统计 1" });
  });

  test("超时 → 标记已中止并杀进程", async () => {
    const root = tempDir("gm-wf-timeout-");
    const fake = fakeProcess({ neverEnd: true });
    const deps = { ...wfDeps(root, {}), spawn: () => fake.proc };
    const [text, stat] = await runWorkflowScript(root, { code: "import time; time.sleep(99)" }, {
      deps, timeout: 1,
    });
    expect(stat.aborted).toBe(true);
    expect(stat.ok).toBe(false);
    expect(text).toContain("已中止");
    expect(text).toContain("超过 1 秒超时");
    expect(fake.killed()).toBe(true);
  });

  test("非零退出码 → 执行失败", async () => {
    const root = tempDir("gm-wf-fail-");
    const fake = fakeProcess({ stdout: ["boom"], exitCode: 1 });
    const deps = { ...wfDeps(root, {}), spawn: () => fake.proc };
    const [text, stat] = await runWorkflowScript(root, { code: "raise SystemExit(1)" }, { deps });
    expect(stat.ok).toBe(false);
    expect(text.startsWith("❌ ")).toBe(true);
    expect(text).toContain("执行失败");
  });
});

// ---------------------------------------------------------------- 持久 shell

describe("持久 shell：模式判定与输出判定", () => {
  test("SHELL_AGENT 与 sandboxWin 一致（无 profile + 卸 PSReadLine）", () => {
    expect(SHELL_AGENT).toEqual([
      "powershell.exe", "-NoLogo", "-NoProfile", "-NoExit",
      "-Command", "Remove-Module PSReadLine -ErrorAction SilentlyContinue",
    ]);
  });

  test("terminalMode 与 PTY 能力一致", () => {
    expect(terminalMode()).toBe(terminalAvailable() ? "pty" : "pipe");
  });

  test("shellIdle 只在提示符结尾时为真", () => {
    expect(shellIdle("PS C:\\proj> ")).toBe(true);
    expect(shellIdle("PS C:\\proj> \x1b[?25h")).toBe(true);
    expect(shellIdle("PS C:\\proj> echo x\nx")).toBe(false);
    expect(shellIdle("")).toBe(false);
  });

  test("等待秒数常量与 Python 对齐", () => {
    expect(SHELL_WAIT_DEFAULT).toBe(8);
    expect(SHELL_WAIT_MAX).toBe(60);
  });
});

describe("持久 shell：审批预判 judgeShell", () => {
  test("取输出 / 收尾动作不需要确认", () => {
    for (const action of ["read", "status", "close", "interrupt"]) {
      expect(judgeShell("ai", { args: { action }, autonomy: "whitelist" })[0]).toBe("allow");
    }
  });

  test("只读命令命中白名单 → 放行；安装类 → 询问", () => {
    expect(judgeShell("ai", { args: { action: "run", command: "dir" } })[0]).toBe("allow");
    expect(judgeShell("ai", { args: { action: "run", command: "git status" } })[0]).toBe("allow");
    expect(judgeShell("ai", { args: { action: "run", command: "pip install requests" } })[0])
      .toBe("ask");
  });

  test("管道按最危险段判定；引号内分隔符不拆", () => {
    expect(judgeShell("ai", { args: { action: "run", command: "dir | rg py" } })[0]).toBe("allow");
    expect(judgeShell("ai", { args: { action: "run", command: "dir | pip install x" } })[0])
      .toBe("ask");
    expect(splitShellCommand('echo "a|b" ; dir')).toEqual(['echo "a|b"', "dir"]);
  });

  test("用户白名单按段匹配，不能整串短路", () => {
    const allow = ["git *"];
    expect(judgeShell("ai", { args: { action: "run", command: "git status" }, allow })[0])
      .toBe("allow");
    expect(judgeShell("ai", {
      args: { action: "run", command: "git status && pip install x" }, allow,
    })[0]).toBe("ask");
    expect(judgeShell("ai", {
      args: { action: "run", command: "git status && git push" },
      allow, deny: ["git push*"],
    })[0]).toBe("ask");
  });

  test("密钥文件即使命中白名单也要问", () => {
    const [d, why] = judgeShell("ai", { args: { action: "run", command: "type .env" } });
    expect(d).toBe("ask");
    expect(why).toContain("密钥");
  });

  test("自主度：ask 每次问、auto 直接放行、禁止清单优先", () => {
    const run = { action: "run", command: "dir" };
    expect(judgeShell("ai", { args: run, autonomy: "ask" })[0]).toBe("ask");
    expect(judgeShell("ai", { args: run, autonomy: "auto" })[0]).toBe("allow");
    expect(judgeShell("ai", {
      args: run, autonomy: "auto", deny: ["dir*"],
    })[0]).toBe("ask");
  });

  test("input 与完全放权 / 手动审批档位", () => {
    expect(judgeShell("ai", { args: { action: "input", text: "y" } })[0]).toBe("ask");
    expect(judgeShell("ai", {
      args: { action: "run", command: "pip install x" }, unrestricted: true,
    })[0]).toBe("allow");
    expect(judgeShell("ask", { args: { action: "run", command: "dir" } })[0]).toBe("ask");
    expect(judgeShell("ai", {
      args: { action: "run", command: "dir" }, interactive: false,
    })[0]).toBe("deny");
  });

  test("runShell 缺少会话 id / 沙箱时给可读错误", async () => {
    expect(await runShell(tempDir(), { action: "run", command: "dir" }))
      .toContain("需要会话 id");
    expect(await runShell("", { action: "run", command: "dir" }, { sid: "s1" }))
      .toContain("需要先设置 Agent 沙箱目录");
  });
});
