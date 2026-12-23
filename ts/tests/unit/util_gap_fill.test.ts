/**
 * 迁移缺口补齐：settings 迁移 / nudge / exec / files。
 * 文件名必须排在 core.test.ts 之后：core 在模块加载时设置 GM_DATA_DIR。
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SETTINGS_VERSION, ensureMigrated, validatePatch } from "../../apps/server/src/domain/settings.ts";
import {
  callSignatureWithScript, scriptStamp, shellIdle,
} from "../../apps/server/src/domain/agent/exec.ts";
import {
  findSymbol, listStepsTool, readToolResultNotice,
  recoverFile, redoStep, undoStep,
} from "../../apps/server/src/domain/agent/files.ts";
import { snap } from "../../apps/server/src/domain/agent/writeTools.ts";
import { redoToken, registerUndo, undoToken } from "../../apps/server/src/domain/agent/undoStore.ts";

const workDir = mkdtempSync(join(tmpdir(), "gm-gap-fill-"));

afterAll(() => {
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* Windows 句柄偶尔延迟释放 */
  }
});

describe("settings_center.ensure_migrated", () => {
  test("配置缺失：创建默认配置并写 config_version", () => {
    const saved: Array<Record<string, unknown>> = [];
    const res = ensureMigrated({
      configFile: join(workDir, "missing.json"),
      load: () => ({ theme: "light" }),
      save: (cfg) => saved.push(cfg),
    });
    expect(res.created).toBe(true);
    expect(res.migrated).toBe(false);
    expect(saved.length).toBe(1);
    expect(saved[0]?.["config_version"]).toBe(SETTINGS_VERSION);
  });

  test("已是当前版本：幂等，不写盘", () => {
    const p = join(workDir, "v2.json");
    writeFileSync(p, JSON.stringify({ config_version: SETTINGS_VERSION }), "utf8");
    let saves = 0;
    const res = ensureMigrated({ configFile: p, load: () => ({}), save: () => { saves += 1; } });
    expect(res).toEqual({ migrated: false, created: false, backup: "" });
    expect(saves).toBe(0);
  });

  test("旧版本：先备份再补 config_version", () => {
    const p = join(workDir, "v1.json");
    const original = JSON.stringify({ config_version: 1, theme: "dark" });
    writeFileSync(p, original, "utf8");
    const saved: Array<Record<string, unknown>> = [];
    const res = ensureMigrated({
      configFile: p,
      load: () => ({ theme: "dark" }),
      save: (cfg) => saved.push(cfg),
      now: new Date(2024, 0, 2, 3, 4, 5),
    });
    expect(res.migrated).toBe(true);
    expect(res.from).toBe(1);
    expect(res.to).toBe(SETTINGS_VERSION);
    expect(res.backup.endsWith(".backup-20240102-030405")).toBe(true);
    expect(existsSync(res.backup)).toBe(true);
    expect(readFileSync(res.backup, "utf8")).toBe(original);
    expect(saved[0]?.["config_version"]).toBe(SETTINGS_VERSION);
  });

  test("未知键不报错；已知类型仍校验", () => {
    expect(validatePatch({ whatever: 123 })).toEqual([]);
    expect(validatePatch({ settings_level: "nope" })[0]?.key).toBe("settings_level");
  });
});

describe("exec 缺口", () => {
  test("shellIdle：只认 PowerShell 提示符", () => {
    expect(shellIdle("abc\r\nPS C:\\work> ")).toBe(true);
    expect(shellIdle("PS C:\\work> ")).toBe(true);
    expect(shellIdle("PS C:\\work> dir")).toBe(false);
    expect(shellIdle("no prompt here")).toBe(false);
  });

  test("scriptStamp / callSignatureWithScript 带脚本指纹", () => {
    const p = join(workDir, "cmd.py");
    writeFileSync(p, "print(1)\n", "utf8");
    const stamp = scriptStamp(workDir, { argv: ["cmd.py", "--flag"] });
    expect(stamp.startsWith("cmd.py:")).toBe(true);
    expect(stamp.split(":").length).toBeGreaterThanOrEqual(3);
    expect(scriptStamp(workDir, { argv: ["nope.py"] })).toBe("");
    expect(scriptStamp(workDir, { argv: "cmd.py" })).toBe("");
    const sig = callSignatureWithScript(workDir, "run_command", { argv: ["cmd.py"] });
    expect(sig.startsWith("run_command|")).toBe(true);
    expect(sig).toContain("cmd.py:");
    expect(callSignatureWithScript(workDir, "read_file", { path: "a" }))
      .toBe(callSignatureWithScript(workDir, "read_file", { path: "a" }));
  });
});

describe("tools_files 缺口", () => {
  test("readToolResultNotice 固定提示", () => {
    expect(readToolResultNotice().text).toContain("read_tool_result");
  });

  test("findSymbol：定义与引用", () => {
    const dir = join(workDir, "symbols");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.py"), "def hello():\n    pass\n\nprint(hello())\n", "utf8");
    const res = findSymbol(dir, { name: "hello" });
    expect(res.text).toContain("定义 1 处");
    expect(res.text).toContain("a.py:1");
    expect(res.text).toContain("a.py:4");
    expect(findSymbol(dir, { name: "" }).text).toContain("请提供");
  });

  test("写后快照：missing / list / recover / undo / redo", () => {
    const sid = `gap-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const dir = join(workDir, "undo");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "note.txt");
    writeFileSync(file, "hello", "utf8");
    const op = snap(file);
    const token = registerUndo(sid, [op], "写 note");
    expect(token).toBeTruthy();
    unlinkSync(file);

    const listed = listStepsTool(dir, {}, { sid }).text;
    expect(listed).toContain(token as string);
    expect(listed).toContain("文件已丢失");

    const recovered = recoverFile(dir, { path: "note.txt" }, { sid });
    expect(recovered.text).toContain("恢复 1 个文件");
    expect(readFileSync(file, "utf8")).toBe("hello");

    expect(undoStep(dir, { token }, { sid }).text).toContain("已撤销");
    expect(redoStep(dir, { token }, { sid }).text).toContain("已重做");
    expect(redoStep(dir, { token: "missing" }, { sid }).text).toContain("重做失败");
  });

  test("大文件写后快照被截断时拒绝 redo（不能把文件截成 1MB）", () => {
    const sid = `gap-big-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const dir = join(workDir, "undo-big");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "big.txt");
    const before = "a".repeat(2 * 1024 * 1024);
    writeFileSync(file, before, "utf8");
    const op = snap(file);                     // 写前快照（完整）
    const after = before + "tail";             // 写后 > 1MB，captureAfter 只留前 1MB
    writeFileSync(file, after, "utf8");
    const token = registerUndo(sid, [op], "写 big");
    expect(token).toBeTruthy();
    expect(undoToken(token as string)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(before);
    // 写后快照不完整：拒绝重做，文件保持撤销后的完整内容
    expect(redoToken(token as string)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});
