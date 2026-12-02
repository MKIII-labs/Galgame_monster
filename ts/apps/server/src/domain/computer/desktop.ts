/**
 * Computer Use · Windows 桌面后端（UIA，对齐 app/computer/desktop.py）。
 *
 * 思路和 Python 版一致：**读控件树，不猜坐标**。
 *   · 窗口必须先在白名单（设置 → Computer Use → 允许的桌面程序）里；
 *   · 动作优先走 UIA Pattern（Invoke / Toggle / Select / Toggle / SetValue）；
 *   · Pattern 不支持才回退到「带窗口到前台 + 真实鼠标键盘」；
 *   · 密码框只标注、不读值、不填写；提权窗口直接拒绝。
 *
 * TS 侧不能保留 COM 控件对象，所以快照里的每个 ref 会额外记录
 * 「从窗口根节点开始的子节点索引路径」，点击 / 输入时在 PowerShell 里按路径
 * 重新定位控件。截图用 System.Drawing 保存客户区 PNG，并交给视觉模型描述画面。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { describeShot } from "../vision.ts";
import * as winapi from "./winapi.ts";

type Dict = Record<string, unknown>;

/** 值得暴露给模型的控件类型（Text / Pane 这类容器会淹没信号，不收）。 */
const INTERESTING = new Set([
  "ButtonControl", "SplitButtonControl", "EditControl", "ComboBoxControl",
  "CheckBoxControl", "RadioButtonControl", "ListItemControl", "TabItemControl",
  "MenuItemControl", "HyperlinkControl", "SliderControl", "SpinnerControl",
  "TreeItemControl", "DocumentControl",
]);

const HIGH_RISK_WORDS = [
  "支付", "付款", "购买", "下单", "转账", "汇款", "删除", "卸载",
  "格式化", "重置", "注销", "解绑", "提交", "确认支付", "提交订单",
  "pay", "purchase", "delete", "remove", "unsubscribe", "reset",
];

const MAX_NODES = 600;   // 单次遍历的控件上限（大树也不至于卡死）
const MAX_ITEMS = 200;   // 收集上限
const MAX_TEXTS = 12;    // 只读文字上限（结果 / 状态这类，不能点击）
const MAX_DEPTH = 12;

const ACTIONS = new Set(["click", "type", "press", "scroll", "hover"]);

const UIA_HINT = "桌面操作依赖 Windows UIA（PowerShell + System.Windows.Automation），"
  + "当前环境无法加载 UIAutomationClient。请确认在 Windows 上运行，"
  + "并允许 PowerShell 加载 .NET 程序集后重启应用。";

export interface WindowInfo {
  hwnd: number;
  pid: number;
  exe: string;
  title: string;
}

export interface TreeRow {
  type: string;
  name: string;
  enabled: boolean;
  offscreen: boolean;
  password: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
  parent: string;
  path: number[];
}

export interface SnapshotItem {
  ref: number;
  type: string;
  name: string;
  enabled: boolean;
  pass: boolean;
  x: number;
  y: number;
  sx: number;
  sy: number;
  w: number;
  h: number;
  path: number[];
}

export interface SnapshotData {
  key: string;
  title: string;
  exe: string;
  count: number;
  start: number;
  items: SnapshotItem[];
  texts: string[];
}

export interface BuiltSnapshot {
  data: SnapshotData;
  refs: Map<number, SnapshotItem>;
}

interface TreeRaw {
  ok?: boolean;
  nodes?: unknown[];
}

interface WindowsRaw {
  ok?: boolean;
  windows?: unknown[];
}

const WINDOWS = new Map<string, WindowInfo>();   // key -> {hwnd, pid, exe, title}
const REFS = new Map<string, Map<number, SnapshotItem>>();
const LAST = new Map<string, SnapshotData>();
const SHOT_ORIGIN = new Map<number, [number, number, winapi.Rect | null]>();
let seq = 0;

// 急停状态（对齐 app/computer/stop.py 的最小实现；全局热键在 winapi 里注册）
let stopped = false;
let hotkeyReady = false;

/** 测试可注入配置读取，避免读真实 data/config.json。 */
let configProvider: (() => Dict) | null = null;

export function setConfigProvider(fn: (() => Dict) | null): void {
  configProvider = fn;
}

/** 清空窗口 / refs / 截图原点 / 急停状态（测试用）。 */
export function resetDesktopState(): void {
  WINDOWS.clear();
  REFS.clear();
  LAST.clear();
  SHOT_ORIGIN.clear();
  seq = 0;
  stopped = false;
  hotkeyReady = false;
}

function cfg(): Dict {
  try {
    return (configProvider ?? loadConfig)() ?? {};
  } catch {
    return {};
  }
}

// ============================================================
// 开关与白名单
// ============================================================

export function enabled(): boolean {
  return Boolean(cfg()["computer_desktop_enabled"]);
}

/** 无限制：不检查 exe 白名单（提权窗口 / 密码框等硬限制仍生效）。 */
export function unrestrictedEnabled(): boolean {
  return Boolean(cfg()["computer_desktop_unrestricted"]);
}

export function allowedExes(): string[] {
  const raw = cfg()["computer_apps"];
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\s,;，；]+/)
      : [];
  const out: string[] = [];
  for (const item of list) {
    const text = String(item ?? "").trim().toLowerCase();
    if (text) out.push(text);
  }
  return out;
}

function baseName(path: unknown): string {
  const text = String(path ?? "");
  const idx = Math.max(text.lastIndexOf("\\"), text.lastIndexOf("/"));
  return idx >= 0 ? text.slice(idx + 1) : text;
}

/** fnmatch 的 JS 版：支持 * / ? / [abc]，用于 exe 通配符白名单。 */
function fnmatchCase(name: string, pattern: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "*") {
      re += ".*";
    } else if (ch === "?") {
      re += ".";
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end < 0) {
        re += "\\[";
      } else {
        let cls = pattern.slice(i, end + 1).replace(/^\[!/, "[^");
        if (cls === "[]") cls = "\\[\\]";
        re += cls;
        i = end;
      }
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  try {
    return new RegExp(re).test(name);
  } catch {
    return false;
  }
}

