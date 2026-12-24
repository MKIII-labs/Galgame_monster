# -*- coding: utf-8 -*-
"""Python 插件 ABI 所需的路径常量与版本号（其余业务存储已迁到 TS）。"""
import json
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read_app_version():
    """版本唯一源：仓库根目录 version.json（读不到时用兜底值）。"""
    try:
        with open(os.path.join(ROOT, "version.json"), "r", encoding="utf-8") as f:
            v = str((json.load(f) or {}).get("version") or "").strip()
        if re.match(r"^\d+\.\d+\.\d+", v):
            return v
    except Exception:
        pass
    return "3.12.1"


APP_VERSION = _read_app_version()
# 运行时数据（整目录 gitignore）。GM_DATA_DIR 可指向隔离的临时数据目录供测试使用。
DATA_DIR = os.environ.get("GM_DATA_DIR") or os.path.join(ROOT, "data")

os.makedirs(DATA_DIR, exist_ok=True)
