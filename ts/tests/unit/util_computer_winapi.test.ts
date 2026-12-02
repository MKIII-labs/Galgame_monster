/**
 * Windows 桌面控制层（winapi / desktop）：
 * 参数校验、PowerShell 脚本拼装、runner 注入后的解析与只读纯函数。
 * 所有 PowerShell 调用都走注入的假 runner，不会真的枚举窗口或控制鼠标键盘。
 */
import { afterEach, expect, test } from "bun:test";
import * as winapi from "../../apps/server/src/domain/computer/winapi.ts";
import * as desktop from "../../apps/server/src/domain/computer/desktop.ts";

let scripts: string[] = [];

/** 注入按顺序返回的假 runner；值为 Error 时模拟 runner 抛错。 */
function queue(values: Array<unknown | Error>): void {
  const pending = [...values];
  winapi.setPowerShellRunner(async (script) => {
    scripts.push(script);
    const next = pending.shift();
    if (next instanceof Error) throw next;
    return {
      status: 0,
      stdout: `${winapi.PS_MARK}${JSON.stringify(next ?? null)}\n`,
      stderr: "",
    };
  });
}

function lastScript(): string {
  return scripts[scripts.length - 1] ?? "";
}

function row(partial: Partial<desktop.TreeRow>): desktop.TreeRow {
  return {
    type: "ControlType.Pane",
    name: "",
    enabled: true,
    offscreen: false,
    password: false,
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    parent: "",
    path: [],
    ...partial,
  };
}

function item(partial: Partial<desktop.SnapshotItem>): desktop.SnapshotItem {
  return {
    ref: 1,
    type: "Button",
    name: "",
    enabled: true,
    pass: false,
    x: 0,
    y: 0,
    sx: 0,
    sy: 0,
    w: 10,
    h: 10,
    path: [0],
    ...partial,
  };
}

afterEach(() => {
  winapi.setPowerShellRunner(null);
  desktop.setConfigProvider(null);
  desktop.resetDesktopState();
  scripts = [];
});

// ---------------------------------------------------------------- 解析

test("parseMarkedJson：取最后一行标记，忽略噪声与损坏 JSON", () => {
  expect(winapi.parseMarkedJson(`warn\n${winapi.PS_MARK}{"a":1}\n`)).toEqual({ a: 1 });
  expect(winapi.parseMarkedJson(`${winapi.PS_MARK}"C:\\\\x\\\\a.exe"`))
    .toBe("C:\\x\\a.exe");
  expect(winapi.parseMarkedJson(`${winapi.PS_MARK}{bad`)).toBeNull();
  expect(winapi.parseMarkedJson("no marker")).toBeNull();
  expect(winapi.parseMarkedJson("")).toBeNull();
});

test("powershellArgs：固定参数顺序，脚本作为最后一项", () => {
  const args = winapi.powershellArgs("Get-Date");
  expect(args).toContain("-NoProfile");
  expect(args).toContain("-NonInteractive");
  expect(args).toContain("-STA");
  expect(args[args.length - 1]).toBe("Get-Date");
});

// ---------------------------------------------------------------- 参数与脚本

test("exeOf：pid 非法不发请求，正常时解析输出", async () => {
  queue(["C:\\Windows\\notepad.exe"]);
  expect(await winapi.exeOf(123)).toBe("C:\\Windows\\notepad.exe");
  expect(lastScript()).toContain("Get-Process -Id 123");

  scripts = [];
  expect(await winapi.exeOf(0)).toBe("");
  expect(await winapi.exeOf("abc")).toBe("");
  expect(scripts.length).toBe(0);
});

test("exeOf：runner 抛错时返回空串而不是未捕获异常", async () => {
  queue([new Error("boom")]);
  expect(await winapi.exeOf(9)).toBe("");
});

test("windowRect / clientSize / clientOrigin：解析数组，非法 hwnd 不调用", async () => {
  queue([[10, 20, 300, 400]]);
  expect(await winapi.windowRect(99)).toEqual([10, 20, 300, 400]);
  expect(lastScript()).toContain("GetWindowRect");

  queue([[640, 480]]);
  expect(await winapi.clientSize(99)).toEqual([640, 480]);
  expect(lastScript()).toContain("GetClientRect");

  queue([[5, 6]]);
  expect(await winapi.clientOrigin(99)).toEqual([5, 6]);
  expect(lastScript()).toContain("ClientToScreen");

  scripts = [];
  expect(await winapi.windowRect(-1)).toBeNull();
  expect(await winapi.clientSize(0)).toBeNull();
  expect(await winapi.clientOrigin(Number.NaN)).toBeNull();
  expect(scripts.length).toBe(0);
});

