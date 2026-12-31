# -*- coding: utf-8 -*-
"""构建可分发发布包（Windows）。

用法（仓库根目录）：
    .venv\\Scripts\\python.exe scripts\\build_release.py [--with-models] [--no-zip]

输出：
    dist/Galgame_monster-<版本>-win64/      可直接双击 Galgame_monster.bat 运行
    dist/Galgame_monster-<版本>-win64.zip   同目录压缩包

与源码仓库的区别：
- 必须先把 runtime/python 构建成精简版（scripts/build_python_runtime.py）；
- TS 依赖在临时目录执行 `bun install --production`，只带运行时依赖；
- Electron 只保留改好图标/版本信息的 Galgame_monster.exe 和 zh-CN/en-US 语言包，
  不再带重复的 electron.exe；
- resources/models（约 91MB）默认不随包（语义检索默认关闭，缺失时自动回退关键词检索）；
  需要内置模型时加 --with-models。
- 不包含 data/、.venv/、docs/、NOTES.md、.git/、tests/ 等开发内容。
"""
import argparse
import importlib.util
import json
import os
import shutil
import subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")

INCLUDE_DIRS = ["app", "web", "vendor"]
INCLUDE_FILES = [
    "gm.js", "gm.cmd", "Galgame_monster.bat",
    "app.ico", "app-512.png", "requirements.txt", "version.json", "LICENSE", "readme.md", "architecture.html", "CHANGELOG.md",
]
DESKTOP_FILES = ["main.js", "launcher.js", "preload.js", "builtin-browser.js", "package.json"]
IGNORE_NAMES = {"__pycache__", ".DS_Store", "Thumbs.db", ".pytest_cache"}


def read_version():
    with open(os.path.join(ROOT, "version.json"), "r", encoding="utf-8") as f:
        return str(json.load(f).get("version") or "0.0.0")


def copy_tree(src, dst, skip_names=()):
    os.makedirs(dst, exist_ok=True)
    for entry in os.scandir(src):
        if entry.name in IGNORE_NAMES or entry.name in skip_names:
            continue
        target = os.path.join(dst, entry.name)
        if entry.is_dir(follow_symlinks=False):
            copy_tree(entry.path, target, skip_names)
        else:
            if entry.name.endswith((".pyc", ".pyo")):
                continue
            shutil.copy2(entry.path, target)


