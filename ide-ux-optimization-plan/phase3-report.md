# IDE-CI 达标优化方案 · 阶段 3（无人部分）收尾报告

- 生成日期：2026-12-22
- 依据：`ide-ux-optimization-plan/ide-ci-optimization-plan.html`、`feature-contract-matrix.md`
- 范围：用户明确当前**没有真实受试者（一共只有开发者和助手）**，仅执行不依赖真实用户的无人部分。SUS / UEQ / NASA-TLX、n≥8 对照研究未执行、未伪造；Electron 实机 n≥30 采样与真实 WebContentsView 渲染后来通过「临时隔离 app 根目录 + 独立数据/端口/profile」方案完成（见 §2.4），不触碰真实 `data/`。
- 原则：不改冻结的 F 公式与目标值；C/K/S 未获 v1.1 口径签字前继续按 1.00 保守计入；所有 parity 测试使用隔离临时 `GM_DATA_DIR`、临时会话与临时夹具，不触碰真实 `data/` 会话/备份，不启动/干扰用户正在运行的桌面应用，结束后清理临时服务。

## 1. 阶段 3 目标对照（如实记录）

| 指标 | 阶段 3 目标 | 本轮实测 | 状态 |
|---|---|---|---|
| R 反馈与响应 | ≤0.25（v1.0 冻结口径） | **0.7138**（key 34.8ms / 基线 34ms，palette_filter 17.8ms / 基线 17.6ms，二者贴近帧量子下限；其余 5 项摩擦比 0.495–0.684） | 未达标（已提交 v1.1 双报提案，待签字） |
| E 任务效率 | ≤0.35 | **0.4014**（任务 1 1434ms、2 962ms、3 148ms、4 39ms、5 1070ms、6 3130ms、7 930ms、8 5427ms） | 未达标（相对 P0 回放显著下降，KLM/n≥8 仍待校准） |
| C 认知负荷 | ≤0.35 | 仍按 **1.00 占位**；仅自动化代理（探针事件），NASA-TLX 无真实受试者 | 未达标（人工阻塞） |
| K 一致与可预期 | ≤0.22 | 仍按 **1.00 占位**；K 自动化 proxy **25/25** | 未达标（口径待签字） |
| S 稳定与可恢复 | ≤0.05 | 仍按 **1.00 占位**；S 故障注入 **17/17** + 防丢失守卫 true；恢复条夹具 **14ms** | 未达标（口径待签字） |
| A 无障碍与包容 | ≤0.18（0 缺陷） | **0 缺陷**（可见控件 28，缺名称 0、小命中区 0，对比度 48 项通过） | 达标 |
| F / IDE-CI | F≤0.25 / IDE-CI≥400 | **F=0.6587 / IDE-CI=151.81**（较阶段 2 的 0.6688 / 149.53 小幅改善） | 未达标 |
| 代码量 LOC | 路线 A ≤9,000 | **13,884 行**（阶段 2 13,887；CSS 513 行不变） | 未达标（见 §4） |
| parity | 100% 且缩短跳过清单 | **107/107 通过 / 0 失败 / 1 跳过**（跳过 3→1） | d08/d09 已补齐；headless parity 仅剩 Electron 真实渲染跳过，已由隔离桌面实测覆盖（§2.4） |
| 用户研究（SUS/UEQ/TLX） | SUS≥85，n≥8 | **未执行**（0 名受试者） | 未执行（不伪造） |
| Electron 实机性能 n≥30 | 复核 | **已完成**（隔离 Electron：key 8.9 / skeleton 3.2 / editable 19.9 / tab 19.7 / palette_open 12.4 / filter 6.8 / preview 6.5ms，longtask 0，绝对门槛全过） | 达标 |

> 结论：阶段 3 的无人自动化部分已完成（调试会话、构建链真实回放，终端竞态修复，v1.1 提案归档，隔离 Electron 实机性能与真实 WebContentsView 复核）；资源/人工依赖项（SUS/UEQ/TLX、n≥8）与量化目标（LOC≤9,000、F≤0.25、IDE-CI≥400、C/K/S 合入）**未达成**，本报告不宣称阶段 3 数值目标已达成。

## 2. 本轮完成项

### 2.1 补齐 parity 跳过项（3 → 1）
- `d08.debug_session`（真实 Node CDP 调试会话，隔离夹具）：
  - 写入临时 `debug_target.js`，`/api/debug/start` 带断点启动；验证命中第 2 行、求值 `a + b = 5`、`next` 单步到第 3 行、求值 `sum = 5`、`continue` 后输出 `DEBUG_RESULT=5`，`finally` 保证 `/api/debug/stop` 清理进程。
  - Python 会话：本机 `debugpy` 未安装，断言返回明确提示「未安装 debugpy：请先运行 `python -m pip install debugpy`」；已装 debugpy 的环境会自动按真实起停分支验证。