/** exe 是否在白名单里（支持 *.exe 与完整路径）。纯函数，便于测试。 */
export function exeAllowed(exe: unknown, patterns?: string[]): boolean {
  const raw = String(exe ?? "");
  if (!raw) return false;
  if (patterns === undefined && unrestrictedEnabled()) return true;
  const list = patterns === undefined
    ? allowedExes()
    : patterns.map((p) => String(p ?? "").trim().toLowerCase()).filter(Boolean);
  const base = baseName(raw).toLowerCase();
  const full = raw.toLowerCase();
  for (const p of list) {
    if (p === base || p === full || fnmatchCase(base, p)) return true;
  }
  return false;
}

/** UIA 依赖是否可用：跑一次只读的 Add-Type 探测，不碰桌面。 */
export async function available(): Promise<boolean> {
  const script = [
    "$ErrorActionPreference='Stop';",
    "Add-Type -AssemblyName UIAutomationClient;",
    "Add-Type -AssemblyName UIAutomationTypes;",
    "$__gm_v=$true;",
    emit("$__gm_v"),
  ].join("\n");
  return (await winapi.runPowerShellJson<unknown>(script)) === true;
}

function ensureHotkey(): void {
  if (hotkeyReady) return;
  // 注入 runner 表示处于测试 / 嵌入环境：不注册系统级热键，避免影响真实桌面。
  if (winapi.hasCustomPowerShellRunner()) return;
  hotkeyReady = winapi.registerStopHotkey(() => {
    toggleStop();
  });
}

// ============================================================
// 急停（对齐 app/computer/stop.py）
// ============================================================

export function isStopped(): boolean {
  return stopped;
}

export function toggleStop(): boolean {
  stopped = !stopped;
  return stopped;
}

export function stopStateText(): string {
  return stopped ? "已急停（再按 Ctrl+Alt+Shift+Esc 恢复）" : "运行中";
}

// ============================================================
// PowerShell / UIA 脚本
// ============================================================

function emit(expr: string): string {
  return `$__gm_v=${expr}; `
    + `Write-Output ('${winapi.PS_MARK}' + (ConvertTo-Json -InputObject $__gm_v -Compress -Depth 20));`;
}

function toInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  const text = String(value ?? "").trim();
  if (!/^[+-]?\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function toPath(value: unknown): number[] {
  const arr = Array.isArray(value)
    ? value
    : value === null || value === undefined
      ? []
      : [value];
  return arr.map((v) => toInt(v) ?? 0);
}

function pathExpr(path: number[]): string {
  return `@(${path.map((n) => String(toInt(n) ?? 0)).join(",")})`;
}

/** UIA 公共前置：加载程序集、取控件视图 Walker、数值收敛函数。 */
const UIA_PRELUDE = [
  "$ErrorActionPreference='Stop';",
  "Add-Type -AssemblyName UIAutomationClient;",
  "Add-Type -AssemblyName UIAutomationTypes;",
  "$gmWalker=[System.Windows.Automation.TreeWalker]::ControlViewWalker;",
  "$gmTrue=[System.Windows.Automation.Condition]::TrueCondition;",
  "function Gm-Int($v) { try { $d=[double]$v; "
    + "if ([double]::IsNaN($d) -or [double]::IsInfinity($d)) { return 0 }; "
    + "return [int]$d } catch { return 0 } }",
].join("\n");

/** 按「子节点索引路径」重新定位控件。 */
const UIA_AT = [
  "function Gm-At($root, $path) {",
  "  $node=$root;",
  "  foreach ($i in @($path)) {",
  "    $child=$gmWalker.GetFirstChild($node);",
  "    $n=0;",
  "    while ($null -ne $child -and $n -lt [int]$i) {",
  "      $child=$gmWalker.GetNextSibling($child); $n++",
  "    }",
  "    if ($null -eq $child) { throw '控件路径已失效，请重新 computer_see' }",
  "    $node=$child",
  "  }",
  "  return $node",
  "}",
].join("\n");

/** 枚举顶层窗口（含 exe 路径，一次 PowerShell 调用拿全）。 */
function windowsScript(): string {
  return [
    UIA_PRELUDE,
    "$gmRoot=[System.Windows.Automation.AutomationElement]::RootElement;",
    "$gmRows=New-Object System.Collections.ArrayList;",
    "foreach ($gmW in $gmRoot.FindAll([System.Windows.Automation.TreeScope]::Children,$gmTrue)) {",
    "  try {",
    "    $gmC=$gmW.Current;",
    "    $gmPid=[int]$gmC.ProcessId;",
    "    $gmExe='';",
    "    try { $gmP=Get-Process -Id $gmPid -ErrorAction SilentlyContinue; "
      + "if ($gmP -and $gmP.Path) { $gmExe=[string]$gmP.Path } } catch { }",
    "    $gmR=$gmC.BoundingRectangle;",
    "    [void]$gmRows.Add([pscustomobject]@{",
    "      name=[string]$gmC.Name; pid=$gmPid; hwnd=[long]$gmC.NativeWindowHandle;",
    "      offscreen=[bool]$gmC.IsOffscreen;",
    "      left=(Gm-Int $gmR.X); top=(Gm-Int $gmR.Y);",
    "      width=(Gm-Int $gmR.Width); height=(Gm-Int $gmR.Height); exe=$gmExe",
    "    });",
    "  } catch { }",
    "}",
    "$__gm_v=[pscustomobject]@{ok=$true; windows=$gmRows};",
    emit("$__gm_v"),
  ].join("\n");
}

/** 广度优先遍历控件树，返回扁平节点（路径用于后续定位控件）。 */
function treeScript(hwnd: number, maxDepth: number, maxNodes: number): string {
  return [
    UIA_PRELUDE,
    `$gmRoot=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]${hwnd});`,
    "$gmRows=New-Object System.Collections.ArrayList;",
    "$gmQueue=New-Object System.Collections.Queue;",
    "$gmQueue.Enqueue(@{el=$gmRoot; depth=0; parent=''; path=@()});",
    `while ($gmQueue.Count -gt 0 -and $gmRows.Count -lt ${maxNodes}) {`,
    "  $gmItem=$gmQueue.Dequeue();",
    `  if ($gmItem.depth -ge ${maxDepth}) { continue }`,
    "  $gmChild=$gmWalker.GetFirstChild($gmItem.el);",
    "  $gmIdx=0;",
    `  while ($null -ne $gmChild -and $gmRows.Count -lt ${maxNodes}) {`,
    "    try {",
    "      $gmC=$gmChild.Current;",
    "      $gmR=$gmC.BoundingRectangle;",
    "      $gmPath=@($gmItem.path)+$gmIdx;",
    "      [void]$gmRows.Add([pscustomobject]@{",
    "        type=[string]$gmC.ControlType.ProgrammaticName;",
    "        name=[string]$gmC.Name; enabled=[bool]$gmC.IsEnabled;",
    "        offscreen=[bool]$gmC.IsOffscreen; password=[bool]$gmC.IsPassword;",
    "        left=(Gm-Int $gmR.X); top=(Gm-Int $gmR.Y);",
    "        width=(Gm-Int $gmR.Width); height=(Gm-Int $gmR.Height);",
    "        parent=[string]$gmItem.parent; path=$gmPath",
    "      });",
    "      $gmQueue.Enqueue(@{el=$gmChild; depth=($gmItem.depth+1);",
    "        parent=[string]$gmC.ControlType.ProgrammaticName; path=$gmPath});",
    "    } catch { }",
    "    $gmChild=$gmWalker.GetNextSibling($gmChild);",
    "    $gmIdx++;",
    "  }",
    "}",
    "$__gm_v=[pscustomobject]@{ok=$true; nodes=$gmRows};",
    emit("$__gm_v"),
  ].join("\n");
}

/** 依次尝试 Invoke / Toggle / SelectionItem / ExpandCollapse。 */
function patternClickScript(hwnd: number, path: number[]): string {
  return [
    UIA_PRELUDE,
    UIA_AT,
    `$gmRoot=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]${hwnd});`,
    "$__gm_v=[pscustomobject]@{ok=$false;action='none';error=''};",
    "try {",
    `  $gmEl=Gm-At $gmRoot (${pathExpr(path)});`,
    "  $gmP=$null;",
    "  if ($gmEl.TryGetCurrentPattern("
      + "[System.Windows.Automation.InvokePattern]::Pattern,[ref]$gmP)) {",
    "    $gmP.Invoke(); $__gm_v=[pscustomobject]@{ok=$true;action='invoke';error=''}",
    "  } elseif ($gmEl.TryGetCurrentPattern("
      + "[System.Windows.Automation.TogglePattern]::Pattern,[ref]$gmP)) {",
    "    $gmP.Toggle(); $__gm_v=[pscustomobject]@{ok=$true;action='toggle';error=''}",
    "  } elseif ($gmEl.TryGetCurrentPattern("
      + "[System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$gmP)) {",
    "    $gmP.Select(); $__gm_v=[pscustomobject]@{ok=$true;action='select';error=''}",
    "  } elseif ($gmEl.TryGetCurrentPattern("
      + "[System.Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$gmP)) {",
    "    $gmState=$gmP.Current.ExpandCollapseState;",
    "    if ($gmState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) {",
    "      $gmP.Expand(); $__gm_v=[pscustomobject]@{ok=$true;action='expand';error=''}",
    "    } else {",
    "      $gmP.Collapse(); $__gm_v=[pscustomobject]@{ok=$true;action='collapse';error=''}",
    "    }",
    "  }",
    "} catch { $__gm_v=[pscustomobject]@{ok=$false;action='none';"
      + "error=[string]$_.Exception.Message} }",
    emit("$__gm_v"),
  ].join("\n");
}

/** ValuePattern.SetValue；SetValue 只改文本不动光标，所以补一次 Ctrl+End。 */
function patternSetValueScript(
  hwnd: number, path: number[], text: string, clear: boolean,
): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  return [
    UIA_PRELUDE,
    UIA_AT,
    "Add-Type -AssemblyName System.Windows.Forms;",
    `$gmRoot=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]${hwnd});`,
    "$__gm_v=[pscustomobject]@{ok=$false;mode='none';error=''};",
    "try {",
    `  $gmEl=Gm-At $gmRoot (${pathExpr(path)});`,
    `  $gmText=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'));`,
    "  $gmP=$null;",
    "  if ($gmEl.TryGetCurrentPattern("
      + "[System.Windows.Automation.ValuePattern]::Pattern,[ref]$gmP)) {",
    `    $gmOld=if (${clear ? "$true" : "$false"}) { '' } else { [string]$gmP.Current.Value };`,
    "    $gmP.SetValue($gmOld+$gmText);",
    "    try { $gmEl.SetFocus(); "
      + "[System.Windows.Forms.SendKeys]::SendWait('^{END}') } catch { }",
    "    $__gm_v=[pscustomobject]@{ok=$true;mode='value';error=''}",
    "  }",
    "} catch { $__gm_v=[pscustomobject]@{ok=$false;mode='none';"
      + "error=[string]$_.Exception.Message} }",
    emit("$__gm_v"),
  ].join("\n");
}

/** 读 ValuePattern；没有 Pattern 时返回空串（与 Python 一致）。 */
function patternReadValueScript(hwnd: number, path: number[]): string {
  return [
    UIA_PRELUDE,
    UIA_AT,
    `$gmRoot=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]${hwnd});`,
    "$__gm_v=[pscustomobject]@{ok=$false;value='';error=''};",
    "try {",
    `  $gmEl=Gm-At $gmRoot (${pathExpr(path)});`,
    "  $gmP=$null;",
    "  if ($gmEl.TryGetCurrentPattern("
      + "[System.Windows.Automation.ValuePattern]::Pattern,[ref]$gmP)) {",
    "    $__gm_v=[pscustomobject]@{ok=$true;value=[string]$gmP.Current.Value;error=''}",
    "  } else {",
    "    $__gm_v=[pscustomobject]@{ok=$true;value='';error=''}",
    "  }",
    "} catch { $__gm_v=[pscustomobject]@{ok=$false;value='';"
      + "error=[string]$_.Exception.Message} }",
    emit("$__gm_v"),
  ].join("\n");
}

function focusScript(hwnd: number, path: number[]): string {
  return [
    UIA_PRELUDE,
    UIA_AT,
    `$gmRoot=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]${hwnd});`,
    "$__gm_v=$false;",
    "try {",
    `  $gmEl=Gm-At $gmRoot (${pathExpr(path)});`,
    "  $gmEl.SetFocus(); $__gm_v=$true",
    "} catch { }",
    emit("$__gm_v"),
  ].join("\n");
}

