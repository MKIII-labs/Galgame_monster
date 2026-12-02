/**
 * Python 插件宿主桥（pluginHost）单测：
 * - 插件清单枚举（单文件 / 目录包 / 坏 manifest）
 * - 宿主协议解析与可读错误（超时 / 非 0 退出 / 非 JSON）
 * - pluginManager 默认 runner 的转发
 * - run_script 走 Python 子进程（注入假进程，不真的执行用户代码）
 *
 * 所有外部进程都用假 runner / 假 spawn：不联网、不加载未知插件。
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Dict = Record<string, unknown>;

const ownDataDir = process.env.GM_DATA_DIR ? "" : mkdtempSync(join(tmpdir(), "gm-plugin-host-"));
if (ownDataDir) process.env.GM_DATA_DIR = ownDataDir;
const ownRoot = process.env.GM_ROOT ? "" : mkdtempSync(join(tmpdir(), "gm-plugin-host-root-"));
if (ownRoot) process.env.GM_ROOT = ownRoot;

const ph = await import("../../apps/server/src/domain/pluginHost.ts");
const pm = await import("../../apps/server/src/domain/pluginManager.ts");
const rt = await import("../../apps/server/src/domain/agent/runTool.ts");
import type { CodeProcess, CodeProcEvent } from "../../apps/server/src/domain/codeMode.ts";

const dirs: string[] = [];

function tempDir(prefix = "gm-ph-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function writeSingle(dir: string, id: string, code = `"""${id} 插件"""\n`): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, id + ".py"), code, "utf8");
}

function writePkg(dir: string, id: string, meta: Dict = {}): void {
  const root = join(dir, id);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "plugin.json"), JSON.stringify({ id, name: id, ...meta }), "utf8");
  writeFileSync(join(root, "plugin.py"), `"""${id} 插件"""\n`, "utf8");
}

interface FakeCall {
  argv: string[];
  req: Dict;
}

/** 假宿主：把请求交给 handler，返回一行 JSON；`$timeout` / `$code` / `$raw` 用于模拟异常。 */
function fakeHost(handler: (req: Dict) => Dict) {
  const calls: FakeCall[] = [];
  ph.setHostRunner(async (opts) => {
    const req = JSON.parse(opts.input || "{}") as Dict;
    calls.push({ argv: opts.argv.slice(), req });
    const out = handler(req);
    if (out["$timeout"] === true) return { code: null, stdout: "", stderr: "", timedOut: true };
    if (typeof out["$code"] === "number") {
      return {
        code: out["$code"] as number,
        stdout: "",
        stderr: String(out["$stderr"] ?? ""),
        timedOut: false,
      };
    }
    if (typeof out["$raw"] === "string") {
      return { code: 0, stdout: out["$raw"] as string, stderr: "", timedOut: false };
    }
    return { code: 0, stdout: JSON.stringify(out) + "\n", stderr: "", timedOut: false };
  });
  return calls;
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
}

afterEach(() => {
  ph.setHostRunner(null);
  ph.resetHostState();
  ph.resetAvailable();
  pm.setPluginRunner(null);
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  if (ownDataDir) rmSync(ownDataDir, { recursive: true, force: true });
  if (ownRoot) rmSync(ownRoot, { recursive: true, force: true });
});

