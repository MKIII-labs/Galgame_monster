/**
 * codesym / worktree / exportMd / sandboxLauncher / deploy / computer 的单测。
 * 全部在临时目录里跑；deploy / computer 只做「可注入 runner 的命令拼装」，
 * 不会真的发布站点或打开浏览器。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "gm-ts-codesym-"));
process.env.GM_DATA_DIR = dataDir;
delete process.env.GM_DEPLOY_CMD;
delete process.env.GM_COMPUTER_CMD;

const cleanups: string[] = [dataDir];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(d);
  return d;
}

afterAll(() => {
  for (const d of cleanups.reverse()) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* Windows 上缓存文件句柄偶尔晚释放，残留不影响测试结论 */
    }
  }
});

describe("codesym：Python ast / 正则回退", () => {
  test("Python 定义 / 引用 / 调用 / 测试映射", async () => {
    const root = tempDir("gm-sym-");
    mkdirSync(join(root, "pkg"), { recursive: true });
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "pkg", "util.py"), [
      '"""工具模块"""',
      "import os",
      "from pkg.other import helper as hp",
      "",
      "class Box:",
      '    """盒子"""',
      "",
      "    def put(self, value):",
      '        """放入"""',
      "        helper(value)",
      "        return value",
      "",
      "def open_box(path):",
      "    b = Box()",
      "    return b.put(path)",
      "",
    ].join("\n"));
    writeFileSync(join(root, "tests", "test_util.py"), [
      "def test_open_box():",
      '    result = open_box("x")',
      "    assert result",
      "",
    ].join("\n"));

    const sym = await import("../../apps/server/src/domain/codesym.ts");

    const got = sym.lookup(root, "put");
    expect(got.known).toBe(true);
    expect(got.defs[0][0]).toBe("pkg/util.py");
    expect(got.defs[0][1].qual).toBe("Box.put");
    expect(got.defs[0][1].sig).toBe("(value)");
    expect(got.defs[0][1].doc).toBe("放入");
    // 本机有 Python 时走 ast（high）；没有解释器时回退正则（low），两种都不能丢结果。
    expect(["low", "high"]).toContain(got.defs[0][1].confidence);
    const py = Bun.which("python") || Bun.which("python3");
    if (py) expect(got.defs[0][1].confidence).toBe("high");
    expect(got.calls.some(([rel, c]) => rel === "pkg/util.py" && c.qual === "open_box"))
      .toBe(true);

    // 符号 → 文件加权：定义 0.10，引用 / 调用 0.03，取最大
    const boost = sym.boostMap(root, ["Box"]);
    expect(boost["pkg/util.py"]).toBe(0.1);

    // 路径与符号两种写法都能找到测试
    expect(sym.testsFor(root, "pkg/util.py")).toContain("tests/test_util.py");
    expect(sym.testsFor(root, "open_box")).toContain("tests/test_util.py");

    const impact = sym.impact(root, "put");
    expect(impact).toContain("影响面（符号）：put");
    expect(impact).toContain("def put(value)");
    expect(impact).toContain("【调用者】");
    expect(impact).toContain("【相关测试】");

    const byFile = sym.impact(root, "pkg/util.py");
    expect(byFile).toContain("影响面（文件）：pkg/util.py");
    expect(byFile).toContain("【直接依赖它的文件】");

    expect(sym.impact(root, "不存在的符号")).toContain("符号图里没有");
  });

  test("JS / TS 函数与箭头函数都能抽到定义", async () => {
    const root = tempDir("gm-sym-js-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "app.ts"), [
      "export function greet(name: string) {",
      "  return helper(name);",
      "}",
      "const shout = (v: string) => greet(v);",
      "",
    ].join("\n"));

    const sym = await import("../../apps/server/src/domain/codesym.ts");
    const got = sym.lookup(root, "greet");
    expect(got.defs[0][1].name).toBe("greet");
    expect(got.defs[0][1].confidence).toBe("low");
    expect(sym.lookup(root, "shout").defs.length).toBe(1);
    // 调用行（helper）进 calls；定义行本身不算引用
    const helper = sym.lookup(root, "helper");
    expect(helper.calls.length).toBe(1);
    expect(helper.calls[0][1].line).toBe(2);
  });

  test("源码里的 __proto__ / constructor 不会撞原型链", async () => {
    const root = tempDir("gm-sym-proto-");
    writeFileSync(join(root, "a.js"), [
      "const p = obj.__proto__;",
      "function constructor() { return p; }",
      "",
    ].join("\n"));

    const sym = await import("../../apps/server/src/domain/codesym.ts");
    // 之前反向索引用普通对象：__proto__ 命中原型链，derive 直接抛错
    expect(() => sym.lookup(root, "__proto__")).not.toThrow();
    expect(sym.lookup(root, "__proto__").refs.length).toBe(1);
    expect(sym.lookup(root, "constructor").defs.length).toBe(1);
  });
});

