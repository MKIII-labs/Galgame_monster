# -*- coding: utf-8 -*-
"""构建随发布包的便携 Python 运行时（runtime/python，不入库）。

用法（仓库根目录）：
    .venv\\Scripts\\python.exe scripts\\build_python_runtime.py

做法：复制基础 Python 的 exe / DLL / 标准库，再按「运行时依赖闭包」复制
.venv 的 site-packages。只包含：
  - fastembed（本地向量检索，embed_host.py 用）
  - debugpy（IDE Python 调试；.venv 未安装时跳过并提示）
  - pip（保留给插件自行 python -m pip install）
另外仍会带入 fastembed 自己的传递依赖（numpy / onnxruntime / pillow 等）。
不进运行时：Pillow 以外的开发脚本依赖、matplotlib / pypdf / 测试工具等。

注意：
- 开发环境仍然用 .venv；本脚本只负责生成发布用的 runtime/python。
- 发布 zip 时包含 runtime/python 与 runtime/bun（两者都在 .gitignore 中）。
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
import importlib.metadata as md

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = os.path.abspath(sys.base_prefix)
SITE = os.path.join(ROOT, ".venv", "Lib", "site-packages")
DEST = os.path.join(ROOT, "runtime", "python")

TOP_FILES = [
    "python.exe", "pythonw.exe", "python3.dll", "LICENSE.txt",
    "vcruntime140.dll", "vcruntime140_1.dll",
]
SKIP_LIB = {"site-packages", "test", "idlelib", "tkinter", "ensurepip", "__pycache__"}
SKIP_SUFFIX = (".pyc", ".pyo")

# 运行时需要的发行包根；pip 额外保留给插件安装。
RUNTIME_ROOTS = ["fastembed", "debugpy"]
KEEP_DISTS = ["pip"]


def size_of(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def _norm(name):
    return re.sub(r"[-_.]+", "-", str(name or "").strip().lower())


def _dist_name(dist, attr):
    val = None
    try:
        val = dist.metadata.get(attr)
    except Exception:
        val = None
    return _norm(val)


def collect_runtime_dists():
    """解析 fastembed / debugpy 的运行时依赖闭包（只取当前环境适用的依赖）。"""
    try:
        from packaging.requirements import Requirement
    except Exception:
        Requirement = None

    dists = {}
    for d in md.distributions(path=[SITE]):
        name = _norm(d.metadata.get("Name"))
        if name:
            dists[name] = d

    def deps_of(dist):
        out = []
        for raw in (dist.requires or []):
            req = None
            if Requirement is not None:
                try:
                    req = Requirement(raw)
                except Exception:
                    continue
                if req.marker is not None:
                    try:
                        if not req.marker.evaluate({"extra": ""}):
                            continue
                    except Exception:
                        continue
                out.append(_norm(req.name))
            else:
                if "extra" in raw and ";" in raw:
                    continue
                name = re.split(r"[<>=!~\[; ]", raw.strip(), maxsplit=1)[0]
                out.append(_norm(name))
        return [x for x in out if x]

    wanted = []
    for root in RUNTIME_ROOTS:
        rn = _norm(root)
        if rn in dists:
            wanted.append(rn)
        else:
            print("提示：.venv 未安装 %s，运行时将不包含它" % root)

    seen = set()
    stack = list(wanted)
    while stack:
        name = stack.pop()
        if name in seen:
            continue
        dist = dists.get(name)
        if not dist:
            continue
        seen.add(name)
        stack.extend(deps_of(dist))

    for extra in KEEP_DISTS:
        en = _norm(extra)
        if en in dists:
            seen.add(en)
    return dists, sorted(seen)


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


def copy_dist_files(dists, selected, dst_site):
    """按 dist.files 精确复制文件，避免把整个 .venv / 开发依赖带进运行时。"""
    os.makedirs(dst_site, exist_ok=True)
    missing = []
    for name in selected:
        dist = dists.get(name)
        if not dist:
            continue
        files = list(dist.files or [])
        if not files:
            missing.append(name)
            continue
        for rel in files:
            rel_s = str(rel)
            if rel_s.endswith(SKIP_SUFFIX) or "__pycache__" in rel_s.replace("\\", "/").split("/"):
                continue
            src = os.path.join(SITE, rel_s)
            if not os.path.isfile(src):
                continue
            dst = os.path.join(dst_site, rel_s)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
    if missing:
        print("提示：以下发行包没有文件清单，未复制：%s" % ", ".join(missing))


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
    print("复制标准库 Lib …")
    copy_tree(os.path.join(BASE, "Lib"), os.path.join(DEST, "Lib"), SKIP_LIB)

    dists, selected = collect_runtime_dists()
    print("复制运行时 site-packages（%d 个发行包）…" % len(selected))
    print("  " + ", ".join(selected))
    dst_site = os.path.join(DEST, "Lib", "site-packages")
    copy_dist_files(dists, selected, dst_site)

    py = os.path.join(DEST, "python.exe")
    check_dir = tempfile.mkdtemp(prefix="gm-py-check-")
    env = dict(os.environ)
    env["GM_DATA_DIR"] = check_dir
    checks = [
        ("stdlib", "import sys, sqlite3, ssl, ctypes; print(sys.version)"),
        ("fastembed", "import fastembed, PIL; print('fastembed ok')"),
        ("pip", "import pip; print('pip', pip.__version__)"),
        ("app", "import app.capabilities; print('app ok')"),
    ]
    if "debugpy" in selected:
        checks.insert(2, ("debugpy", "import debugpy; print('debugpy ok')"))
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
