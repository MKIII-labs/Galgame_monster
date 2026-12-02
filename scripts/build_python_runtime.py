# -*- coding: utf-8 -*-
"""构建随发布包的便携 Python 运行时（runtime/python，不入库）。

用法（仓库根目录）：
    .venv\\Scripts\\python.exe scripts\\build_python_runtime.py

做法：复制基础 Python 的 exe / DLL / 标准库，再复制 .venv 的 site-packages。
目标机器不需要安装 Python，也不需要联网装依赖。生成后约 700MB。

注意：
- 开发环境仍然用 .venv；本脚本只负责生成发布用的 runtime/python。
- 发布 zip 时包含 runtime/python 与 runtime/bun（两者都在 .gitignore 中）。
"""
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = os.path.abspath(sys.base_prefix)
SITE = os.path.join(ROOT, ".venv", "Lib", "site-packages")
DEST = os.path.join(ROOT, "runtime", "python")

TOP_FILES = [
    "python.exe", "pythonw.exe", "python3.dll", "LICENSE.txt",
    "vcruntime140.dll", "vcruntime140_1.dll",
]
SKIP_LIB = {"site-packages", "test", "idlelib", "__pycache__"}
SKIP_SITE = {"__pycache__"}
SKIP_SUFFIX = (".pyc", ".pyo")


def size_of(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def copy_tree(src, dst, skip_dirs=()):
    os.makedirs(dst, exist_ok=True)
    for entry in os.scandir(src):
        target = os.path.join(dst, entry.name)
        if entry.is_dir(follow_symlinks=False):
            if entry.name in skip_dirs:
                continue
            copy_tree(entry.path, target, skip_dirs)
        else:
            if entry.name.endswith(SKIP_SUFFIX):
                continue
            shutil.copy2(entry.path, target)


def main():
    if not os.path.isdir(SITE):
        raise SystemExit("找不到 .venv\\Lib\\site-packages，请先用 .venv 安装 requirements.txt")
    if not os.path.isfile(os.path.join(BASE, "python.exe")):
        raise SystemExit("基础 Python 目录无效：%s" % BASE)
    if os.path.isdir(DEST):
        print("清理旧运行时：%s" % DEST)
        shutil.rmtree(DEST)
    os.makedirs(DEST, exist_ok=True)

    print("基础 Python：%s" % BASE)
    for name in TOP_FILES:
        src = os.path.join(BASE, name)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(DEST, name))
    for name in os.listdir(BASE):
        if name.startswith("python3") and name.endswith(".dll"):
            src = os.path.join(BASE, name)
            if os.path.isfile(src):
                shutil.copy2(src, os.path.join(DEST, name))

    print("复制 DLLs …")
    copy_tree(os.path.join(BASE, "DLLs"), os.path.join(DEST, "DLLs"))
    tcl = os.path.join(BASE, "tcl")
    if os.path.isdir(tcl):
        print("复制 tcl …")
        copy_tree(tcl, os.path.join(DEST, "tcl"))
    print("复制标准库 Lib …")
    copy_tree(os.path.join(BASE, "Lib"), os.path.join(DEST, "Lib"), SKIP_LIB)
    print("复制 site-packages …")
    copy_tree(SITE, os.path.join(DEST, "Lib", "site-packages"), SKIP_SITE)

    py = os.path.join(DEST, "python.exe")
    check_dir = tempfile.mkdtemp(prefix="gm-py-check-")
    env = dict(os.environ)
    env["GM_DATA_DIR"] = check_dir
    checks = [
        ("stdlib", "import sys, sqlite3, ssl, ctypes; print(sys.version)"),
        ("deps", "import requests, yaml, numpy, soundfile, PIL, reportlab, "
                 "matplotlib, cryptography, qrcode, aiohttp, edge_tts, "
                 "sherpa_onnx, pypdf, pypdfium2, fastembed, winpty, uiautomation; "
                 "print('deps ok')"),
        ("app", "import app.capabilities; print('app ok')"),
    ]
    for name, code in checks:
        print("验证 %s …" % name)
        r = subprocess.run([py, "-c", code], cwd=ROOT, env=env,
                           capture_output=True, text=True, timeout=300)
        if r.returncode != 0:
            raise SystemExit("[%s] 失败：\n%s\n%s" % (name, r.stdout, r.stderr))
        print(r.stdout.strip())
    shutil.rmtree(check_dir, ignore_errors=True)

    print("完成：%s（%.1f MB）" % (DEST, size_of(DEST) / 1024 / 1024))
    print("发布包需包含 runtime/python 与 runtime/bun；可排除 .venv。")


if __name__ == "__main__":
    main()
