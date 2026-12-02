/**
 * 收尾项单测：阅读器公式块 / AppContainer 启动回落 / 可 await 的浏览器审批。
 *
 * 全部离线：docx 现场生成，外部命令与子进程都通过注入的 runner 模拟，
 * 不会真的改 ACL、启动 AppContainer 或访问网络。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";

// 必须在导入 @gm/shared 之前指定临时数据目录（import 是静态提升的，所以用 await import）
const dataDir = mkdtempSync(join(tmpdir(), "gm-reader-formula-"));
process.env.GM_DATA_DIR = dataDir;
const extraDirs: string[] = [];

const reader = await import("../../apps/server/src/domain/reader.ts");
const exporter = await import("../../apps/server/src/domain/reader_export.ts");
const sw = await import("../../apps/server/src/domain/sandboxWin.ts");
const cp = await import("../../apps/server/src/domain/agent/toolsComputer.ts");
import type { CommandRunner } from "../../apps/server/src/domain/sandboxWin.ts";

type Dict = Record<string, unknown>;

function makeDocx(paras: string[]): Uint8Array {
  const body = paras.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join("");
  return zipSync({
    "word/document.xml": strToU8(`<w:document><w:body>${body}</w:body></w:document>`),
  });
}

afterAll(() => {
  for (const dir of [dataDir, ...extraDirs]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* Windows 上句柄偶尔还没释放，残留临时目录不影响结论 */
    }
  }
});

// ============================================================
// 阅读器：formula 块
// ============================================================

test("Word：$$…$$ / $…$ / 裸 LaTeX 产出 formula 块，字段与导出侧对齐", async () => {
  const fp = join(dataDir, "formula.docx");
  writeFileSync(fp, makeDocx([
    "$$E = mc^2$$",
    "$\\alpha + \\beta = 1$",
    "\\begin{aligned} a = b \\\\ c = d \\end{aligned}",
    "这个公式 $x^2 + y^2$ 用来验证行内保护。",
    "普通正文。",
  ]));
  const meta = await reader.parseDoc(fp, false, "formula.docx");
  const blocks = meta["blocks"] as Dict[];
  expect(blocks.length).toBe(5);

  // 块级公式：kind / latex / text / rect（Word 没有原页坐标，rect 缺省为空）
  expect(blocks[0]?.["kind"]).toBe("formula");
  expect(blocks[0]?.["latex"]).toBe("E = mc^2");
  expect(blocks[0]?.["text"]).toBe("$$E = mc^2$$");
  expect(blocks[0]?.["rect"]).toEqual([]);
  expect(blocks[0]?.["level"]).toBeUndefined();

  // 整段行内 $…$
  expect(blocks[1]?.["kind"]).toBe("formula");
  expect(blocks[1]?.["latex"]).toBe("\\alpha + \\beta = 1");

  // 裸 LaTeX 环境
  expect(blocks[2]?.["kind"]).toBe("formula");
  expect(String(blocks[2]?.["latex"])).toContain("\\begin{aligned}");

  // 正文里的行内公式：文本保留，占位表给导出侧还原
  expect(blocks[3]?.["kind"]).toBe("text");
  expect(String(blocks[3]?.["ttext"])).toContain("⟦F1⟧");
  expect((blocks[3]?.["math"] as Dict)["F1"]).toBe("x^2 + y^2");

  // 普通正文不受影响
  expect(blocks[4]?.["kind"]).toBe("text");
  expect(blocks[4]?.["math"]).toEqual({});
});

test("导出侧直接消费 formula 块：Markdown 写 $$latex$$", async () => {
  const meta: Dict = {
    name: "formula.docx", pages: 1, file_type: "docx", sizes: [[595, 842]],
    blocks: [{
      id: "d1", page: 1, kind: "formula", latex: "E = mc^2",
      text: "$$E = mc^2$$", rect: [],
    }],
  };
  const md = await exporter.exportDoc(meta, {}, "md");
  const text = md.raw.toString("utf8");
  expect(text).toContain("$$");
  expect(text).toContain("E = mc^2");
});

// ============================================================
// sandboxWin：AppContainer 启动与明确回落
// ============================================================

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gm-ac-run-"));
  extraDirs.push(dir);
  return dir;
}

