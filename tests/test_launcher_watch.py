# -*- coding: utf-8 -*-
"""启动器子进程健康监控：TS / 网关异常退出后的重启与提示路径。"""
import main


class FakeProc:
    """poll() 依次返回预设值，用完后返回 default。"""

    def __init__(self, codes=(), default=None):
        self.codes = list(codes)
        self.default = default
        self.returncode = None
        self.pid = 1

    def poll(self):
        self.returncode = self.codes.pop(0) if self.codes else self.default
        return self.returncode


def _patch(monkeypatch, window, started, stops, states, boxes):
    monkeypatch.setattr(main.time, "sleep", lambda _s: None)
    monkeypatch.setattr(main, "_stop_ts_children", lambda: stops.append("stop"))
    monkeypatch.setattr(main, "_write_state",
                        lambda port, token: states.append((port, token)))
    monkeypatch.setattr(main, "_message_box", lambda text: boxes.append(text))
    monkeypatch.setattr(main, "_start_ts_stack", lambda bind_port, token: started.pop(0))
    main._SHUTTING_DOWN.clear()
    return window


def test_restarts_once_and_keeps_page_token(monkeypatch):
    """TS 崩溃后按原端口 / token 重启一轮，不弹窗。"""
    new_stack = (FakeProc(), FakeProc(), 12345)
    started = [new_stack]
    stops, states, boxes = [], [], []
    window = _patch(monkeypatch, FakeProc([None, None, 0], default=0),
                    started, stops, states, boxes)

    main._watch_ts_stack((FakeProc([1]), FakeProc()), 4321, "tok", window)

    assert started == []
    assert stops == ["stop"]
    assert states == [(12345, "tok")]
    assert boxes == []
    main._SHUTTING_DOWN.clear()


def test_restart_failure_prompts_user(monkeypatch):
    started = [None]
    stops, states, boxes = [], [], []
    window = _patch(monkeypatch, FakeProc([None, None, 0], default=0),
                    started, stops, states, boxes)

    main._watch_ts_stack((FakeProc([1]), FakeProc()), 4321, "tok", window)

    assert states == []
    assert len(boxes) == 1 and "自动重启失败" in boxes[0]
    main._SHUTTING_DOWN.clear()


def test_second_crash_stops_after_one_restart(monkeypatch):
    """已重启过一轮后再次退出，不再无限重启，直接提示。"""
    restarted_ts = FakeProc([None, 1])
    started = [(restarted_ts, FakeProc(), 12345)]
    stops, states, boxes = [], [], []
    window = _patch(monkeypatch, FakeProc(default=None),
                    started, stops, states, boxes)

    main._watch_ts_stack((FakeProc([1]), FakeProc()), 4321, "tok", window)

    assert started == []
    assert len(boxes) == 1 and "请重新启动应用" in boxes[0]
    main._SHUTTING_DOWN.clear()


def test_shutdown_during_crash_is_silent(monkeypatch):
    """关窗瞬间子进程退出不应弹「请重新启动」的窗。"""
    started, boxes = [], []
    monkeypatch.setattr(main.time, "sleep",
                        lambda _s: main._SHUTTING_DOWN.set())
    monkeypatch.setattr(main, "_start_ts_stack", lambda *a: started.append(a))
    monkeypatch.setattr(main, "_message_box", lambda text: boxes.append(text))
    main._SHUTTING_DOWN.clear()
    try:
        main._watch_ts_stack((FakeProc([1]), FakeProc()), 4321, "tok",
                             FakeProc(default=None))
    finally:
        main._SHUTTING_DOWN.clear()

    assert started == []
    assert boxes == []


def test_start_skipped_while_shutting_down(monkeypatch):
    main._SHUTTING_DOWN.set()
    try:
        assert main._start_ts_stack(4321, "tok") is None
    finally:
        main._SHUTTING_DOWN.clear()
