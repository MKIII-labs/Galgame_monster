# -*- coding: utf-8 -*-
"""插件 ABI 冒烟：Python 侧仅保留 capability 注册表与插件目录解析。

其余业务逻辑已全部迁到 TS；这里只保证既有 Python 插件生态仍能注册、
被 TS 的 pluginHost 子进程加载。
"""
import app.capabilities as caps


def test_capability_registration_and_call():
    @caps.capability("test.echo", "回显", {"text": "str"})
    def _echo(args, ctx):  # noqa: ARG001
        return args.get("text", "")

    try:
        assert "test.echo" in caps._CAPS
        assert caps._CAPS["test.echo"].handler({"text": "hi"}, {}) == "hi"
    finally:
        caps._CAPS.pop("test.echo", None)


def test_plugin_entries_single_file(tmp_path, monkeypatch):
    (tmp_path / "hello.py").write_text("TOOLS = {}\n", encoding="utf-8")
    (tmp_path / "_skip.py").write_text("TOOLS = {}\n", encoding="utf-8")
    monkeypatch.setattr(caps, "PLUGIN_DIR", str(tmp_path))
    entries = caps.plugin_entries()
    ids = [e[0] for e in entries]
    assert "hello" in ids
    assert "_skip" not in ids


def test_plugin_entries_dir_package(tmp_path, monkeypatch):
    pkg = tmp_path / "pkgplug"
    pkg.mkdir()
    (pkg / "plugin.json").write_text('{"entry": "main.py"}', encoding="utf-8")
    (pkg / "main.py").write_text("TOOLS = {}\n", encoding="utf-8")
    monkeypatch.setattr(caps, "PLUGIN_DIR", str(tmp_path))
    entries = caps.plugin_entries()
    assert any(e[0] == "pkgplug" and e[1].endswith("main.py") for e in entries)