/** PowerShell SendKeys：按键串按 SendKeys 语法解释，文本请先转义。 */
function sendKeysScript(keys: string): string {
  const b64 = Buffer.from(keys, "utf8").toString("base64");
  return [
    "$ErrorActionPreference='Stop';",
    "$__gm_v=$false;",
    "try {",
    "  Add-Type -AssemblyName System.Windows.Forms;",
    `  $gmS=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'));`,
    "  [System.Windows.Forms.SendKeys]::SendWait($gmS); $__gm_v=$true",
    "} catch { }",
    emit("$__gm_v"),
  ].join("\n");
}

/** SendKeys 里把普通文本转义成字面量（+ ^ % ~ ( ) { } [ ] 有特殊含义）。 */
function escapeSendKeysText(text: string): string {
  let out = "";
  for (const ch of String(text ?? "")) {
    if ("+^%~(){}[]".includes(ch)) out += `{${ch}}`;
    else out += ch;
  }
  return out;
}

async function sendKeys(keys: string): Promise<boolean> {
  return (await winapi.runPowerShellJson<unknown>(sendKeysScript(keys))) === true;
}

// ============================================================
// 窗口列表
// ============================================================

interface ListedWindow {
  key: string;
  title: string;
  exe: string;
  width: number;
  height: number;
  pid: number;
}

export async function listWindows(): Promise<string> {
  if (!enabled()) {
    return "⚠️ 桌面操作未开启：设置 → Agent → Computer Use → 「允许操作桌面程序」"
      + "（改完点页面底部「保存」才生效）。";
  }
  if (!unrestrictedEnabled() && allowedExes().length === 0) {
    return "⚠️ 桌面程序白名单是空的。请先在设置里填入允许操作的 exe 名"
      + "（如 notepad.exe），或打开「无限制」开关；否则任何窗口都不会列出来。";
  }
  ensureHotkey();
  const res = await winapi.runPowerShell(windowsScript());
  const raw = winapi.parseMarkedJson<WindowsRaw>(res.stdout);
  if (!raw || raw.ok !== true || !Array.isArray(raw.windows)) {
    const why = res.error?.message || res.stderr.trim().slice(0, 300);
    return "❌ " + (why || UIA_HINT);
  }
  const rows: ListedWindow[] = [];
  for (const item of raw.windows) {
    if (!item || typeof item !== "object") continue;
    const w = item as Dict;
    const title = String(w["name"] ?? "").trim();
    const pid = toInt(w["pid"]) ?? 0;
    const hwnd = toInt(w["hwnd"]) ?? 0;
    const width = toInt(w["width"]) ?? 0;
    const height = toInt(w["height"]) ?? 0;
    const exe = String(w["exe"] ?? "");
    if (!title || !pid || Boolean(w["offscreen"])) continue;
    if (!exeAllowed(exe)) continue;
    if (width < 40 || height < 40) continue;
    if (!hwnd) continue;
    let key = "";
    for (const [k, v] of WINDOWS) {
      if (v.hwnd === hwnd) {
        key = k;
        break;
      }
    }
    if (!key) {
      seq += 1;
      key = `w${seq}`;
      WINDOWS.set(key, { hwnd, pid, exe, title });
    } else {
      WINDOWS.set(key, { hwnd, pid, exe, title });
    }
    rows.push({ key, title, exe: baseName(exe), width, height, pid });
  }
  if (rows.length === 0) {
    const scope = unrestrictedEnabled()
      ? "无限制模式"
      : `白名单（${allowedExes().join("、")}）`;
    return `${scope}当前没有可见窗口。可以先把目标程序打开，再让我列一次。`;
  }
  const lines = [
    `可用窗口（${unrestrictedEnabled()
      ? "无限制模式：所有可见程序"
      : "只有白名单内的程序"}）：`,
  ];
  for (const row of rows) {
    lines.push(
      `[${row.key}] ${row.title.slice(0, 60)} · ${row.exe} · `
      + `${row.width}×${row.height} · pid=${row.pid}`,
    );
  }
  lines.push("");
  lines.push('接下来用 computer_see target="w1" 看某个窗口的控件。');
  lines.push(`急停：Ctrl+Alt+Shift+Esc（${stopStateText()}）`);
  return lines.join("\n");
}

interface WindowCheck {
  info?: WindowInfo;
  error?: string;
}

async function checkWindow(key: unknown): Promise<WindowCheck> {
  const k = String(key ?? "");
  const info = WINDOWS.get(k);
  if (!info) {
    return { error: `窗口编号 ${key} 不存在：先调用 computer_windows 看看有哪些窗口。` };
  }
  if (!exeAllowed(info.exe)) {
    return { error: `窗口 ${key} 的程序 ${info.exe} 已不在白名单里，拒绝操作。` };
  }
  if (!(await available())) return { error: UIA_HINT };
  // UIA 在窗口切换 / 界面重绘时会抛瞬态错误：短重试两次再判失效。
  for (let i = 0; i < 3; i += 1) {
    if (await winapi.windowRect(info.hwnd)) return { info };
    await sleep(150);
  }
  WINDOWS.delete(k);
  return {
    error: "读取窗口失败（可能已关闭或界面正在切换）：窗口句柄已失效。"
      + "重新 computer_windows 取新编号后再试。",
  };
}

export function windowTitle(key: unknown): string {
  return WINDOWS.get(String(key ?? ""))?.title ?? "";
}

// ============================================================
// 快照
// ============================================================

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameRect(a: winapi.Rect, b: winapi.Rect): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

/** 截图坐标系原点（屏幕物理像素）：优先用最近一次截图的实测原点。 */
async function localOrigin(info: WindowInfo): Promise<[number, number]> {
  const hwnd = info.hwnd;
  const hit = SHOT_ORIGIN.get(hwnd);
  if (hit) {
    const rect = await winapi.windowRect(hwnd);
    if (hit[2] && rect && sameRect(hit[2], rect)) return [hit[0], hit[1]];
    SHOT_ORIGIN.delete(hwnd);
  }
  const org = await winapi.clientOrigin(hwnd);
  if (org) return org;
  const rect = await winapi.windowRect(hwnd);
  return rect ? [rect[0], rect[1]] : [0, 0];
}