describe("worktree：路径 / 命名 / 命令拼装", () => {
  test("安全目录名：非 ASCII 走内容哈希后缀", async () => {
    const wt = await import("../../apps/server/src/domain/worktree.ts");
    const raw = "中文 id/../x";
    const name = wt.safeWorktreeName(raw);
    expect(name).toMatch(/^[0-9A-Za-z_.-]+$/);
    expect(name.endsWith("-" + createHash("sha1").update(raw).digest("hex").slice(0, 6)))
      .toBe(true);
    expect(wt.safeWorktreeName("agent-01").startsWith("agent-01-")).toBe(true);
    expect(wt.safeWorktreeName("").startsWith("agent-")).toBe(true);
  });

  test("repoInfo / applyCheck 的命令拼装（注入 runner，不跑 git）", async () => {
    const wt = await import("../../apps/server/src/domain/worktree.ts");
    const root = tempDir("gm-wt-");
    const calls: Array<{ args: string[]; input?: Buffer | string }> = [];
    wt.setGitRunner((_cmd, args, opts) => {
      calls.push({ args, input: opts.input });
      if (args.includes("--show-toplevel")) {
        return { status: 0, stdout: Buffer.from(root + "\n"), stderr: Buffer.alloc(0) };
      }
      return { status: 0, stdout: Buffer.from("HEAD\n"), stderr: Buffer.alloc(0) };
    });
    try {
      const [info, err] = wt.repoInfo(root);
      expect(err).toBe("");
      expect(info!.repo).toBe(root);
      expect(info!.rel).toBe("");
      expect(calls[0].args).toEqual(["-C", root, "rev-parse", "--show-toplevel"]);
      expect(calls[1].args).toEqual(["-C", root, "rev-parse", "--verify", "HEAD"]);

      const [ok, applyErr] = wt.applyCheck(root, Buffer.from("patch"));
      expect([ok, applyErr]).toEqual([true, ""]);
      const last = calls[calls.length - 1];
      expect(last.args).toEqual([
        "-C", root, "apply", "--check", "--binary", "--whitespace=nowarn",
      ]);
      expect(String(last.input)).toBe("patch");
    } finally {
      wt.setGitRunner(null);
    }
  });

  test("repoInfo：目录不存在 / 不是仓库时返回明确错误", async () => {
    const wt = await import("../../apps/server/src/domain/worktree.ts");
    expect(wt.repoInfo(join(tempDir("gm-wt-miss-"), "nope"))[1]).toBe("沙箱目录不存在");

    const root = tempDir("gm-wt-norepo-");
    wt.setGitRunner(() => ({
      status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from("fatal: not a git repository"),
    }));
    try {
      expect(wt.repoInfo(root)[1]).toBe("沙箱不是 git 仓库");
    } finally {
      wt.setGitRunner(null);
    }
  });

  test("create：建不成时降级为 ok=false + 明确错误，不抛异常", async () => {
    const wt = await import("../../apps/server/src/domain/worktree.ts");
    const bad = wt.create(join(tempDir("gm-wt-bad-"), "missing"), "agent");
    expect(bad.ok).toBe(false);
    expect(bad.error).toBe("沙箱目录不存在");
    expect(bad.display().startsWith("worktree:agent-")).toBe(true);

    const root = tempDir("gm-wt-err-");
    wt.setGitRunner(() => ({
      status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from("fatal: no repo"),
    }));
    try {
      const w = wt.create(root, "agent");
      expect(w.ok).toBe(false);
      expect(w.error).toBe("沙箱不是 git 仓库");
      expect(() => wt.remove(w)).not.toThrow();
    } finally {
      wt.setGitRunner(null);
    }
  });
});