- `d09.build_chain`（真实工具链，隔离夹具）：
  - C 检查：`build_bad.c` 经 `gcc -fsyntax-only` 返回诊断；C 构建：`build_ok.c` 编译出产物并校验存在，随后立即删除落在沙箱根的 `build_ok.exe`，避免污染会话沙箱。
  - 格式化：`fmt.py` 经 ruff 就地写盘并校验内容规范化；C 文件在本机缺 `clang-format` 时断言返回 `unsupported=true` 与明确提示。
  - LaTeX：`doc.tex` 经本机 `latexmk` 编译出 PDF（本轮 2725ms），`tex/clean` 清理辅助文件且保留 PDF。
  - 所有工具缺失分支均断言明确提示，不把缺失当作静默通过。
- 仍保留 1 个跳过：`d10.browser_preview_electron`（headless parity 无 WebContentsView 桥；真实 Electron 渲染已由 `scripts/ide_desktop_check.mjs` 在隔离 Electron 中验证，见 §2.4）。

### 2.2 缺陷修复与真实去重
- **终端关闭/重启挂起输入竞态**：`ideTermClose` / `ideTermRestart` 此前不清理 25ms 输入批处理定时器，关闭或重启后定时器仍对已回收 `tid` 请求 `/api/ide/term/input`，导致控制台 404（本轮 parity 首次运行复现）。修复：关闭/重启清理 `inTimer`/`inBuf`，发送回调再校验 `ideTermIsLive(st) && st.alive && st.tid === tid`；`d07.terminal_close` 增加「刚输入就关闭」回归（不触发 404）。
- **预览首帧超时收口去重**：`web/ide-preview.js` 中打开与重新加载两处相同的首帧超时处理合并为 `browserArmLoadTimeout()`，消除重复代码并统一状态判定（LOC 13,887→13,884，净减 3 行，无删功能/改名搬家）。

### 2.3 v1.1 口径提案（未改 F，待签字）
- `scripts/ide_metrics.mjs` 新增 `phase3_calibration`（`formula_unchanged: true`），归档：
  - **R 双报提案**：保留原始 p95 与绝对门槛；建议 v1.1 将帧量子下限约束项 `key_to_frame_ms`、`palette_filter_ms` 改为仅绝对门槛判定（前者已有 ≤50ms，后者建议补设 ≤80ms），其余 5 项按相对基线摩擦比平均。实测：原始 R=**0.7138**，非帧量子 5 项均值=**0.5923**；当前所有已定义绝对门槛均通过。
  - C 代理仅作趋势不替代 NASA-TLX；K proxy 25/25 与 S 故障注入 17/17 仅作自动化回归；合入 F 需指标 owner / UX 研究负责人 / 项目负责人签字。签字前 F 公式与 C/K/S=1.00 保持冻结。
- `phase3_calibration` 同时记录：parity 107/107、跳过 id 列表、d08/d09 通过、主观研究 `not_executed_no_participants`（participants=0）、桌面实机复核结果（`electron_real.desktop_check`，来自 `data/eval/ide-ux/desktop-recheck.json`）。

### 2.4 桌面实机复核（隔离 Electron，不碰真实 data）
- 新增 `scripts/ide_desktop_check.mjs`：把 Electron 应用装到临时 app 根目录（复制 `desktop` 入口，`web/ts/runtime/resources` 用 junction 只读复用），配独立 `GM_DATA_DIR`、调试端口、单实例锁与临时 `APPDATA/LOCALAPPDATA`；仅临时副本 `main.js` 在 `GM_ISOLATED=1` 时跳过开始菜单快捷方式/HKCU 注册/托盘图标。结束后只结束本脚本启动的 Electron 进程树并删除临时目录。
- 性能（真实 Electron 渲染进程，DPR 1.48、视口 1732×1034，n=30）：`key_to_frame_ms` p95 8.9 / `open_skeleton_ms` 3.2 / `open_editable_ms` 19.9 / `tab_switch_ms` 19.7 / `palette_open_ms` 12.4 / `palette_filter_ms` 6.8 / `preview_first_frame_ms` 6.5ms；绝对门槛全过；longtask 0。
- 真实 WebContentsView：`window.gmBrowser` 桥与临时 `.builtin-browser.json` 可用；打开 `page.html` 走 `idePreviewPreviewHtml()` 后面板 `visible=true`、bounds 955×623、页面状态 ready，桥内 CDP 读取到 `#pv-title = Desktop Preview Page` 且截图 25,128B；本地 HTTP 页面经 dev 反代后读取到 `#ext-title = External Local Preview OK`，`proxied=true`。
- 隔离校验：真实 `data/config.json`、`data/desktop.log`、`data/.electron_profile` 与开始菜单快捷方式 mtime/size 前后不变（`real_data_untouched=true`）；控制台仅 Monaco 已知噪声，未知错误 0。

## 3. 未执行 / 未达成项（不掩盖）