async function toScreen(
  info: WindowInfo, x: unknown, y: unknown,
): Promise<[number, number]> {
  const [ox, oy] = await localOrigin(info);
  return [ox + (toInt(x) ?? 0), oy + (toInt(y) ?? 0)];
}

/** 图标字体（私有区字符）不算可读文字。 */
function isGlyph(name: string): boolean {
  for (const ch of name) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0xe000 && cp <= 0xf8ff) continue;
    if (/\s/.test(ch)) continue;
    return false;
  }
  return true;
}

/** PowerShell 返回的 ControlType.Button → ButtonControl（对齐 Python 命名）。 */
export function controlTypeName(raw: unknown): string {
  const text = String(raw ?? "").trim();
  const m = /^ControlType\.(.+)$/.exec(text);
  return m ? `${m[1]}Control` : text;
}

function normalizeRows(raw: unknown[]): TreeRow[] {
  const out: TreeRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Dict;
    out.push({
      type: String(row["type"] ?? ""),
      name: String(row["name"] ?? ""),
      enabled: Boolean(row["enabled"]),
      offscreen: Boolean(row["offscreen"]),
      password: Boolean(row["password"]),
      left: toInt(row["left"]) ?? 0,
      top: toInt(row["top"]) ?? 0,
      width: toInt(row["width"]) ?? 0,
      height: toInt(row["height"]) ?? 0,
      parent: String(row["parent"] ?? ""),
      path: toPath(row["path"]),
    });
  }
  return out;
}

/**
 * 把扁平的 UIA 节点整理成快照（纯函数，便于测试）。
 * 坐标 x / y 是截图坐标（左上角 0,0）；sx / sy 是屏幕坐标，供点击校验。
 */
export function buildSnapshot(
  key: string,
  info: { title?: string; exe?: string },
  rows: TreeRow[],
  start = 0,
  limit = 30,
  origin: [number, number] = [0, 0],
): BuiltSnapshot {
  const safeStart = Math.max(0, toInt(start) ?? 0);
  const safeLimit = Math.max(1, Math.min(60, toInt(limit) ?? 30));
  const ox = toInt(origin[0]) ?? 0;
  const oy = toInt(origin[1]) ?? 0;
  const items: SnapshotItem[] = [];
  const texts: string[] = [];
  const refs = new Map<number, SnapshotItem>();
  const blocked = new Set<string>();
  let ref = 0;
  let visited = 0;
  for (const row of rows) {
    if (visited >= MAX_NODES || items.length >= MAX_ITEMS) break;
    visited += 1;
    const path = row.path;
    const pathKey = path.join("/");
    const parentKey = path.slice(0, -1).join("/");
    // 被跳过的节点（TextControl / 离屏）的后代与 Python 一样不再访问。
    if (blocked.has(parentKey)) {
      blocked.add(pathKey);
      continue;
    }
    if (path.length >= MAX_DEPTH) continue;
    if (row.offscreen) {
      blocked.add(pathKey);
      continue;
    }
    const ctype = controlTypeName(row.type);
    const name = String(row.name ?? "").trim();
    if (ctype === "TextControl") {
      blocked.add(pathKey);
      if (name && !texts.includes(name) && name.length >= 2
        && !INTERESTING.has(controlTypeName(row.parent))
        && texts.length < MAX_TEXTS && !isGlyph(name)) {
        texts.push(name.slice(0, 60));
      }
      continue;
    }
    if (!INTERESTING.has(ctype) || !name) continue;
    const sx = Math.trunc(row.left + row.width / 2);
    const sy = Math.trunc(row.top + row.height / 2);
    ref += 1;
    const meta: SnapshotItem = {
      ref,
      type: ctype.replace(/Control/g, ""),
      name: name.slice(0, 48),
      enabled: Boolean(row.enabled),
      pass: Boolean(row.password),
      x: sx - ox,
      y: sy - oy,
      sx,
      sy,
      w: Math.trunc(row.width),
      h: Math.trunc(row.height),
      path,
    };
    refs.set(ref, meta);
    items.push(meta);
  }
  const count = items.length;
  return {
    data: {
      key: String(key),
      title: String(info.title ?? ""),
      exe: baseName(info.exe),
      count,
      start: safeStart,
      items: items.slice(safeStart, safeStart + safeLimit),
      texts,
    },
    refs,
  };
}

export async function snapshot(
  key: unknown, start = 0, limit = 30,
): Promise<string> {
  const { info, error } = await checkWindow(key);
  if (!info) return "❌ " + (error ?? "窗口不可用");
  if (await winapi.isElevated(info.pid)) {
    return `❌ 窗口 ${key} 以管理员权限运行，UIPI 会静默丢弃注入的输入，`
      + "按安全策略不操作提权窗口。";
  }
  const res = await winapi.runPowerShell(treeScript(info.hwnd, MAX_DEPTH, MAX_NODES));
  const raw = winapi.parseMarkedJson<TreeRaw>(res.stdout);
  if (!raw || raw.ok !== true || !Array.isArray(raw.nodes)) {
    const why = res.error?.message || res.stderr.trim().slice(0, 300)
      || "UIA 没有返回控件树";
    return "❌ 读取控件树失败：" + why;
  }
  const [ox, oy] = await localOrigin(info);
  const built = buildSnapshot(
    String(key), info, normalizeRows(raw.nodes), start, limit, [ox, oy],
  );
  REFS.set(String(key), built.refs);
  LAST.set(String(key), built.data);
  return render(built.data);
}

export function lastSnapshot(key: unknown): SnapshotData | Dict {
  return LAST.get(String(key ?? "")) ?? {};
}