describe("exportMd / sandboxLauncher", () => {
  test("文件名收敛与会话 Markdown", async () => {
    const ex = await import("../../apps/server/src/domain/exportMd.ts");
    expect(ex.mdName('a/b:c*?"<>|d', "fb")).toBe("a_b_c_d");
    expect(ex.mdName("  ..  ", "fb")).toBe("fb");
    expect(ex.mdName("x".repeat(100), "fb")).toHaveLength(60);

    const md = ex.sessionMarkdown({
      title: "标题",
      messages: [
        { role: "system", content: "sys" },
        {
          role: "user", content: "你好", vision: "一张图",
          docs: [{ name: "a.pdf" }], images: [{ name: "p.png" }],
        },
        { role: "assistant", content: "回复", interrupted: true },
      ],
    });
    expect(md.startsWith("# 标题\n\n")).toBe(true);
    expect(md).toContain("- 消息数：3");
    expect(md).toContain("### 我");
    expect(md).toContain("> 附件：a.pdf");
    expect(md).toContain("> 图片识别：一张图");
    expect(md).toContain("![图片](uploads/p.png)");
    expect(md).toContain("这条回复曾被中断");
    expect(md).not.toContain("sys");
  });

  test("启动器：载荷解码 / 退出码 / 可注入执行器", async () => {
    const sl = await import("../../apps/server/src/domain/sandboxLauncher.ts");
    const raw = Buffer.from(JSON.stringify({
      argv: ["echo", "hi"], shell_cmd: "", cwd: "", network: false,
    })).toString("base64");

    const payload = sl.decodePayload(raw)!;
    expect(payload.argv).toEqual(["echo", "hi"]);
    expect(payload.shell_cmd).toBe("");
    expect(payload.network).toBe(false);
    // network 缺省为 true
    const raw2 = Buffer.from(JSON.stringify({ argv: [] })).toString("base64");
    expect(sl.decodePayload(raw2)!.network).toBe(true);
    expect(sl.decodePayload("###")).toBeNull();

    let seen: string[] = [];
    expect(await sl.main(["launcher", raw], {
      runDirect: (p) => { seen = p.argv; return 7; },
    })).toBe(7);
    expect(seen).toEqual(["echo", "hi"]);

    const errs: string[] = [];
    expect(await sl.main(["launcher", "###"], {
      runDirect: () => 0,
      stderr: (text) => errs.push(text),
    })).toBe(3);
    expect(errs[0]).toContain("[sandbox-launcher]");
    expect(await sl.main(["launcher"])).toBe(2);
  });
});