test("isElevated：脚本使用 OpenProcessToken/GetTokenInformation", async () => {
  queue([true]);
  expect(await winapi.isElevated(42)).toBe(true);
  expect(lastScript()).toContain("GetTokenInformation");
  expect(lastScript()).toContain("OpenProcessToken");
  expect(await winapi.isElevated(0)).toBe(false);
});

test("窗口激活 / 置顶 / 最小化：脚本包含对应 Win32 调用", async () => {
  queue([true]);
  expect(await winapi.setForeground(7)).toBe(true);
  expect(lastScript()).toContain("SetForegroundWindow");

  queue([true]);
  expect(await winapi.raiseWindow(7)).toBe(true);
  expect(lastScript()).toContain("SetWindowPos");

  queue([true]);
  expect(await winapi.minimizeWindow(7)).toBe(true);
  expect(lastScript()).toContain("ShowWindow");
  expect(lastScript()).toContain("6");

  queue([true]);
  expect(await winapi.forceForeground(7)).toBe(true);
  expect(lastScript()).toContain("AttachThreadInput");
});

test("windowAt / rootWindow / foregroundHwnd / className", async () => {
  queue([123456]);
  expect(await winapi.windowAt(10, 20)).toBe(123456);
  expect(lastScript()).toContain("WindowFromPoint");
  expect(lastScript()).toContain("X=10");

  queue([888]);
  expect(await winapi.rootWindow(7)).toBe(888);
  expect(lastScript()).toContain("GetAncestor");

  queue([777]);
  expect(await winapi.foregroundHwnd()).toBe(777);
  expect(lastScript()).toContain("GetForegroundWindow");

  queue(["Notepad"]);
  expect(await winapi.className(7)).toBe("Notepad");
  expect(lastScript()).toContain("GetClassName");
});

test("setClipboardText：空文本不调用，中文以 base64 传入", async () => {
  scripts = [];
  queue([true]);
  expect(await winapi.setClipboardText("")).toBe(false);
  expect(scripts.length).toBe(0);

  const text = "中文输入";
  expect(await winapi.setClipboardText(text)).toBe(true);
  expect(lastScript()).toContain("Set-Clipboard");
  expect(lastScript()).toContain(Buffer.from(text, "utf8").toString("base64"));
});

test("sendClick / sendMove / sendWheel：坐标校验与脚本拼装", async () => {
  queue([true]);
  expect(await winapi.sendClick(10, 20)).toBe(true);
  expect(lastScript()).toContain("SetCursorPos(10,20)");
  expect(lastScript()).toContain("mouse_event");

  queue([true]);
  expect(await winapi.sendMove(5, 6)).toBe(true);
  expect(lastScript()).toContain("SetCursorPos(5,6)");

  queue([true]);
  expect(await winapi.sendWheel(1, 2, -600)).toBe(true);
  expect(lastScript()).toContain("-600");
  expect(lastScript()).toContain("0x0800");

  scripts = [];
  expect(await winapi.sendClick(Number.NaN, 20)).toBe(false);
  expect(await winapi.sendMove(1, Infinity)).toBe(false);
  expect(await winapi.sendWheel(1, 2, Number.NaN)).toBe(false);
  expect(scripts.length).toBe(0);
});

test("captureWindowPng：System.Drawing 截客户区并转义保存路径", async () => {
  queue([{ ok: true, width: 100, height: 80, error: "" }]);
  const res = await winapi.captureWindowPng(5, "C:\\tmp\\a.png");
  expect(res).toEqual({ ok: true, width: 100, height: 80, error: "" });
  expect(lastScript()).toContain("System.Drawing");
  expect(lastScript()).toContain("CopyFromScreen");
  expect(lastScript()).toContain("C:\\tmp\\a.png");
});

// ---------------------------------------------------------------- 桌面纯函数

test("controlTypeName：ControlType.Button → ButtonControl", () => {
  expect(desktop.controlTypeName("ControlType.Button")).toBe("ButtonControl");
  expect(desktop.controlTypeName("ControlType.Edit")).toBe("EditControl");
  expect(desktop.controlTypeName("ButtonControl")).toBe("ButtonControl");
  expect(desktop.controlTypeName("")).toBe("");
});