/** 桌面快照排版。纯函数，便于测试。 */
export function render(data: unknown, maxChars = 4000): string {
  const d = (data && typeof data === "object" ? data : {}) as Partial<SnapshotData>;
  const lines = [
    `# 桌面窗口 ${d.key ?? ""} · ${d.title || "(无标题)"} · ${d.exe || "?"}`,
  ];
  const items: SnapshotItem[] = Array.isArray(d.items) ? d.items : [];
  if (items.length) {
    lines.push("坐标为截图坐标：左上角 (0,0)，x 向右、y 向下（与 computer_shot 网格一致）");
  }
  for (const it of items) {
    const bits = [`[${it.ref}]`, it.type || "?"];
    bits.push(`「${it.name}」`);
    if (it.pass) bits.push("password ← 禁止读取/填写");
    if (it.enabled === false) bits.push("禁用");
    bits.push(`(${it.x},${it.y})`);
    lines.push(bits.join(" "));
  }
  const start = toInt(d.start) ?? 0;
  const count = toInt(d.count) ?? 0;
  const shown = start + items.length;
  const texts = Array.isArray(d.texts) ? d.texts : [];
  if (texts.length) {
    lines.push("");
    lines.push("文字（只读，不能点击）：");
    for (const t of texts) lines.push(`「${t}」`);
  }
  if (count > shown) {
    lines.push(
      `（共 ${count} 个控件，已显示 ${start + 1}–${shown}；继续用 start=${shown}）`,
    );
  } else if (count === 0) {
    lines.push("（没有可操作控件：可能是自绘界面。用 computer_shot 看画面，"
      + "再用 computer_act 带 x / y 点坐标；输入支持中文粘贴）");
  }
  let out = lines.join("\n");
  if (out.length > maxChars) out = out.slice(0, maxChars) + "\n…（快照过长已截断）";
  return out;
}

// ============================================================
// 动作
// ============================================================

function getRef(key: unknown, ref: unknown): SnapshotItem | null {
  const mapping = REFS.get(String(key ?? ""));
  if (!mapping) return null;
  const n = toInt(ref);
  if (n === null) return null;
  return mapping.get(n) ?? null;
}

/** 动作风险：deny / high / low。纯函数，便于测试。 */
export function classifyMeta(
  action: unknown, meta: SnapshotItem | null,
): [string, string] {
  const act = String(action ?? "").toLowerCase();
  if (!ACTIONS.has(act)) return ["deny", `未知动作：${act}`];
  if (!meta && (act === "click" || act === "type")) return ["low", ""];
  if (act === "type" && meta?.pass) return ["deny", "密码框禁止填写"];
  const name = String(meta?.name ?? "").toLowerCase();
  if ((act === "click" || act === "press")
    && HIGH_RISK_WORDS.some((w) => name.includes(w))) {
    return ["high", `目标「${meta?.name ?? ""}」看起来会删除 / 提交 / 支付`];
  }
  return ["low", ""];
}

/** 动作风险：给审批层用。 */
export function classify(
  key: unknown, action: unknown, ref: unknown,
): [string, string] {
  return classifyMeta(action, getRef(key, ref));
}

/** 坐标是否落在目标窗口上（先置顶，避免点/输入落到别的窗口）。 */
async function hitError(hwnd: number, x: number, y: number): Promise<string> {
  await winapi.raiseWindow(hwnd);
  const hit = await winapi.windowAt(x, y);
  if (hit && hwnd !== hit && hwnd !== (await winapi.rootWindow(hit))) {
    return `❌ 坐标 (${x},${y}) 命中的不是目标窗口，已取消（请重新截图确认位置）。`;
  }
  return "";
}

async function clickAt(hwnd: number, x: number, y: number): Promise<string> {
  const err = await hitError(hwnd, x, y);
  if (err) return err;
  const ok = await winapi.sendClick(x, y);
  return ok ? "" : "❌ 鼠标点击失败（权限不足或系统限制）。";
}

/** 点击后窗口激活需要一点时间：轮询前台，别一看到旧句柄就放弃。 */
async function waitForeground(hwnd: number, timeout = 0.6): Promise<boolean> {
  const end = Date.now() + Math.max(50, timeout * 1000);
  while (Date.now() < end) {
    const fg = await winapi.foregroundHwnd();
    if (fg === hwnd || (await winapi.rootWindow(fg)) === hwnd) return true;
    await sleep(50);
  }
  return false;
}

/** 按截图坐标聚焦后输入文本：中文走剪贴板 + Ctrl+V（SendKeys 对中文不稳）。 */
async function coordType(
  info: WindowInfo, x: number, y: number, text: string, clear: boolean,
): Promise<string> {
  const [sx, sy] = await toScreen(info, x, y);
  const err = await clickAt(info.hwnd, sx, sy);
  if (err) return err;
  if (!(await waitForeground(info.hwnd))) {
    // 点击一般会激活窗口；仍失败时才尝试强制置前，避免输入落到别的窗口
    await winapi.forceForeground(info.hwnd);
    if (!(await waitForeground(info.hwnd, 0.4))) {
      return "❌ 点击后目标窗口仍未激活，已取消输入（避免落到别的窗口）。";
    }
  }
  if (clear) {
    await sendKeys("^a");
    await sendKeys("{DELETE}");
  }
  if (await winapi.setClipboardText(text)) {
    await sendKeys("^v");
    return `已在截图坐标 (${x},${y}) 粘贴 ${text.length} 个字符`;
  }
  await sendKeys(escapeSendKeysText(text));
  return `已在截图坐标 (${x},${y}) 输入 ${text.length} 个字符（键盘回退）`;
}

async function doClick(info: WindowInfo, meta: SnapshotItem): Promise<string> {
  const res = await winapi.runPowerShellJson<Dict>(
    patternClickScript(info.hwnd, meta.path),
  );
  const action = String(res?.["action"] ?? "none");
  if (res?.["ok"] === true && action === "invoke") {
    return `已点击「${meta.name}」（Invoke）`;
  }
  if (res?.["ok"] === true && action === "toggle") {
    return `已切换「${meta.name}」`;
  }
  if (res?.["ok"] === true && action === "select") {
    return `已选中「${meta.name}」`;
  }
  if (res?.["ok"] === true && action === "expand") {
    return `已展开「${meta.name}」`;
  }
  if (res?.["ok"] === true && action === "collapse") {
    return `已折叠「${meta.name}」`;
  }
  // Invoke / Toggle 都不可用：补一次真实鼠标点击。
  await winapi.forceForeground(info.hwnd);
  await winapi.sendClick(meta.sx, meta.sy);
  return `已点击「${meta.name}」（坐标回退）`;
}

