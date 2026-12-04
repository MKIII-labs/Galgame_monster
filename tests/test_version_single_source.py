# -*- coding: utf-8 -*-
"""版本单一源：Python 侧与根目录 version.json 保持一致。"""
import json
import os

import app.store as store

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def test_app_version_follows_version_json():
    with open(os.path.join(ROOT, "version.json"), "r", encoding="utf-8") as f:
        expected = str((json.load(f) or {}).get("version") or "").strip()
    assert expected
    assert store.APP_VERSION == expected