test("exeAllowed：通配符、完整路径与无限制开关", () => {
  expect(desktop.exeAllowed("")).toBe(false);
  expect(desktop.exeAllowed("C:\\Windows\\notepad.exe", ["notepad.exe"])).toBe(true);
  expect(desktop.exeAllowed("notepad.exe", ["*.exe"])).toBe(true);
  expect(desktop.exeAllowed("chrome.exe", ["note*.exe"])).toBe(false);
  expect(desktop.exeAllowed("a1.exe", ["a?.exe"])).toBe(true);

  desktop.setConfigProvider(() => ({
    computer_desktop_unrestricted: true,
  }));
  expect(desktop.exeAllowed("C:\\x\\anything.exe")).toBe(true);

  desktop.setConfigProvider(() => ({
    computer_desktop_unrestricted: false,
    computer_apps: ["notepad.exe", "*.bat"],
  }));
  expect(desktop.allowedExes()).toEqual(["notepad.exe", "*.bat"]);
  expect(desktop.exeAllowed("x.bat")).toBe(true);
  expect(desktop.exeAllowed("x.exe")).toBe(false);
});

test("buildSnapshot：过滤 Text/离屏/图标字体，生成 ref 与截图坐标", () => {
  const rows = [
    row({ type: "ControlType.Pane", path: [0] }),
    row({
      type: "ControlType.Button", name: "确定", left: 100, top: 200,
      width: 40, height: 20, parent: "ControlType.Pane", path: [0, 0],
    }),
    row({
      type: "ControlType.Text", name: "结果", parent: "ControlType.Pane", path: [0, 1],
    }),
    row({ type: "ControlType.Text", name: "结果", parent: "ControlType.Pane", path: [0, 2] }),
    row({
      type: "ControlType.Edit", name: "密码", password: true,
      parent: "ControlType.Pane", path: [0, 3],
    }),
    row({
      type: "ControlType.Button", name: "隐藏", offscreen: true,
      parent: "ControlType.Pane", path: [0, 4],
    }),
    row({
      type: "ControlType.Button", name: "离屏子",
      parent: "ControlType.Button", path: [0, 4, 0],
    }),
    row({
      type: "ControlType.CheckBox", name: "记忆", enabled: false,
      parent: "ControlType.Pane", path: [0, 6],
    }),
    // 私有区图标字符：不算可读文字
    row({ type: "ControlType.Text", name: "\uE000\uE001", path: [0, 7] }),
  ];
  const built = desktop.buildSnapshot(
    "w1",
    { title: "记事本", exe: "C:\\Windows\\notepad.exe" },
    rows,
    0,
    30,
    [50, 60],
  );
  expect(built.data.count).toBe(3);
  expect(built.data.exe).toBe("notepad.exe");
  expect(built.data.texts).toEqual(["结果"]);
  expect(built.refs.size).toBe(3);

  const button = built.data.items[0];
  expect(button).toBeDefined();
  expect(button?.ref).toBe(1);
  expect(button?.type).toBe("Button");
  expect(button?.name).toBe("确定");
  expect(button?.sx).toBe(120);
  expect(button?.sy).toBe(210);
  expect(button?.x).toBe(70);
  expect(button?.y).toBe(150);

  const edit = built.data.items[1];
  expect(edit?.type).toBe("Edit");
  expect(edit?.pass).toBe(true);

  const check = built.data.items[2];
  expect(check?.type).toBe("CheckBox");
  expect(check?.enabled).toBe(false);

  const paged = desktop.buildSnapshot("w1", { title: "记事本" }, rows, 1, 1, [0, 0]);
  expect(paged.data.count).toBe(3);
  expect(paged.data.items.length).toBe(1);
  expect(paged.data.items[0]?.ref).toBe(2);
  expect(paged.data.start).toBe(1);
});