async function doType(
  info: WindowInfo, meta: SnapshotItem, text: string, clear: boolean,
): Promise<string> {
  const res = await winapi.runPowerShellJson<Dict>(
    patternSetValueScript(info.hwnd, meta.path, text, clear),
  );
  if (res?.["ok"] === true) {
    return `已输入 ${text.length} 个字符（SetValue）`;
  }
  // 键盘回退：必须先抢到前台，否则按键会落到别的窗口
  await winapi.setForeground(info.hwnd);
  await winapi.runPowerShellJson<unknown>(focusScript(info.hwnd, meta.path));
  if (clear) await sendKeys("^a{DELETE}");
  await sendKeys(escapeSendKeysText(text));
  return `已输入 ${text.length} 个字符（键盘回退）`;
}

export const KEYS: Record<string, string> = {
  Enter: "{ENTER}",
  Tab: "{TAB}",
  Escape: "{ESC}",
  Esc: "{ESC}",
  Backspace: "{BACKSPACE}",
  Delete: "{DELETE}",
  Space: " ",
  ArrowUp: "{UP}",
  ArrowDown: "{DOWN}",
  ArrowLeft: "{LEFT}",
  ArrowRight: "{RIGHT}",
  Home: "{HOME}",
  End: "{END}",
};

// 模型经常写小写 / 别名（enter、return、esc、down…）：统一归一。
const KEY_ALIASES: Record<string, string> = {
  return: "Enter", enter: "Enter", tab: "Tab",
  escape: "Escape", esc: "Escape", backspace: "Backspace",
  delete: "Delete", del: "Delete", space: "Space", spacebar: "Space",
  up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
  arrow_up: "ArrowUp", arrow_down: "ArrowDown",
  arrow_left: "ArrowLeft", arrow_right: "ArrowRight",
  home: "Home", end: "End",
};

export function normalizeKey(key: unknown): string {
  const k = String(key ?? "").trim();
  if (!k) return "Enter";
  if (k in KEYS) return k;
  return KEY_ALIASES[k.toLowerCase()] ?? k;
}

async function doPress(
  info: WindowInfo, meta: SnapshotItem | null, key: string,
): Promise<string> {
  const normalized = normalizeKey(key);
  const token = KEYS[normalized];
  if (!token) {
    return `❌ 不支持的按键：${normalized}（可用：${Object.keys(KEYS).join("、")}）`;
  }
  await winapi.setForeground(info.hwnd);
  if (meta) {
    await winapi.runPowerShellJson<unknown>(focusScript(info.hwnd, meta.path));
  }
  await sendKeys(token);
  return `已按键 ${normalized}`;
}

export async function act(
  key: unknown,
  action: unknown,
  ref: unknown = null,
  value = "",
  clear = false,
  x: unknown = null,
  y: unknown = null,
): Promise<string> {
  if (!enabled()) return "⚠️ 桌面操作未开启。";
  if (stopped) {
    return `⏹ 已急停：${stopStateText()}。告诉我「恢复」后再继续。`;
  }
  const { info, error } = await checkWindow(key);
  if (!info) return "❌ " + (error ?? "窗口不可用");
  if (await winapi.isElevated(info.pid)) {
    return "❌ 目标是提权窗口，按安全策略不操作。";
  }
  const actName = String(action ?? "").toLowerCase();
  if (!ACTIONS.has(actName)) return `❌ 不支持的动作：${action}`;
  let pos: [number, number] | null = null;
  if (x !== null && x !== undefined && y !== null && y !== undefined) {
    const nx = toInt(x);
    const ny = toInt(y);
    if (nx !== null && ny !== null) pos = [nx, ny];
  }
  const meta = getRef(key, ref);
  if (["click", "type", "hover"].includes(actName) && !meta && pos === null) {
    return "❌ 需要 ref 或坐标 (x,y)：先 computer_see 取编号；"
      + "自绘界面用 computer_shot 看画面后直接给 x / y。";
  }

  let note = "";
  try {
    if (actName === "click") {
      if (pos) {
        const [sx, sy] = await toScreen(info, pos[0], pos[1]);
        const err = await clickAt(info.hwnd, sx, sy);
        if (err) return err;
        note = `已点击截图坐标 (${pos[0]},${pos[1]})`;
      } else if (meta) {
        note = await doClick(info, meta);
      }
    } else if (actName === "type") {
      if (meta?.pass) return "❌ 密码框：按安全策略不读取、不填写。";
      if (pos) {
        note = await coordType(info, pos[0], pos[1], String(value ?? ""), Boolean(clear));
      } else if (meta) {
        note = await doType(info, meta, String(value ?? ""), Boolean(clear));
      }
    } else if (actName === "press") {
      if (pos) {
        const [sx, sy] = await toScreen(info, pos[0], pos[1]);
        const err = await clickAt(info.hwnd, sx, sy);
        if (err) return err;
        await sleep(100);
      }
      note = await doPress(info, meta, String(value || "Enter"));
    } else if (actName === "hover") {
      if (pos) {
        const [sx, sy] = await toScreen(info, pos[0], pos[1]);
        const err = await hitError(info.hwnd, sx, sy);
        if (err) return err;
        await winapi.sendMove(sx, sy);
        note = `已移到截图坐标 (${pos[0]},${pos[1]})`;
      } else if (meta) {
        await winapi.sendMove(meta.sx, meta.sy);
        note = `已移到「${meta.name}」上`;
      }
    } else {
      let dy = toInt(value) ?? 0;
      if (!dy) dy = 600;
      let sx: number;
      let sy: number;
      if (pos) {
        [sx, sy] = await toScreen(info, pos[0], pos[1]);
      } else if (meta) {
        sx = meta.sx;
        sy = meta.sy;
      } else {
        const rect = await winapi.windowRect(info.hwnd);
        sx = rect ? rect[0] + 400 : 600;
        sy = rect ? rect[1] + 300 : 400;
      }
      const err = await hitError(info.hwnd, sx, sy);
      if (err) return err;
      await winapi.sendWheel(sx, sy, -dy);
      note = `已滚动 ${dy}`;
    }
  } catch (e) {
    return `❌ 操作失败：${(e as Error).message ?? e}`;
  }
  const brief = await snapshot(key, 0, 12);
  return `${note}\n\n${brief}`;
}