1. **SUS / UEQ / NASA-TLX 与 n≥8 对照研究**：当前只有开发者 1 人，无真实受试者，按方案 §7 如实标注未执行；`scripts/ux_study_score.mjs --template` 可导出模板，未来由真实研究写入 `data/eval/ide-ux/ux-study.json` 后计分。**未伪造任何问卷/受试者数据。**
2. **路线 A LOC ≤9,000 未达成（13,884）**：扫描 IDE 全部产品文件后，跨文件 10 行以上重复块仅发现 1 处（已合并），顶层同名函数 0 重复；其余体量为 198 个 `ide-core` 顶层函数与 13 域能力本身。在不删功能、不改名搬家、不压注释的前提下，本轮只能做到真实小幅净减（13,887→13,884）。距 ≤9,000 需 ≥4,884 行真实整合/架构减量（或功能范围决策），应作为独立路线 A 重构项目立项，不能靠本轮无人机械压缩达线。
3. **C/K/S 占位与 F≤0.25 / IDE-CI≥400**：取决于 v1.1 口径签字与真实用户研究；本轮不修改冻结公式，不虚报改善。

> 说明：Electron 实机 n≥30 与真实 WebContentsView 已不再作为阻塞项——通过隔离 Electron 方案完成，见 §2.4；仍保留人工复核的仅剩外网页面、多视口/选择元素/console 发送等交互细节。

## 4. 验证结果（本地产物）

- `node scripts/ide_parity.mjs`（隔离临时 `GM_DATA_DIR` + 临时会话/夹具）→ **107/107 通过，0 失败，1 跳过**；console=0 / runtime_unknown=0；已知 Monaco 噪声不计失败。
  - 新增：`d08.debug_session`（断点=行2、求值=5、单步、sum=5、输出 DEBUG_RESULT=5、Python debugpy 缺失提示）；`d09.build_chain`（C 检查有诊断、C 构建产物、Py 格式化写盘、C 缺 clang-format 提示、LaTeX 编译 latexmk 2725ms + 清理）。
  - `d07.terminal_close` 通过（含「输入后立即关闭」竞态回归）。
  - 性能 p95（n=30，headless）：key 34.8、skeleton 2.6、editable 21.2、tab 21.7、palette_open 15.5、palette_filter 17.8、preview 3.1ms；绝对门槛全过；longtask 5 次 / 最大 111ms。
- `node scripts/check_ide_ux.mjs` → **61/61**；`node scripts/hotkeys_test.js` → **83/83**；`node scripts/check_web_syntax.mjs` → **144 文件通过**；`node scripts/check_ui_tokens.mjs` → **48 项通过**。
- `node scripts/check_ide_consistency.mjs` → **25/25**；`node scripts/ide_fault_matrix.mjs` → **17/17** + 防丢失守卫 true。
- `node scripts/ide_metrics.mjs` → **F=0.6587 / IDE-CI=151.81**（R 0.7138、E 0.4014、C/K/S 1.00 占位、A 0；`phase3_calibration` 已归档 v1.1 提案，F 公式未改）。
- `node scripts/ide_desktop_check.mjs`（临时隔离 Electron，n=30 + 真实 WebContentsView）→ **PASS**：key 8.9 / skeleton 3.2 / editable 19.9 / tab 19.7 / palette_open 12.4 / filter 6.8 / preview 6.5ms，longtask 0，绝对门槛全过；静态 HTML 与本地 HTTP 反代渲染均 `true`（截图 25,128B）；console 未知错误 0；`real_data_untouched=true`。产物 `data/eval/ide-ux/desktop-recheck.json`。
- `node scripts/check_ide_budget.mjs` → **13,884 行**（CSS 513；棘轮收紧至 13,884）。
- `node scripts/check_ide_ci.mjs --require-parity` → **27/27 通过**（基线 `scripts/ide_ci_baseline.json`：parity 107 / 跳过上限 1 / UX 61 / LOC 13,884）。
- `cd ts; .\node_modules\.bin\tsc.exe --noEmit --noUnusedLocals --noUnusedParameters` → 0 error；`bun test tests/unit` → **922 pass / 0 fail**（136 文件）。
- 安全约束：parity/测试只操作临时 `GM_DATA_DIR` 与临时夹具；构建产物用完即删；未对真实 `data/` 会话/备份执行删除/恢复/写入；验证结束已停止临时服务。

## 5. 复现命令

```powershell
# 使用隔离临时数据目录启动测试服务（勿指向真实 data）
$env:GM_DATA_DIR = "<临时目录>/data"; $env:GM_PORT = "63111"; $env:GM_TOKEN = "test"
cd ts; ..\runtime\bun\bun.exe run apps/server/src/index.ts
# 另开终端（仓库根目录）
node scripts/ide_parity.mjs --url http://127.0.0.1:63111/ --port 9396
node scripts/check_ide_ux.mjs
node scripts/ide_metrics.mjs
node scripts/check_ide_ci.mjs --require-parity
# 桌面实机（临时隔离 Electron，会短暂弹出窗口；不碰真实 data）
node scripts/ide_desktop_check.mjs
```