describe("pluginHost：解释器与插件清单", () => {
  test("pythonPath：GM_PYTHON 优先，缺省回落到 python/python3", () => {
    const saved = process.env.GM_PYTHON;
    process.env.GM_PYTHON = "fake-python-xyz";
    expect(ph.pythonPath()).toBe("fake-python-xyz");
    delete process.env.GM_PYTHON;
    expect(ph.pythonPath().length).toBeGreaterThan(0);
    if (saved === undefined) delete process.env.GM_PYTHON;
    else process.env.GM_PYTHON = saved;
  });

  test("pluginEntries：单文件 / 目录包 / 坏 manifest / entry 越界", () => {
    const dir = tempDir();
    writeSingle(dir, "alpha");
    writeSingle(dir, "_skip");
    writePkg(dir, "pkg");
    mkdirSync(join(dir, "broken"), { recursive: true });
    writeFileSync(join(dir, "broken", "plugin.json"), "{not json", "utf8");
    mkdirSync(join(dir, "noentry"), { recursive: true });
    writeFileSync(join(dir, "noentry", "plugin.json"), JSON.stringify({ id: "noentry", entry: "missing.py" }), "utf8");

    const entries = ph.pluginEntries(dir);
    expect(entries.map((e) => e.id)).toEqual(["alpha", "broken", "noentry", "pkg"]);
    expect(entries[0]?.error).toBe("");
    expect(entries[0]?.path.endsWith("alpha.py")).toBe(true);
    expect(entries[1]?.error).toContain("plugin.json 解析失败");
    expect(entries[2]?.error).toContain("找不到入口文件");
    expect(entries[3]?.error).toBe("");
    expect(entries[3]?.path.endsWith("plugin.py")).toBe(true);
  });
});

describe("pluginHost：加载与调用", () => {
  test("loadPlugins / listPluginTools：记录状态与工具，停用的给出明确错误", async () => {
    const dir = tempDir();
    writeSingle(dir, "alpha");
    writePkg(dir, "pkg");
    const calls = fakeHost((req) => {
      if ((req["plugin"] as Dict)?.["id"] === "alpha") {
        return {
          ok: true,
          tools: [{
            id: "alpha.echo", description: "回声",
            schema: { name: { type: "string" } }, permission: "read", chat: true,
          }],
        };
      }
      return { ok: true, tools: [] };
    });

    const states = await ph.loadPlugins({ pluginDir: dir, root: dir });
    expect(states["alpha"]?.ok).toBe(true);
    expect(states["pkg"]?.ok).toBe(true);
    expect(ph.cachedPluginStates()["alpha"]?.path?.endsWith("alpha.py")).toBe(true);

    const tools = await ph.listPluginTools("alpha", { pluginDir: dir, root: dir });
    expect(tools).toEqual([{
      plugin: "alpha", id: "alpha.echo", description: "回声",
      schema: { name: { type: "string" } }, permission: "read", chat: true,
    }]);
    const all = await ph.listPluginTools(undefined, { pluginDir: dir, root: dir });
    expect(all.map((t) => t.id)).toEqual(["alpha.echo"]);

    const off = await ph.loadPlugins({ pluginDir: dir, root: dir, disabled: ["alpha"] });
    expect(off["alpha"]).toMatchObject({ ok: false, error: "已停用" });
    expect(calls.length).toBeGreaterThan(0);
  });

  test("runPluginTool：请求带 tool/args，成功返回原文本", async () => {
    const dir = tempDir();
    writeSingle(dir, "alpha");
    const calls = fakeHost((req) => {
      if (req["op"] === "run") return { ok: true, result: "hi 世界", write: false };
      return { ok: true, tools: [] };
    });
    const text = await ph.runPluginTool("alpha", "alpha.echo", { name: "世界" }, { pluginDir: dir, root: dir });
    expect(text).toBe("hi 世界");
    expect(calls[0]?.req["tool"]).toBe("alpha.echo");
    expect(calls[0]?.req["args"]).toEqual({ name: "世界" });

    fakeHost(() => ({ ok: false, error: "boom" }));
    expect(await ph.runPluginTool("alpha", "alpha.echo", {}, { pluginDir: dir, root: dir }))
      .toBe("❌ 插件 alpha 执行失败：boom");
    expect(await ph.runPluginTool("nope", "x", {}, { pluginDir: dir, root: dir }))
      .toBe("❌ 插件不存在：nope");
  });

  test("错误收敛：超时 / 非 0 退出 / 非 JSON / 空输出都可读", async () => {
    const dir = tempDir();
    writeSingle(dir, "alpha");

    fakeHost(() => ({ $timeout: true }));
    expect(await ph.runPluginTool("alpha", "x", {}, { pluginDir: dir, root: dir, timeoutMs: 1000 }))
      .toContain("超时");

    fakeHost(() => ({ $code: 3, $stderr: "traceback..." }));
    const exited = await ph.runPluginTool("alpha", "x", {}, { pluginDir: dir, root: dir });
    expect(exited).toContain("退出码 3");
    expect(exited).toContain("traceback");

    fakeHost(() => ({ $raw: "not-json\n" }));
    expect(await ph.runPluginTool("alpha", "x", {}, { pluginDir: dir, root: dir }))
      .toContain("非 JSON");

    fakeHost(() => ({ $raw: "" }));
    expect(await ph.runPluginTool("alpha", "x", {}, { pluginDir: dir, root: dir }))
      .toContain("没有输出");
  });

  test("available：探测一次并缓存", async () => {
    const calls = fakeHost(() => ({ $raw: "ok\n" }));
    expect(await ph.available()).toBe(true);
    expect(await ph.available()).toBe(true);
    expect(calls.length).toBe(1);
    ph.resetAvailable();
    fakeHost(() => ({ $timeout: true }));
    expect(await ph.available()).toBe(false);
  });
});