test("render：排版控件、密码 / 禁用标记、文字与分页提示", () => {
  const data: desktop.SnapshotData = {
    key: "w1",
    title: "记事本",
    exe: "notepad.exe",
    count: 3,
    start: 0,
    items: [
      item({ ref: 1, type: "Button", name: "确定", x: 10, y: 20 }),
      item({ ref: 2, type: "Edit", name: "密码", pass: true, x: 1, y: 2 }),
      item({ ref: 3, type: "CheckBox", name: "记忆", enabled: false, x: 3, y: 4 }),
    ],
    texts: ["结果"],
  };
  const text = desktop.render(data);
  expect(text).toContain("# 桌面窗口 w1 · 记事本 · notepad.exe");
  expect(text).toContain("坐标为截图坐标：左上角 (0,0)");
  expect(text).toContain("[1] Button 「确定」 (10,20)");
  expect(text).toContain("password ← 禁止读取/填写");
  expect(text).toContain("禁用");
  expect(text).toContain("文字（只读，不能点击）：");
  expect(text).toContain("「结果」");
  expect(desktop.render({ ...data, items: [], count: 0 }))
    .toContain("没有可操作控件");
});

test("normalizeKey / KEYS：大小写与别名归一", () => {
  expect(desktop.normalizeKey("")).toBe("Enter");
  expect(desktop.normalizeKey("enter")).toBe("Enter");
  expect(desktop.normalizeKey("return")).toBe("Enter");
  expect(desktop.normalizeKey("esc")).toBe("Escape");
  expect(desktop.normalizeKey("down")).toBe("ArrowDown");
  expect(desktop.normalizeKey("ArrowLeft")).toBe("ArrowLeft");
  expect(desktop.KEYS["Enter"]).toBe("{ENTER}");
  expect(desktop.KEYS["ArrowDown"]).toBe("{DOWN}");
});

test("classifyMeta：未知动作 deny，无 ref 的 click 放行，高危与密码框拦截", () => {
  expect(desktop.classifyMeta("fly", null)).toEqual(["deny", "未知动作：fly"]);
  expect(desktop.classifyMeta("click", null)).toEqual(["low", ""]);
  expect(desktop.classifyMeta("type", item({ pass: true })))
    .toEqual(["deny", "密码框禁止填写"]);
  const high = desktop.classifyMeta("click", item({ name: "确认支付" }));
  expect(high[0]).toBe("high");
  expect(high[1]).toContain("删除 / 提交 / 支付");
  expect(desktop.classifyMeta("press", item({ name: "Delete" }))[0]).toBe("high");
  expect(desktop.classifyMeta("hover", item({ name: "删除" }))[0]).toBe("low");
});

test("enabled / judge：配置注入后走只读判断，不调用 PowerShell", async () => {
  desktop.setConfigProvider(() => ({
    computer_desktop_enabled: true,
    computer_apps: ["notepad.exe"],
  }));
  expect(desktop.enabled()).toBe(true);
  expect(desktop.judge("computer_windows", {})).toEqual(["allow", ""]);
  expect(desktop.judge("computer_act", { target: "w9" }))
    .toEqual(["deny", "窗口 w9 不在本次可用列表里（先 computer_windows）"]);

  desktop.setConfigProvider(() => ({}));
  expect(desktop.enabled()).toBe(false);
  expect(desktop.judge("computer_windows", {})).toEqual(["deny", "桌面操作未开启"]);

  queue([true]);
  expect(await desktop.available()).toBe(true);
  expect(lastScript()).toContain("UIAutomationClient");

  scripts = [];
  expect(await desktop.act("w1", "click")).toContain("桌面操作未开启");
  expect(scripts.length).toBe(0);
});

test("listWindows：未开启 / 白名单为空时返回可读提示，不碰桌面", async () => {
  desktop.setConfigProvider(() => ({}));
  expect(await desktop.listWindows()).toContain("桌面操作未开启");

  desktop.setConfigProvider(() => ({
    computer_desktop_enabled: true,
    computer_apps: [],
    computer_desktop_unrestricted: false,
  }));
  expect(await desktop.listWindows()).toContain("白名单是空的");
  expect(scripts.length).toBe(0);
});

test("窗口不存在 / ref 无效时返回可读错误", async () => {
  desktop.setConfigProvider(() => ({
    computer_desktop_enabled: true,
    computer_apps: ["*.exe"],
  }));
  expect(await desktop.snapshot("w404")).toContain("不存在");
  expect(await desktop.readValue("w1", 1)).toContain("无效或已过期");
  expect(scripts.length).toBe(0);
});

test("急停状态：toggle 后可读文本变化（对齐 stop.py）", () => {
  expect(desktop.isStopped()).toBe(false);
  expect(desktop.toggleStop()).toBe(true);
  expect(desktop.stopStateText()).toContain("已急停");
  expect(desktop.toggleStop()).toBe(false);
  expect(desktop.stopStateText()).toBe("运行中");
});
