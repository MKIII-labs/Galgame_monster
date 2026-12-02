/**
 * 插件管理器（管理面）：清单扫描 / 详情 / 启停 / zip 越界拒绝 / 安装卸载 / 运行时占位。
 * 文件名单以 util_ 开头，保证在 core.test.ts 之后加载（core 在模块加载时设置 GM_DATA_DIR）。
 * 全部在临时目录里跑：不联网、不安装内置插件、不执行任何 Python。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { strToU8, zipSync } from "fflate";

const ownDataDir = process.env.GM_DATA_DIR ? "" : mkdtempSync(join(tmpdir(), "gm-pm-test-"));
if (ownDataDir) process.env.GM_DATA_DIR = ownDataDir;
const ownRoot = process.env.GM_ROOT ? "" : mkdtempSync(join(tmpdir(), "gm-pm-root-"));
if (ownRoot) process.env.GM_ROOT = ownRoot;

const pm = await import("../../apps/server/src/domain/pluginManager.ts");

// 直接以插件管理器实际使用的 DATA_DIR 为准（全量测试时别的文件也可能改过 GM_DATA_DIR）
const PLUGIN_DIR = pm.PLUGIN_DIR;
const DATA = dirname(PLUGIN_DIR);
const CONFIG_FILE = join(DATA, "config.json");
const SRC = join(DATA, "_pm_src");
let savedConfig: string | null = null;

function writePkg(dir: string, id: string, meta: Record<string, unknown> = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify({ id, name: id, ...meta }));
  writeFileSync(join(dir, "plugin.py"), `"""${id} 插件"""\nprint("hi")\n`);
}

function rowOf(id: string): Record<string, unknown> | undefined {
  const rows = pm.listInstalled()["plugins"] as Array<Record<string, unknown>>;
  return rows.find((r) => r["id"] === id);
}

/** 建软链：普通用户没有 symlink 权限时退化为目录 junction（同样被 lstat 识别为软链）。 */
function makeLink(target: string, link: string): boolean {
  try {
    symlinkSync(target, link);
    return true;
  } catch {
    /* 无权限，再试 junction */
  }
  try {
    const r = Bun.spawnSync(["cmd.exe", "/c", "mklink", "/J", link, target], {
      stdout: "ignore", stderr: "ignore",
    });
    return r.exitCode === 0 && lstatSync(link).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 探测当前环境能否建链接（Windows 上普通权限往往只能建 junction）。 */
const canSymlink = (() => {
  const probe = mkdtempSync(join(tmpdir(), "gm-pm-link-"));
  try {
    mkdirSync(join(probe, "t"), { recursive: true });
    return makeLink(join(probe, "t"), join(probe, "l"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

beforeAll(() => {
  savedConfig = existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE, "utf8") : null;
  rmSync(PLUGIN_DIR, { recursive: true, force: true });
  rmSync(SRC, { recursive: true, force: true });
  mkdirSync(PLUGIN_DIR, { recursive: true });
  mkdirSync(SRC, { recursive: true });
});

afterAll(() => {
  if (savedConfig === null) rmSync(CONFIG_FILE, { force: true });
  else writeFileSync(CONFIG_FILE, savedConfig);
  rmSync(PLUGIN_DIR, { recursive: true, force: true });
  rmSync(SRC, { recursive: true, force: true });
  if (ownDataDir) rmSync(ownDataDir, { recursive: true, force: true });
  if (ownRoot) rmSync(ownRoot, { recursive: true, force: true });
});

describe("plugin manager", () => {
  test("清单扫描：目录包 + 单文件，跳过 _ 前缀与无 manifest 的目录", () => {
    writePkg(join(PLUGIN_DIR, "hello"), "hello", {
      description: "演示插件", version: "1.2.3", permissions: ["read", "write"],
    });
    // 老式单文件：描述取 docstring 第一行
    writeFileSync(join(PLUGIN_DIR, "legacy.py"), '"""旧式单文件插件\n第二行"""\n');
    // 应被跳过的三种
    writeFileSync(join(PLUGIN_DIR, "_private.py"), '"""隐藏"""\n');
    mkdirSync(join(PLUGIN_DIR, "_hidden"), { recursive: true });
    writeFileSync(join(PLUGIN_DIR, "_hidden", "plugin.json"), JSON.stringify({ id: "_hidden" }));
    mkdirSync(join(PLUGIN_DIR, "broken"), { recursive: true });

    const res = pm.listInstalled();
    const rows = res["plugins"] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r["id"])).toEqual(["hello", "legacy"]);

    const hello = rows[0];
    expect(hello["kind"]).toBe("package");
    expect(hello["name"]).toBe("hello");
    expect(hello["status"]).toBe("pending");
    expect(hello["enabled"]).toBe(true);
    expect(hello["permissions"]).toEqual(["read", "write"]);
    expect(String(hello["entry"]).endsWith("hello/plugin.py")).toBe(true);

    const legacy = rows[1];
    expect(legacy["kind"]).toBe("file");
    expect(legacy["description"]).toBe("旧式单文件插件");
    expect(String(legacy["path"]).endsWith("legacy.py")).toBe(true);
  });

  test("detail：目录包带 files / readme，单文件可用，非法 id 为 null", () => {
    writeFileSync(join(PLUGIN_DIR, "hello", "README.md"), "# 说明\n内容");
    writeFileSync(join(PLUGIN_DIR, "hello", "extra.txt"), "x");

    const d = pm.detail("hello") as Record<string, unknown>;
    expect(d["readme"]).toContain("# 说明");
    expect(d["files"]).toEqual(["README.md", "extra.txt", "plugin.json", "plugin.py"]);
    expect(pm.detail("legacy")?.["kind"]).toBe("file");
    expect((pm.detail("legacy") as Record<string, unknown>)["readme"]).toBe("");
    expect(pm.detail("../etc")).toBeNull();
    expect(pm.detail("not-there")).toBeNull();
  });

  test("启停开关：写 config 的 plugins_enabled / plugins_disabled", () => {
    expect(pm.setMaster(true)).toBe("");
    expect(pm.setEnabled("hello", false)).toBe("");
    const cfg = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Record<string, unknown>;
    expect(cfg["plugins_enabled"]).toBe(true);
    expect(cfg["plugins_disabled"]).toEqual(["hello"]);

    const off = rowOf("hello") as Record<string, unknown>;
    expect(off["enabled"]).toBe(false);
    expect(off["status"]).toBe("disabled");
    expect(pm.listInstalled()["enabled"]).toBe(true);

    expect(pm.setEnabled("hello", true)).toBe("");
    expect(rowOf("hello")?.["enabled"]).toBe(true);
    expect(pm.setEnabled("../x", true)).toBe("插件 id 不合法");
  });

  test("zip 越界：.. / 绝对路径 / 盘符一律拒绝", () => {
    const cases = ["../evil.py", "/abs/evil.py", "C:/evil.py", "a/../../evil.py"];
    for (const [i, name] of cases.entries()) {
      const buf = zipSync({ [name]: strToU8("print(1)") });
      const p = join(SRC, `bad${i}.zip`);
      writeFileSync(p, buf);
      const [pid, err] = pm.installZip(p);
      expect(pid).toBeNull();
      expect(err).toContain("越界路径");
    }
    expect(pm.installZip(join(SRC, "probe.txt"))).toEqual([null, "只支持 .zip 插件包"]);
  });

  test("zip 安装：允许包一层目录，重名拒绝", () => {
    const buf = zipSync({
      "pkg/plugin.json": strToU8(JSON.stringify({ id: "zipdemo", name: "Zip 包" })),
      "pkg/plugin.py": strToU8('"""zipdemo"""\n'),
    });
    const p = join(SRC, "good.zip");
    writeFileSync(p, buf);

    expect(pm.installZip(p)).toEqual(["zipdemo", ""]);
    expect(existsSync(join(PLUGIN_DIR, "zipdemo", "plugin.py"))).toBe(true);
    expect(rowOf("zipdemo")?.["name"]).toBe("Zip 包");
    expect(pm.installZip(p)).toEqual([null, "已经安装过同名插件：zipdemo"]);
  });

  test("单文件安装：成功、重名拒绝、文件名不合法", () => {
    writeFileSync(join(SRC, "singlelite.py"), '"""单文件"""\n');
    writeFileSync(join(SRC, "bad name.py"), "x");
    expect(pm.installFile(join(SRC, "singlelite.py"))).toEqual(["singlelite", ""]);
    expect(rowOf("singlelite")?.["kind"]).toBe("file");
    expect(pm.installFile(join(SRC, "singlelite.py")))
      .toEqual([null, "已经安装过同名插件：singlelite"]);
    expect(pm.installFile(join(SRC, "bad name.py"))[1]).toContain("文件名不合法");
  });

  test("本地目录安装：entry 校验与重名", () => {
    const src = join(SRC, "dirplug");
    writePkg(src, "dirplug");
    expect(pm.installDir(src)).toEqual(["dirplug", ""]);
    expect(existsSync(join(PLUGIN_DIR, "dirplug", "plugin.json"))).toBe(true);
    expect(pm.installDir(src)).toEqual([null, "已经安装过同名插件：dirplug"]);

    const noManifest = join(SRC, "nomanifest");
    mkdirSync(noManifest, { recursive: true });
    writeFileSync(join(noManifest, "x.py"), "");
    expect(pm.installDir(noManifest)).toEqual([null, "目录里没有 plugin.json"]);

    const badEntry = join(SRC, "badentry");
    writePkg(badEntry, "badentry", { entry: "missing.py" });
    expect(pm.installDir(badEntry))
      .toEqual([null, "plugin.json 的 entry 指向的文件不存在"]);
  });

  test.skipIf(!canSymlink)("本地目录安装：拒绝源目录里的软链（防逃逸）", () => {
    const src = join(SRC, "linkplug");
    writePkg(src, "linkplug");
    const outside = join(SRC, "secret_dir");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret");
    expect(makeLink(outside, join(src, "leak"))).toBe(true);
    const [pid, err] = pm.installDir(src);
    expect(pid).toBeNull();
    expect(err).toContain("软链");
    expect(existsSync(join(PLUGIN_DIR, "linkplug"))).toBe(false);
  });

  test("卸载：删除目录并清理 disabled 列表", () => {
    expect(pm.setEnabled("zipdemo", false)).toBe("");
    expect(pm.uninstall("zipdemo")).toBe("");
    expect(existsSync(join(PLUGIN_DIR, "zipdemo"))).toBe(false);
    expect(pm.uninstall("zipdemo")).toBe("没有安装这个插件");
    expect(pm.uninstall("..")).toBe("插件 id 不合法");
    const cfg = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Record<string, unknown>;
    expect(cfg["plugins_disabled"]).toEqual([]);
  });

  test("catalog：只列出内置源里真实存在的插件", () => {
    writePkg(join(pm.BUILTIN_DIR, "builtinx"), "builtinx");
    writeFileSync(join(pm.BUILTIN_DIR, "catalog.json"), JSON.stringify({
      items: [
        { id: "builtinx", name: "内置 X", description: "d", permissions: ["read"] },
        { id: "missing", name: "不存在" },
        { id: "../evil" },
        "not-a-dict",
      ],
    }));
    const out = pm.catalog();
    expect(out.map((r) => r["id"])).toEqual(["builtinx"]);
    expect(out[0]?.["name"]).toBe("内置 X");
    expect(out[0]?.["installed"]).toBe(false);
    rmSync(join(pm.BUILTIN_DIR, "builtinx"), { recursive: true, force: true });
    rmSync(join(pm.BUILTIN_DIR, "catalog.json"), { force: true });
  });

  test("运行时：未注入 runner 时明确提示未迁移，注入后展示真实状态", async () => {
    expect(await pm.runPluginTool("hello", "demo", {})).toBe(pm.RUNTIME_UNMIGRATED);
    expect(pm.loadedPlugins()).toEqual({});
    expect(rowOf("hello")?.["status"]).toBe("pending");

    pm.setPluginRunner({
      load: () => {},
      loaded: () => ({ hello: { ok: true, path: "x" }, legacy: { ok: false, error: "boom" } }),
      run: async () => "ok",
    });
    expect(rowOf("hello")?.["status"]).toBe("loaded");
    expect(rowOf("legacy")).toMatchObject({ status: "error", status_text: "boom" });
    expect(await pm.runPluginTool("hello", "demo", {})).toBe("ok");

    pm.setPluginRunner(null);
    expect(rowOf("hello")?.["status"]).toBe("pending");
    expect(await pm.runPluginTool("hello", "demo", {})).toBe(pm.RUNTIME_UNMIGRATED);
  });

  test("https 安装源校验：协议 / 大小 / Git 凭据都在联网前拒绝", async () => {
    expect(await pm.installUrl("http://example.com/a.zip"))
      .toEqual([null, "只支持 https:// 的下载地址"]);
    expect(await pm.installUrl("https://example.com/a.zip", "", "abc"))
      .toEqual([null, "插件大小声明不合法"]);
    expect(await pm.installGit("git://example.com/r.git"))
      .toEqual([null, "只支持 https:// 的公开 Git 地址"]);
    expect(await pm.installGit("https://user:pw@example.com/r.git"))
      .toEqual([null, "只支持 https:// 的公开 Git 地址"]);
  });

  test("MCP 摘要：默认值与开关错误提示", () => {
    const s = pm.mcpSummary();
    expect(s["tool_mode"]).toBe("lazy");
    expect(Array.isArray(s["servers"])).toBe(true);
    expect(pm.mcpSetEnabled("没有这个服务器", true)).toBe("没有这个 MCP 服务器");
  });
});