def copy_file(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.isfile(src):
        shutil.copy2(src, dst)
        return True
    return False


def dir_size(path):
    total = 0
    count = 0
    for dp, _dirs, files in os.walk(path):
        for fn in files:
            try:
                total += os.path.getsize(os.path.join(dp, fn))
                count += 1
            except OSError:
                pass
    return total, count


def copy_resources(dst_root, with_models):
    src = os.path.join(ROOT, "resources")
    dst = os.path.join(dst_root, "resources")
    copy_tree(src, dst, skip_names=("models",))
    if not with_models:
        return
    model_src = os.path.join(src, "models")
    if not os.path.isdir(model_src):
        model_src = os.path.join(ROOT, "data", "models")
    if not os.path.isdir(model_src):
        print("提示：未找到 resources/models 或 data/models，跳过内置模型")
        return
    # 只取 fastembed（不把语音模型等 data/models 全带进发布包）
    fe = os.path.join(model_src, "fastembed")
    if not os.path.isdir(fe):
        print("提示：未找到 fastembed 模型目录，跳过内置模型")
        return
    copy_tree(fe, os.path.join(dst, "models", "fastembed"))
    notice = os.path.join(model_src, "NOTICE.md")
    if os.path.isfile(notice):
        copy_file(notice, os.path.join(dst, "models", "NOTICE.md"))
    print("已内置 semantic 模型：resources/models/fastembed")


def load_exe_meta():
    spec = importlib.util.spec_from_file_location("gm_exe_meta", os.path.join(ROOT, "scripts", "exe_meta.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def build_desktop(dst_root):
    src_desktop = os.path.join(ROOT, "desktop")
    dst_desktop = os.path.join(dst_root, "desktop")
    for name in DESKTOP_FILES:
        copy_file(os.path.join(src_desktop, name), os.path.join(dst_desktop, name))

    src_dist = os.path.join(src_desktop, "node_modules", "electron", "dist")
    if not os.path.isdir(src_dist):
        raise SystemExit("找不到 desktop/node_modules/electron/dist，请先在 desktop 执行 npm install")
    dst_dist = os.path.join(dst_desktop, "node_modules", "electron", "dist")
    os.makedirs(dst_dist, exist_ok=True)
    for entry in os.scandir(src_dist):
        if entry.name in ("electron.exe", "locales"):
            continue
        target = os.path.join(dst_dist, entry.name)
        if entry.is_dir(follow_symlinks=False):
            copy_tree(entry.path, target)
        else:
            shutil.copy2(entry.path, target)

    # 语言包只留 zh-CN / en-US（其余按 Chromium 规则回退 en-US）
    loc_src = os.path.join(src_dist, "locales")
    loc_dst = os.path.join(dst_dist, "locales")
    os.makedirs(loc_dst, exist_ok=True)
    for name in ("zh-CN.pak", "en-US.pak"):
        p = os.path.join(loc_src, name)
        if os.path.isfile(p):
            shutil.copy2(p, os.path.join(loc_dst, name))

    # 生成唯一一份已改图标/版本信息的 Galgame_monster.exe（不带原始 electron.exe）
    custom_src = os.path.join(src_dist, "Galgame_monster.exe")
    base = custom_src if os.path.isfile(custom_src) else os.path.join(src_dist, "electron.exe")
    if not os.path.isfile(base):
        raise SystemExit("找不到 electron.exe / Galgame_monster.exe，无法生成窗口壳")
    custom_dst = os.path.join(dst_dist, "Galgame_monster.exe")
    shutil.copy2(base, custom_dst)
    meta = load_exe_meta()
    meta.patch_exe_metadata(custom_dst, os.path.join(ROOT, "app.ico"))
    with open(custom_dst + ".patched", "w", encoding="utf-8") as f:
        f.write(str(getattr(meta, "EXE_PATCH_REV", "")))
    print("桌面窗口壳：Galgame_monster.exe + zh-CN/en-US 语言包")


def build_ts(dst_root):
    src_ts = os.path.join(ROOT, "ts")
    dst_ts = os.path.join(dst_root, "ts")
    copy_tree(src_ts, dst_ts, skip_names=("node_modules", "tests"))
    bun = os.path.join(ROOT, "runtime", "bun", "bun.exe")
    if not os.path.isfile(bun):
        bun = shutil.which("bun") or ""
    if not bun:
        raise SystemExit("找不到 Bun，无法安装 TS 生产依赖")
    # 发布包必须用 hoisted 布局（普通目录、无 junction/symlink）：
    # Bun 默认 isolated 布局依赖 node_modules/.bun 里的绝对 junction，zip 解压后会失效。
    print("安装 TS 生产依赖（bun install --production --linker=hoisted）…")
    r = subprocess.run(
        [bun, "install", "--production", "--frozen-lockfile", "--linker=hoisted"],
        cwd=dst_ts, capture_output=True, text=True, timeout=600,
    )
    if r.returncode != 0:
        raise SystemExit("TS 生产依赖安装失败：\n%s\n%s" % (r.stdout[-800:], r.stderr[-1600:]))
    if not os.path.isdir(os.path.join(dst_ts, "node_modules")):
        raise SystemExit("TS 生产依赖安装后没有 node_modules")


def build_runtime(dst_root):
    for name in ("python", "bun"):
        src = os.path.join(ROOT, "runtime", name)
        if not os.path.isdir(src):
            raise SystemExit("缺少 runtime/%s，请先准备运行时（Python 可运行 scripts/build_python_runtime.py）" % name)
        copy_tree(src, os.path.join(dst_root, "runtime", name))
    if not os.path.isfile(os.path.join(dst_root, "runtime", "bun", "bun.exe")):
        raise SystemExit("runtime/bun/bun.exe 不存在")


def audit_and_print(dst_root):
    print("\n=== 依赖体积审计（发布目录）===")
    parts = [
        ("runtime/python", os.path.join(dst_root, "runtime", "python")),
        ("runtime/bun", os.path.join(dst_root, "runtime", "bun")),
        ("desktop 窗口壳（含 node_modules）", os.path.join(dst_root, "desktop")),
        ("ts/node_modules", os.path.join(dst_root, "ts", "node_modules")),
        ("resources（含可选模型）", os.path.join(dst_root, "resources")),
        ("web", os.path.join(dst_root, "web")),
    ]
    for label, path in parts:
        if os.path.isdir(path):
            size, count = dir_size(path)
            print("%-34s %8.1f MB / %d 文件" % (label, size / 1048576, count))
    total, count = dir_size(dst_root)
    print("%-34s %8.1f MB / %d 文件" % ("发布目录合计", total / 1048576, count))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--with-models", action="store_true", help="把 fastembed 语义模型打进发布包（+约 91MB）")
    ap.add_argument("--no-zip", action="store_true", help="只生成目录，不压缩 zip")
    args = ap.parse_args()

    version = read_version()
    stage_name = "Galgame_monster-%s-win64" % version
    stage = os.path.join(DIST, stage_name)
    zip_path = os.path.join(DIST, stage_name + ".zip")
    os.makedirs(DIST, exist_ok=True)
    if os.path.isdir(stage):
        shutil.rmtree(stage)
    if os.path.isfile(zip_path):
        os.remove(zip_path)
    os.makedirs(stage)

    for name in INCLUDE_DIRS:
        src = os.path.join(ROOT, name)
        if os.path.isdir(src):
            copy_tree(src, os.path.join(stage, name))
    for name in INCLUDE_FILES:
        copy_file(os.path.join(ROOT, name), os.path.join(stage, name))

    copy_resources(stage, args.with_models)
    build_desktop(stage)
    build_ts(stage)
    build_runtime(stage)

    # 脚本目录（不含 __pycache__）；用于插件/运维辅助脚本
    copy_tree(os.path.join(ROOT, "scripts"), os.path.join(stage, "scripts"))

    audit_and_print(stage)
    if not args.no_zip:
        print("\n正在压缩 %s …" % zip_path)
        shutil.make_archive(os.path.join(DIST, stage_name), "zip", DIST, stage_name)
        print("完成：%s（%.1f MB）" % (zip_path, os.path.getsize(zip_path) / 1048576))
    print("发布目录：%s" % stage)


if __name__ == "__main__":
    main()