test("runRestricted：SID 获取失败 → 明确回落普通子进程", async () => {
  const root = tempDir();
  const seen: string[][] = [];
  const runner: CommandRunner = async () => ({ status: 1, stdout: "", stderr: "denied" });
  const res = await sw.runRestricted(["echo", "hi"], root, {
    commandRunner: runner,
    processRunner: async (argv) => {
      seen.push(argv);
      return { code: 0, output: "hi\n" };
    },
  });
  expect(res.isolated).toBe(false);
  expect(res.reason).toContain("AppContainer 未启用，回落普通子进程");
  expect(res.code).toBe(0);
  expect(res.output).toBe("hi\n");
  expect(seen.length).toBe(1);
  sw.resetSandboxState();
});

test("runRestricted：启动器成功 → isolated=true，标记行不混进输出", async () => {
  if (process.platform !== "win32") return;   // AppContainer 只在 Windows 上有意义
  const root = tempDir();
  let launcherEnv: Record<string, string> = {};
  const runner: CommandRunner = async (cmd, args, opts) => {
    if (cmd === "icacls") return { status: 0, stdout: "S-1-15-2-999", stderr: "" };
    if (cmd === "powershell") {
      expect(args).toContain("-Command");
      launcherEnv = (opts?.env ?? {}) as Record<string, string>;
      return { status: 0, stdout: "hello\nGM_AC_EXIT:0\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const res = await sw.runRestricted(["echo", "hi"], root, {
    sid: "S-1-15-2-999",
    commandRunner: runner,
    processRunner: async () => ({ code: 9, output: "should-not-run" }),
  });
  expect(res.isolated).toBe(true);
  expect(res.code).toBe(0);
  expect(res.output).toBe("hello\n");
  expect(res.reason).toBe("");
  expect(launcherEnv["GM_AC_SID"]).toBe("S-1-15-2-999");
  expect(String(launcherEnv["GM_AC_CMDLINE"])).toContain("echo");
  sw.resetSandboxState();
});

test("runRestricted：启动器报错 → 回落并带上原因", async () => {
  if (process.platform !== "win32") return;   // AppContainer 只在 Windows 上有意义
  const root = tempDir();
  const runner: CommandRunner = async (cmd) => {
    if (cmd === "icacls") return { status: 0, stdout: "S-1-15-2-999", stderr: "" };
    return { status: 0, stdout: "GM_AC_FAIL:CreateProcess 失败（5）\n", stderr: "" };
  };
  const res = await sw.runRestricted(["x"], root, {
    sid: "S-1-15-2-999",
    commandRunner: runner,
    processRunner: async () => ({ code: 3, output: "fallback" }),
  });
  expect(res.isolated).toBe(false);
  expect(res.reason).toContain("AppContainer 未启用，回落普通子进程");
  expect(res.reason).toContain("CreateProcess");
  expect(res.code).toBe(3);
  expect(res.output).toBe("fallback");
  sw.resetSandboxState();
});

// ============================================================
// 浏览器审批：可 await 的判定
// ============================================================

test("judgeComputerAsync：外部命令给出 allow / host", async () => {
  const calls: Array<{ args: string[]; input: string }> = [];
  const res = await cp.judgeComputerAsync(
    "computer_open", { url: "https://example.com" }, "", false,
    {
      command: "helper",
      asyncRunner: async (_cmd, args, input) => {
        calls.push({ args, input });
        return {
          status: 0,
          stdout: JSON.stringify({ decision: "allow", reason: "白名单", host: "example.com" }),
          stderr: "",
        };
      },
    },
  );
  expect(res).toEqual(["allow", "白名单", "example.com"]);
  expect(calls[0]?.args).toEqual(["judge"]);
  expect(JSON.parse(calls[0]?.input ?? "{}")["name"]).toBe("computer_open");
});

test("judgeComputerAsync：外部命令失败 / 决策非法 → 保持「问一下」", async () => {
  const failed = await cp.judgeComputerAsync(
    "computer_open", { url: "https://example.com" }, "", false,
    {
      command: "helper",
      asyncRunner: async () => ({ status: 1, stdout: "", stderr: "boom" }),
    },
  );
  expect(failed[0]).toBe("ask");
  expect(failed[1]).toContain("无法判定");

  const weird = await cp.judgeComputerAsync(
    "computer_open", { url: "https://example.com" }, "", false,
    {
      command: "helper",
      asyncRunner: async () => ({ status: 0, stdout: '{"decision":"yes"}', stderr: "" }),
    },
  );
  expect(weird[0]).toBe("ask");
});

test("judgeComputerAsync：没有外部命令时用进程内 policy 判定", async () => {
  const res = await cp.judgeComputerAsync(
    "computer_open", { url: "https://mail.google.com" }, "", false, {},
  );
  expect(res[0]).toBe("deny");   // 内置禁区 / Computer Use 未开启都属于硬拒绝
});