describe("pluginManager：默认 runner 接线", () => {
  test("usePythonPluginRunner：状态与工具调用都转发给宿主", async () => {
    const pid = "hostrunner";
    writeSingle(ph.PLUGIN_DIR, pid);
    fakeHost((req) => {
      if (req["op"] === "run") return { ok: true, result: "ok", write: false };
      return { ok: true, tools: [{ id: `${pid}.demo`, description: "演示" }] };
    });
    pm.usePythonPluginRunner();

    expect(await pm.runPluginTool(pid, `${pid}.demo`, { a: 1 })).toBe("ok");

    pm.loadPlugins();
    const ready = await waitFor(() => Boolean(ph.cachedPluginStates()[pid]?.ok));
    expect(ready).toBe(true);
    expect(pm.loadedPlugins()[pid]).toMatchObject({ ok: true, error: "" });
    try {
      rmSync(join(ph.PLUGIN_DIR, pid + ".py"), { force: true });
    } catch {
      /* ignore */
    }
  });
});

describe("run_script：Python 脚本分派", () => {
  interface FakeSpec {
    exitCode?: number;
  }

  function fakeProcess(spec: FakeSpec): { proc: CodeProcess; written: string[] } {
    const written: string[] = [];
    const pending: CodeProcEvent[] = [];
    let listener: ((ev: CodeProcEvent) => void) | null = null;
    let exit: number | null = null;
    const emit = (ev: CodeProcEvent): void => {
      if (listener) listener(ev);
      else pending.push(ev);
    };
    const proc: CodeProcess = {
      write(text: string): void {
        written.push(text.trim());
      },
      kill(): void {
        exit = -1;
      },
      poll(): number | null {
        return exit;
      },
      onEvent(cb: (ev: CodeProcEvent) => void): void {
        listener = cb;
        for (const ev of pending.splice(0)) cb(ev);
        void (async () => {
          await new Promise((r) => setTimeout(r, 20));
          emit({ type: "stdout_end" });
          emit({ type: "stderr_end" });
          exit = spec.exitCode ?? 0;
        })();
      },
      close(): void {
        /* ignore */
      },
    };
    return { proc, written };
  }

  test("缺 code / 无沙箱不 spawn；正常脚本起 Python 子进程", async () => {
    let spawned = 0;
    const fake = fakeProcess({});
    const spawn = (): CodeProcess => {
      spawned += 1;
      return fake.proc;
    };

    const [empty] = await rt.runScriptTool("", { code: "  " }, { deps: { spawn } });
    expect(empty).toContain("code 为空");
    const [noRoot] = await rt.runScriptTool("", { code: "print(1)" }, { deps: { spawn } });
    expect(noRoot).toContain("需要先设置 Agent 沙箱目录");
    expect(spawned).toBe(0);

    const sandbox = tempDir("gm-script-");
    const [text, stat] = await rt.runScriptTool(sandbox, { code: "print('hi')" }, { deps: { spawn, catalog: [] } });
    expect(text).toContain("【run_script】执行完成");
    expect(stat.ok).toBe(true);
    expect(spawned).toBe(1);
  });
});