export async function readWindow(key: unknown): Promise<string> {
  const k = String(key ?? "");
  const info = WINDOWS.get(k);
  if (!info) return `❌ 窗口编号 ${key} 不存在：先 computer_windows。`;
  if (!exeAllowed(info.exe)) {
    return `❌ 程序 ${baseName(info.exe)} 不在白名单，拒绝读取。`;
  }
  if (!(await available())) return "❌ " + UIA_HINT;
  const res = await winapi.runPowerShell(treeScript(info.hwnd, 6, 300));
  const raw = winapi.parseMarkedJson<TreeRaw>(res.stdout);
  const nodes = raw?.ok === true && Array.isArray(raw.nodes)
    ? normalizeRows(raw.nodes)
    : [];
  const err = raw?.ok === true ? "" : (res.error?.message || "UIA 没有返回数据");
  const kinds: string[] = [];
  for (const node of nodes) {
    const t = controlTypeName(node.type).replace(/Control/g, "");
    if (t && kinds.length < 8 && !kinds.includes(t)) kinds.push(t);
  }
  const cls = await winapi.className(info.hwnd);
  const lines = [
    `# 窗口 ${key}`,
    `标题：${info.title || "（无标题）"}`,
    `程序：${baseName(info.exe)} · pid=${info.pid}`,
    `句柄：${info.hwnd} · 类名：${cls || "?"}`,
    `UIA 节点：${nodes.length}（${kinds.join("、") || "无可读类型"}）`,
  ];
  if (err) lines.push(`UIA 读取失败：${err}`);
  if (nodes.length <= 3) {
    lines.push("判断：自绘界面，UIA 读不到内容。用 computer_shot 看画面，"
      + "再用 computer_act 带 x / y 点坐标（输入支持中文粘贴）。");
  }
  return lines.join("\n");
}

// ============================================================
// 截图
// ============================================================

function savePng(b64: string, sandbox: string, prefix = "win"): string {
  if (!b64 || !sandbox) return "";
  try {
    const dir = join(sandbox, ".gm", "screenshots");
    mkdirSync(dir, { recursive: true });
    const name = `${prefix}_${Date.now()}_${randomBytes(3).toString("hex")}.png`;
    writeFileSync(join(dir, name), Buffer.from(b64, "base64"));
    return `.gm/screenshots/${name}`;
  } catch {
    return "";
  }
}

export async function shot(key: unknown, sandbox = ""): Promise<string> {
  if (!enabled()) return "⚠️ 桌面操作未开启。";
  const { info, error } = await checkWindow(key);
  if (!info) return "❌ " + (error ?? "窗口不可用");
  const hwnd = info.hwnd;
  await winapi.forceForeground(hwnd);
  await sleep(120);
  const front = await winapi.foregroundHwnd();
  const origin = await winapi.clientOrigin(hwnd);
  const rect = await winapi.windowRect(hwnd);
  const tmp = join(tmpdir(), `cu_shot_${Date.now()}_${randomBytes(4).toString("hex")}.png`);
  const cap = await winapi.captureWindowPng(hwnd, tmp);
  let b64 = "";
  if (cap.ok) {
    try {
      b64 = readFileSync(tmp).toString("base64");
    } catch {
      b64 = "";
    }
  }
  try {
    unlinkSync(tmp);
  } catch {
    /* 临时文件可能已被系统清理 */
  }
  if (!cap.ok || !b64) {
    return `❌ 截图失败：这个窗口可能不允许截图（${cap.error || "没有生成图片"}）`;
  }
  const [ox, oy] = origin ?? (rect ? [rect[0], rect[1]] : [0, 0]);
  SHOT_ORIGIN.set(hwnd, [ox, oy, rect]);
  const rel = savePng(b64, String(sandbox ?? ""), "win");
  const desc = (await describeShot(b64)) + "\n截图坐标以客户区左上角 (0,0) 为准。";
  const pic = rel ? `\n![实机截图](${rel})` : "";
  const warn = front !== hwnd
    ? "\n（注意：窗口可能不在前台，截图未必是目标窗口；已尝试置前）"
    : "";
  return `【窗口截图 ${Math.floor(b64.length / 1024)} KB】${pic}\n${desc}${warn}`;
}

/** 读某个输入框的值（密码框拒绝）。 */
export async function readValue(key: unknown, ref: unknown): Promise<string> {
  const meta = getRef(key, ref);
  if (!meta) return `❌ 编号 ${ref} 无效或已过期：请重新 computer_see。`;
  if (meta.pass) return "❌ 密码框：按安全策略不读取。";
  const info = WINDOWS.get(String(key ?? ""));
  if (!info) return `❌ 窗口编号 ${key} 不存在：先 computer_windows。`;
  const res = await winapi.runPowerShellJson<Dict>(
    patternReadValueScript(info.hwnd, meta.path),
  );
  if (res?.["ok"] !== true) {
    const why = String(res?.["error"] ?? "UIA 没有返回数据");
    return `❌ 读取失败：${why}`;
  }
  const value = String(res["value"] ?? "");
  return value ? `值：${value.slice(0, 500)}` : "（空）";
}

// ============================================================
// 审批
// ============================================================

/**
 * 返回 (decision, reason)。name 是 computer_act / computer_shot 等。
 *
 * unrestricted=True（完全放权档位）：桌面白名单与高危动作都不再询问；
 * 「无限制」配置开关只跳过 exe 白名单，高危动作仍然问。
 */
export function judge(
  name: unknown, args: unknown, unrestricted = false,
): [string, string] {
  const a = args && typeof args === "object" && !Array.isArray(args)
    ? (args as Dict)
    : {};
  if (!enabled()) return ["deny", "桌面操作未开启"];
  const un = Boolean(unrestricted || unrestrictedEnabled());
  const key = String(a["target"] ?? "").trim();
  if (name === "computer_windows") return ["allow", ""];
  const info = WINDOWS.get(key);
  if (!info) {
    return ["deny", `窗口 ${key} 不在本次可用列表里（先 computer_windows）`];
  }
  if (!un && !exeAllowed(info.exe)) {
    return ["deny", `程序 ${baseName(info.exe)} 不在白名单`];
  }
  if (name === "computer_shot") return ["allow", ""];
  if (name === "computer_act") {
    const [risk, why] = classify(key, a["action"], a["ref"]);
    if (risk === "deny") return ["deny", why];
    if (risk === "high" && !unrestricted) return ["ask", why];
  }
  return ["allow", ""];
}