describe("deploy / computer：注入 runner 的命令拼装", () => {
  test("deploy_site：list / publish / stop 的 argv 与 JSON 负载", async () => {
    const dp = await import("../../apps/server/src/domain/agent/toolsDeploy.ts");
    const root = tempDir("gm-deploy-");
    const calls: Array<{ cmd: string; args: string[]; input: string }> = [];
    const runner = (cmd: string, args: string[], input: string) => {
      calls.push({ cmd, args, input });
      if (args[0] === "list") {
        return {
          status: 0, stderr: "",
          stdout: JSON.stringify({
            sites: [{
              id: "s1", name: "站点", url: "http://127.0.0.1:7801/",
              running: true, lan_url: "http://192.168.1.2:7801/",
            }],
          }),
        };
      }
      if (args[0] === "stop") {
        return { status: 0, stderr: "", stdout: JSON.stringify({ ok: true, id: "s1" }) };
      }
      return {
        status: 0, stderr: "",
        stdout: JSON.stringify({
          site: {
            id: "s1", name: "站点", url: "http://127.0.0.1:7801/",
            has_index: false, files: 3, bytes: 2048,
          },
        }),
      };
    };

    const listText = await dp.tDeploySite(root, { action: "list" }, { command: "deploy-helper", runner });
    expect(listText).toContain("已发布站点：");
    expect(listText).toContain("局域网：http://192.168.1.2:7801/");
    expect(calls[0]).toEqual({ cmd: "deploy-helper", args: ["list"], input: "{}" });

    const pub = await dp.tDeploySite(root, { path: ".", name: "站点", port: "7801" },
      { command: "deploy-helper", runner });
    expect(calls[1].args).toEqual(["publish"]);
    const payload = JSON.parse(calls[1].input) as Record<string, unknown>;
    expect(payload["name"]).toBe("站点");
    expect(payload["port"]).toBe(7801);
    expect(payload["source_label"]).toBe(".");
    // CI 的临时目录可能是 8.3 短路径（RUNNER~1），统一解析成长路径再比较。
    expect(realpathSync.native(String(payload["path"])).toLowerCase())
      .toBe(realpathSync.native(root).toLowerCase());
    expect(pub).toContain("提示：目录里没有 index.html");
    expect(pub).toContain("文件 3 个 / 2.0 KB");
    expect(pub).toContain("GM_PREVIEW_URL:http://127.0.0.1:7801/");

    const stop = await dp.tDeploySite(root, { action: "stop", site_id: "s1" },
      { command: "deploy-helper", runner });
    expect(stop).toBe("已停止站点：s1");
    expect(calls[2].args).toEqual(["stop"]);

    // 没配置外部命令：走内置静态发布服务（空注册表给提示），不再报错
    const builtin = await dp.tDeploySite(root, { action: "list" }, { runner });
    expect(builtin.startsWith("❌")).toBe(false);
    expect(calls.length).toBe(3);
  });

  test("computer：工具转发 / 审批预判 / 动作摘要", async () => {
    const cp = await import("../../apps/server/src/domain/agent/toolsComputer.ts");
    const root = tempDir("gm-computer-");
    const calls: Array<{ args: string[]; input: string }> = [];
    const runner = (_cmd: string, args: string[], input: string) => {
      calls.push({ args, input });
      if (args[0] === "judge") {
        return {
          status: 0, stderr: "",
          stdout: JSON.stringify({ decision: "allow", reason: "", host: "example.com" }),
        };
      }
      return { status: 0, stderr: "", stdout: JSON.stringify({ text: "已打开" }) };
    };
    const deps = { command: "computer-helper", runner };

    expect(cp.tComputerOpen(root, { url: "https://example.com" }, false, deps))
      .toBe("已打开");
    expect(calls[0].args).toEqual(["computer_open"]);
    const payload = JSON.parse(calls[0].input) as Record<string, unknown>;
    expect((payload["args"] as Record<string, unknown>)["url"]).toBe("https://example.com");
    expect(payload["sandbox"]).toBe(root);

    expect(cp.tComputerSee(root, {}, false, deps)).toBe("已打开");
    expect(calls[1].args).toEqual(["computer_see"]);

    const judged = cp.judgeComputer(
      "computer_open", { url: "https://example.com" }, root, false, deps,
    );
    expect(judged).toEqual(["allow", "", "example.com"]);
    expect(calls[2].args).toEqual(["judge"]);
    const judgePayload = JSON.parse(calls[2].input) as Record<string, unknown>;
    expect(judgePayload["name"]).toBe("computer_open");
    expect(judgePayload["unrestricted"]).toBe(false);

    expect(cp.computerToolText("computer_act", { action: "type", value: "abc", ref: "e1" }))
      .toBe("操作页面：type [e1] 输入 3 字");
    expect(cp.computerToolText("computer_open", {})).toContain("未指定");
    expect(cp.computerToolText("computer_read", { kind: "window" })).toBe("读取页面：window");

    // 没配置外部命令：judge 按「问一下」处理，不放行
    const fallback = cp.judgeComputer("computer_open", { url: "https://example.com" });
    expect(fallback[0]).toBe("ask");
    expect(fallback[1]).toContain("无法判定");
  });
});
