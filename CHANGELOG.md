# 变更记录

> 本文件保存版本变更记录（3.6.0 – 3.16.0），供版本追溯；项目介绍与快速开始见 [readme.md](readme.md)。
> 规则：每次 push 前全量核对 README 与实际实现；未发布改动也先记在这里，发版后归入对应版本。

## 3.16.0（2026-12-31）

**发布与版本**

- 版本单一源升至 3.16.0：`version.json`、`desktop/package.json`、`desktop/package-lock.json`、`scripts/exe_meta.py`、`app/store.py`、`ts/packages/shared/src/paths.ts` 同步，并更新说明书与 README 的版本徽章、日期与基线。
- 重新构建 Windows 发布包 `dist/Galgame_monster-3.16.0-win64/` 及同名 zip（不带本地向量模型；升级只覆盖程序文件，保留 `data/`）；`build_release.py` 纳入 `architecture.html`，发布包内可直接打开说明书。
- README 全量核对：架构与功能清单、目录结构、发布包说明、开发测试命令与文档索引均与当前实现一致；补充发布包与说明书的定位说明。
- 验证：`tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 error；TS 单测 **1048 pass / 0 fail**（149 文件）；集成冒烟 **38/38**；Python `pytest -q` 4 项通过、`ruff check` 通过；`check_web_syntax.mjs` 156 文件、`check_ui_tokens.mjs` 通过；发布包冒烟校验通过。

## 3.15.0（2026-12-30）

**对话缓存与大纲**

- 稳定 Prompt 缓存命中率：5M 窗口下自动抬升 `tool_result_trim_tokens` 折叠阈值（约 2.19M），避免工具循环中途改写历史；搜索复用不再改写 `searchReady`；项目规则 / 画像 / 目录树改走动态尾段，system 前缀保持稳定。
- 对话大纲支持全会话索引与任意旧提问跳转：新增 `POST /api/session/outline`，服务端压缩生成全量提问索引；前端合并远端索引与本地预览、支持任意旧提问定位与缺页补齐；修复面板被拉成整屏高及 Electron 顶栏遮挡标题栏（高度上限 60vh、从顶栏下沿起排）。

**联网搜索与抓取**

- 搜索正文抓取增强：失败原因透出（超时 / 403 / 空白 / 429 等）、失败 URL 5 分钟负缓存、HTML 内嵌状态数据兜底提取（meta / JSON-LD / `__NEXT_DATA__` 等）；界面提示「正文抓取失败，改用摘要：原因」。

**系统通知升级**

- 新增顶栏通知中心：最近 100 条历史、今天 / 昨天 / 更早分组、全部 / 未读筛选、全部已读、单条删除与清空、点击跳回会话 / 任务、同事件 60 秒内合并计数。
- 通知设置升级为事件（输出完成 / 等你回答·审批 / 失败·出错 / 定时提醒）× 通道（桌面横幅 / 提示音 / 通知中心）矩阵；新增一键免打扰与静默时段（支持跨午夜），静默期间仅记录到通知中心；旧 `notify_banner` / `notify_done` 等开关自动迁移；新增试听与音量百分比显示。
- 新增 `notifyCfg` / `notifyCell` / 静默时段等单测，`util_config` 增加通知默认配置校验。

**内部调试能力**

- 新增隐藏入口的内部调试与诊断能力（入口不面向普通用户，细节记录在本地 `NOTES.md`）：原始配置 JSON 编辑、运行诊断与排障、实验开关 / Feature flags、调试控制台 / API 调用。

**版本与文档**

- 版本单一源升至 3.15.0：`version.json`、`desktop/package.json`、`desktop/package-lock.json`、`scripts/exe_meta.py`、`app/store.py`、`ts/packages/shared/src/paths.ts` 同步。
- `readme.md` 重写为面向 GitHub 的简洁项目主页：功能亮点、架构图、快速开始、开发测试、数据配置、文档索引与已知限制。
- `architecture.html` 重写为正式「使用与技术说明书」：面向普通用户与开发者双读者，含阅读路线、五分钟上手、按任务功能说明、数据隐私安全、FAQ、技术架构与核心机制、数据存储、安全模型、开发发布与术语/指令/配对/限制附录；支持阅读范围切换（全部 / 只看使用 / 只看技术）、深浅色、打印与移动端折叠目录。
- 清理过期的历史报告 / 设计方案 / 演示与重复代码：移除根目录 6 份阶段性报告与设计稿、`ide-ux-optimization-plan/`、`command-tab-demo/`（均已归档到本地忽略目录 `docs/archive/2026-12-repo-cleanup/`）以及 `planning-effectiveness-research-2026-12-28.html`、未引用的重复实现 `ts/apps/server/src/domain/mcpTest.ts`（`api/mcp.ts` 实际使用 `domain/mcp.ts` 中的 `testServer`）。
- 验证：`tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 error；`bun test tests/unit` **1048 pass / 0 fail**（149 文件）；集成冒烟 **38/38**；`check_web_syntax.mjs` 156 文件、`check_ui_tokens.mjs` 64 项 + 字面量棘轮通过；`pytest -q` 4 项通过。

---

## 3.14.0（2026-12-30）

**用量统计与 Token 明细**

- `usage_events` 新增 `prompt/completion/total/cached/api/endpoint` 归一化列与模型/来源/通道/端点索引；旧库首次启动自动 `ALTER TABLE` + 用 `json_extract` 回填历史（缺 `total` 用输入+输出补齐、缺 `api` 按来源归对话/视觉、补全会话/模型并记录 `usage_backfill_v1` 统计）。
- `domain/usage.ts` 聚合改走 SQLite 分组查询（不再逐条读 JSON 流水），查询结果 8 秒短缓存、写入即失效，`todayTotal` 改 SQL 汇总；支持今日 / 本周 / 本月 / 近 7 天 / 近 30 天 / 近 12 个月 / 自定义 `from~to`，自动按小时/日/月分桶并连续补零，兼容旧 `mode/span`。
- 新增模型、任务来源、会话、接入通道、端点筛选与分组；`/api/usage` 扩展返回对比、预测、峰值预警、异常统计、数据口径与筛选项；新增 `/api/usage/calls`（分页/排序/过滤/异常标注）与 `/api/usage/export`（带 BOM 的中文表头 CSV）。
- 用量弹窗重构（`web/settings/usage.js` + `web/index.html` + `web/css/base-misc.css`）：范围 tabs + 自定义日期、四个筛选下拉、预警/异常/历史口径提示、按模型趋势图、本周期 vs 上一周期对比图、模型占比环图、输入输出柱图、分组汇总表；调用明细支持服务端分页（20/50/100）、表头排序、自定义显示列（localStorage）、异常高亮（单次偏高阈值 `max(50k, P95×2)`、合计不一致、缓存>输入、元数据缺失、无有效用量）与 CSV 导出。旧版归档仅计入汇总、不进调用明细（界面已注明）。
- 新增单测 `usage_query.test.ts`（范围/过滤/分页排序/异常/预测预警对比/CSV/旧库迁移回填）。

**右侧检查器与壳层视觉**

- 参考 VS Code Secondary Sidebar / Linear 重做右侧检查器（`web/index.html`、`web/css/shell.css`、`web/ui-shell.js`）：标题栏（当前页签图标/标题/副标题/收起）+ 56px 左侧图标导航轨 + 卡片式内容；概览升级为「上下文窗口」环形进度/已用上限/剩余/构成清单卡片与「近 7 天用量」总量/调用数/迷你柱状/输入输出缓存三格卡片；计划、变更、工具、旁注统一卡片化；移动端底部抽屉改横向可滚动页签；默认宽度 320→360px（旧默认自动迁移，min 300 / max 560）。
- 壳层视觉更新与交互修复（`6062b56`）：悬浮半透明顶栏、内联提问卡不置顶、IDE 批注与预览交互等。
- 设置页与帮助文档同步：新增搜索语义排序设置、移除失效的超时字段、补全笔记图谱/IDE 多编辑组/批注/内置浏览器/纯对话只读工具/Markdown/配置历史/用量统计等说明。
- 配置历史交互重做（`web/settings/history.js` + CSS）：差异改为所在行下方原地展开、单条展开居中滚动并缓存；快照列表默认折叠最近 5 条，可展开全部/收起。

**对话、路径与交互**

- 智能窗口跟随重构（`web/follow.js`）：修复流式期间 PageUp/拖滚动条上翻被尺寸静默窗口吞掉、内容突增时回底按钮闪现、持续输出滞后约 40px、离底 12px 重吸附过严、展开过程折叠后自动跟随失效、空会话残留贴底状态；新增滚轮/键盘/滚动条上翻解除吸附、选区暂停、流式贴底阈值与 40px 恢复吸附；真实用户旅程 29/29。
- 路径跳转对齐 Codex 路线（`domain/agent/fsApi.ts`、`api/sandbox.ts`、`web/chat.js`）：新增 `/api/sandbox/resolve`，相对路径按「沙箱根精确 → 同消息/会话推导的项目根 → 路径后缀唯一匹配」解析，歧义返回候选、带 `..` 直接拒绝；修复子目录内 `工程/xxx.py` 双击找不到文件。
- 删除 Trae 扩写并整合进「再具体一点」（`ef0ba44`）：compose 接口/校验/前端交互瘦身。
- 计划卡提示词重设计（`ad37832`）：重写 `PLAN_PROMPT`、`update_plan`/`plan_patch` 描述与 planner 草案提示词；`plannerBrief` 保留 risks/decisions 注入主上下文。
- 输出上限放宽：`chat_max_tokens` 默认 8192 → 128000；设置页取消 65536 输入上限（实际仍受上下文窗口 25% 夹紧）。
- 审计与代码治理：`48b4238` 处理审计 A1–A11（硬编码上限/默认值/预截断/配置透传等）；复核更新 `codebase-audit-2026-12-29.html`（A12 待配置化、A13 已修正、B/C 标注仍存在并注明暂不删除）。

**IDE、搜索与知识**

- IDE 拆分编辑器交互设计更新（`1d57c5d`）：拆分方向菜单、可视化布局预设、分隔条拖拽与空组处理等。
- 联网搜索质量与可信度（`6450157`）：query planner 支持 `recency` / `domains` / `site:` / `-site:`，多问句与对比对象拆 facet；检索按 facet 保底选取，深度检索对弱结果/未覆盖子问题定向补搜；Bocha/Tavily 透传时效与域名过滤、其余服务商客户端域名过滤；抓取新增主内容提取与 GitHub blob 转 raw 直读；网页按不可信数据声明并去重跨来源重复引句；`web_search` 新增可选 `recency` / `domains`（主聊天与子代理均支持）。
- 笔记关系图谱对齐 Obsidian：新增主区全幅图谱（`web/notes-graph.js` + `web/css/notes-graph.css`，随 `notes-css` 组懒加载），支持全局/局部图（深度 1–5）、搜索语法（`-` / 引号 / `OR` / 括号 / `file:` / `path:` / `tag:` / `content:`）、标签/附件/仅现有/孤立/排除筛选、搜索式颜色分组、箭头/文字淡出阈值/节点大小/连线粗细、中心/排斥/拉力/距离、时间流逝动画、悬停邻居高亮、点击打开/缺失创建、右键菜单、键盘导航、专注全屏、PNG 导出、布局与设置持久化；后端 `notes.graph({rich,text})` 增补标签解析（frontmatter + 正文 `#tag`，去代码/标题/纯数字，兼容 BOM）、附件节点、`created/updated` 与可选正文，默认 `graph()` 结构不变（`/api/notes/graph` 支持 `{rich,text}`）。

**工程与文档**

- 代码减量 Phase 1–3（`129f7f2`、`d5da24a`）：TS / Web / CSS 等价合并、公共 helper 收口、设置页按需加载、补齐 Monaco tsWorker。
- 性能与稳定性（`da62e13`、`3a9d379`）：用户消息增量落库、静态资源长缓存扩展、关机兜底、rebuild id 兜底、收尾增量落库与 IDE 旧目标清理。
- 文档重构：`readme.md` 重写为开发者向架构与机制说明书；原版本变更记录迁至 `CHANGELOG.md`；`build_release.py` 同步纳入 `CHANGELOG.md`；同步更新 `architecture.html` 复刻手册（基线更新为 2026-12-30 / 3.14.0）。
- 版本单一源升至 3.14.0：`version.json`、`desktop/package.json`、`desktop/package-lock.json`、`scripts/exe_meta.py`、`app/store.py`、`ts/packages/shared/src/paths.ts`、`architecture.html`、README 同步。
- 测试基线：`tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 error；TS 单测 **1036 pass / 0 fail**（149 文件）；`check_web_syntax.mjs` 155 文件、`check_ui_tokens.mjs` 64 项 + 字面量棘轮通过；集成冒烟与专项真实 UI 旅程（跟随 29/29、用量 13/13、检查器 11/11、路径跳转 9/9）。

---

## 3.13.0（2026-12-26）

**全站设计体系与体验**

- 按 Soft-tech Minimalism 迁移全站令牌与组件层：首页、对话、设置中心、功能大厅、工作台、笔记 / 阅读器、IDE 与审阅壳；补齐高对比、触控 ≥44px、reduced-motion 与暗色；笔记阅读视图恢复原 Obsidian 风格；规范与字面量棘轮见 `web/css/DESIGN.md`、`scripts/ui_tokens_baseline.json`。

**流式断点与优雅退出**

- 流式检查点：`checkpointProgress()` 按 1.5s 节流把 `liveVisible` 拼入 `_progress` 快照（首 chunk 立即写、工具轮 / 重试前补写），强杀后 `startupRecover` 转为可继续任务，`continue+resume` 续写。
- 新增 `ts/apps/server/src/api/system.ts`：`GET /api/system/active`、`POST /api/system/prepare-exit`（调用 `flushActiveCheckpoints()` + `flushSessionCaches()`）；`desktop/main.js` 的 `before-quit` 在存在活跃生成时弹确认并先保存断点；`desktop/launcher.js` 新增 `apiRequest` / `activeStreamCount` / `prepareExit`。
- 检查点增量落库：`events.recordTail()` 只增量写末尾 `_progress` 消息并更新 `LAST` 末尾，`sessions.mutateProgress()` 接入；真实大会话 41.8MB 实测 51.3ms/次 → 2.7ms/次。

**Agent 守卫与内置浏览器**

- 移除重复调用 / 滑动窗口拦截与相同工具结果折叠（走 Codex 路线），保留失败熔断诊断提示；移除设置页 `agent_repeat_limit` 与文档相关描述；`ts/tests/integration/guard-flow.ts` 改为验证同参重复调用全部执行、10 份结果都回灌、无占位符、finish 收尾。
- 修复内置浏览器全屏遮挡：`desktop/builtin-browser.js` 只接受有效 panel 矩形（宽高 ≥40），无有效矩形全部隐藏；`web/ide-preview.js` 隐藏态也回报；Esc 兜底与旧单面板状态清理。

**桌面端测试与门禁**

- `desktop/launcher.js` 的 `CODE_FILES` 补 `api/system.ts` / `domain/chat/runtime.ts` / `desktop/builtin-browser.js`；`apiRequest` 补 `res.on('error')`。
- 临时验证脚本入库并接入 CI（ts job）：`scripts/builtin_browser_bridge_test.mjs`（mock Electron 布局 / hide / Esc 7 组断言）、`scripts/desktop_launcher_probe.mjs`（真实 TS + 网关 active/prepare-exit）、`scripts/checkpoint_recovery_e2e.mjs`（真实服务 + 慢速 mock + 强杀重启恢复 / 继续任务）。
- 移除 IDE 代码预算 / 复杂度计数 CI 门禁与旧 M5 目标输出：`scripts/check_ide_ci.mjs` 不再读 `check_ide_budget` 与 `ide_ci_baseline.json` 的 `budget` / `targets` 段（基线仅保留 parity / UX gates）；`check_ide_budget.mjs` 移除 M0–M5 阶段预算与 `--phase` 门禁，保留独立规模 / 复杂度报告；`ide_metrics.mjs` 与 `ide_metrics_baseline.json` 去掉旧 LOC / IDE-CI / SUS 目标比较；`check_ide_ci` 当前 21/21。

**版本与测试基线**

- 版本单一源升至 3.13.0：`version.json`、`desktop/package.json`、`desktop/package-lock.json`、`scripts/exe_meta.py`、`app/store.py`、`ts/packages/shared/src/paths.ts`、`architecture.html`、README 同步。
- `tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 error；`bun test tests/unit` **1012 pass / 0 fail**（147 文件）；`check_web_syntax.mjs` 153 文件、`check_ui_tokens.mjs` 64 项 + 字面量棘轮、`check_ide_ux.mjs` 74/74、`check_ide_ci.mjs` 21/21；三个桌面 / 检查点回归脚本 PASS。

## 3.12.1（2026-12-24）

**Agent 长线流式与后台恢复**

- 修复后台断线恢复后消息消失：未收到 `done` 的实时行不再写 `data-idx` 撞正式消息下标；`renderMessages` 复用行跳过 `data-live` / `.stream-live`，`_skipIdx` 仅跳过本轮快照；窗口上界按上次总数 `_endTotal` 判断，已到最新时新增消息自动纳入窗口（`web/stream/stream-core.js`、`web/chat.js`、`web/render.js`）。
- 断线体验：客户端网络断开不再把 `TypeError: Failed to fetch` / `请求失败` 写进正文；保留半截正文（接管新行以原 `_raw` 占位，首个重放事件到达后无重复重绘）并显示「连接中断，正在自动恢复…」；`startJobReplay` 不再因页面存在旧历史 AI 行就误删断线实时行；恢复循环前 5 次重试由 5s 缩短为 1.5s。
- 回归：新增 `scripts/stream_reconnect_replay.mjs`（真 TS + mock 上游 + 网关 + 浏览器，校验断线提示 / 旧历史保留 / 自动恢复 / 落库一致）；`tests/unit/web_render_window.test.ts` 新增窗口扩展与分页保持单测。

**代码瘦身与剪枝**

- 删除仅测试引用死模块（`winShortcut.ts` / `sandboxLauncher.ts` / `computer/stop.ts`）、零引用函数 / 导出并合并 `errorText` / `errText` / `isDict`；清理 Monaco 未用语言包与 `nls.messages.zh-cn.js`、`html-report` 重复图示、无引用脚本与设计稿；`app/store.py` 收缩为插件 ABI 最小底座；移除未用 `@types/pdfkit`；IDE 基线收紧至 LOC 17,086 / 顶层函数 207。

**版本与测试基线**

- 版本单一源升至 3.12.1：`version.json`、`desktop/package.json`、`desktop/package-lock.json`、`scripts/exe_meta.py`、`app/store.py`、`ts/packages/shared/src/paths.ts`、`architecture.html`、README 同步。
- `tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 error；`bun test tests/unit` **917 pass / 0 fail**（136 个文件）；集成冒烟 32/32；`check_web_syntax` 145 文件、`check_ui_tokens` 48 项、`hotkeys_test` 93/93、IDE UX 72/72、隔离 parity 120/120（跳过 1）、IDE 收尾门禁 27/27、布局探针 PASS；Python `pytest` 4 项通过；`stream_reconnect_replay.mjs` PASS。

## 3.12.0（2026-12-23）

**IDE VS Code 对齐 P0 与细节**

- 标签拖到编辑区四边拆分（落点预览 / Ctrl 复制 / 标签与标签栏空白也支持复制 / Esc 取消）；`Ctrl+1..4` 组焦点（`Alt` 替代）与各表面聚焦；Quick Open 文件 / 符号 / 行号 `Ctrl+Enter` 侧开；最多 4 组布局预设 / 最大化 / 锁定。
- Markdown 行映射按渲染器块规则重写（段落 / 引用 / 嵌套列表 / 表格 / 代码 / 公式 / 被过滤标题，跳过 HTML 注释、按同名标签深度闭合）、选中行标记、编辑↔预览双向滚动同步（rAF + 块缓存二分 + 公式升级保行号）、`Alt`+双击跳源码（普通双击选词）；标签右键预览入口。
- 每组动作注册表窄宽收进组 `⋯`（`≤180` 只隐藏拆分按钮，其余编辑器动作可达）；右 / 3 / 4 组审阅条按 `data-rcid` 正确收拢；左组拆分按钮锁定态同步。
- Chord 两段键位：`Ctrl+K V` 侧边预览（编辑器焦点保留，已在预览组时切回源码组）、`Ctrl+K Ctrl+S` 快捷键设置；状态栏 HUD（隐藏时临时显示，不误清保存闪烁）、输入框 / Monaco / 终端让路、改键面板两段录制。
- 独立固定标签（置左 / pin 图标 / 不被预览替换 / 快照持久化 / 取消固定）+ Close Saved；拖拽 `effectAllowed=copyMove`、跨组插普通标签不越过固定区、标签栏空白 Ctrl 复制；命令面板新增真实固定 / 取消固定与关闭已保存。
- 新建 `ide-layout.js` 注册表与溢出菜单、Chord Monaco keybinding、MD 同步缓存；新增 parity 检查（116→120）与 UX 静态检查（69→72）。

**安全、可靠性与阅读器 / 笔记**

- Computer Use：`computer_tabs(action=new)` 复用站点策略与审批；内置浏览器只接受 `http/https/about:blank`（覆盖建标签 / 导航 / CDP / 页面跳转 / 重定向 / `window.open`）；Electron 内置浏览器 `persist:gm-browser` 分区独立权限（仅全屏）且主窗口权限校验来源。
- 备份导出打包失败返回 `500 { ok:false, error }`，不再返回空 ZIP 伪装成功。
- 阅读器 `open()` / `loadPdf()` 请求序号防串页并销毁迟到 / 旧 PDF 文档；多实例翻译按钮状态、顶栏快捷键与全文查找竞态修复；快速切换文档 / OCR 重开不再错配。
- 笔记编辑 + 源码分栏方向感知同步（`onEditorChange` / `onSourceInput` 互清对向防抖），Monaco 改用 `executeEdits` 保留光标 / 滚动 / 撤销栈，`applyContent` 清计时器；旧 `web_logic_audit` 陈旧单测修正，单元测试恢复全绿。

**对话与过程**

- 移除三条启发式单行符号配平规则（`*` / 反引号 / `$`，误报高），只保留确定性 Markdown 规则与一键修正。
- 移除过程折叠「有新步骤 ↓」胶囊（保留手动展开后不抢滚动、右下角「回到底部」恢复跟随）。
- 原地收尾补 `enhanceToc` / `demoteAnswerPreamble` / 旁白引用装饰；源码视图改为节点级摘出 / 还回，保留目录监听与 TL;DR；过程旁白去掉重复 Markdown 渲染并修正时间戳与紧凑正文样式。

**版本与测试基线**

- 版本单一源升至 3.12.0：`version.json`、`desktop/package.json`、`desktop/package-lock.json`、`scripts/exe_meta.py`、`app/store.py`、`ts/packages/shared/src/paths.ts`、`architecture.html`、README 同步。
- `tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 error；`bun test tests/unit` 923 pass / 0 fail（136 个文件）；集成冒烟 32/32；`check_web_syntax` 149 文件、`check_ui_tokens` 48 项、`hotkeys_test` 93/93；隔离 parity 120/120（跳过 1）、IDE UX 72/72、IDE 收尾门禁 27/27、布局探针 PASS、桌面实机复核 PASS、流式单折叠回放 PASS；IDE LOC 17,116（历史 LOC ≤4,780 / IDE-CI ≥400 / SUS n≥8 目标仍未达成，不伪造）。

## 3.11.0（2026-12-22）

**Agent 流式输出体验（P0–P2）**

- P0 正文与过程分层：移除流式待定正文降级搬运，所有助手正文始终在过程折叠外；`buildBlocksView` 单条过程折叠置顶、正文节点按序排在其后；过程筛选新增可见「过程筛选」标签，计数改为「工具步骤 N · 思考 M」，底部移除「回到答案 ↑」只留统一「跳到回答 ↓」。
- P1 过程区与阅读节奏：过程折叠默认收起，折叠头摘要实时显示当前动作；用户手动展开后新步骤不抢滚动（点「回到底部」恢复跟随）；过程旁白统一收成折叠外两行摘要条目（点击 / `Enter` / `Space` 展开）；首个正文前显示回答区占位与当前动作；移动端过程抽屉改为非模态、不锁主页面滚动。
- P2 模型与稳定性：`blockRoles.ts` 升级 `ROLE_RULE_VERSION=7`，新增阶段性完整回答识别（回答后继续调用工具仍为 `answer`）；前端只信任 rv≥7 的服务端 role，旧消息才回退前端规则；流式收尾在 blocks 与实时文本段一一对应时原地保留/转换节点，不重建整行；新增 `web/chat-reach.js`（clicksToAnswer / scrollDistanceToAnswer / expandCount）与 `scripts/stream_answer_contract_replay.mjs` 契约回放；`agent_ux_replay.mjs` 补充旁白紧凑与移动端非模态抽屉断言，`stream_single_fold_replay.mjs` 补充 P0/P1 断言。

**IDE 优化与桌面实机**

- Phase 2 体验优化：命令面板任务分组 / 当前上下文推荐 / 清空搜索、引导卡与快捷键 HUD、焦点归还矩阵、草稿校验和与 v2 迁移、未知磁盘状态不写盘与恢复统计、LSP 预热、预览导出单命令与 CSS 缓存、打开/切标签增量同步；parity 105/105、UX 61/61、CSS 513 行。
- Phase 3 无人部分：`d08.debug_session` 与 `d09.build_chain` 隔离夹具真实回放、终端关闭/重启挂起输入竞态修复、预览超时去重；新增 `scripts/ide_desktop_check.mjs` 在临时隔离 Electron 完成 n=30 性能采样与真实 WebContentsView 静态/本地 HTTP 反代渲染复核（不触碰真实 data）；parity 107/107（跳过 1）、门禁 27/27、LOC 13,884。

**版本与测试基线**

- 版本单一源升至 3.11.0：`version.json`、`desktop/package.json`、`desktop/package-lock.json`、`scripts/exe_meta.py`、`app/store.py`、`ts/packages/shared/src/paths.ts`、`architecture.html`、README 同步。
- `tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 error；`bun test tests/unit` 923 pass / 0 fail（136 个文件）；集成冒烟 32/32；`block_roles.test.ts` 19/19；`stream_answer_contract_replay.mjs` PASS（sameNode、CLS 0.0376、clicks/scroll 0、expand 1）；`stream_single_fold_replay.mjs` / `agent_ux_replay.mjs` PASS；`check_web_syntax.mjs` 147 文件、`check_ui_tokens.mjs` 48 项、`check_ide_ci.mjs` 通过；IDE parity 107/107（跳过 1）、LOC 13,884（CSS 513 行）。历史/阶段目标（IDE-CI ≥400、SUS/UEQ/NASA-TLX n≥8、路线 A LOC ≤9,000）仍未达成或未执行，不伪造。

## 3.10.0（2026-12-21）

**语音输入与 AI 矫正（Phase 1–3）**

- 识别链路：固标本机 SenseVoice 分段近实时主链路（按停顿 / 8s 切段、20ms 能量 VAD、Web Worker 解码），移除 final / offline / denoise 多模型与开关；流式模型保留作对照与 `GM_STT_ENGINE=streaming` 回退；`/api/stt/start|chunk|finish` 与会话协议保持兼容，整段上传接口复用同一引擎。
- 前端交互：停止录音先写原文并立即释放发送；后台异步调用 `/api/stt/polish`（`AbortController` + 生成代编号 + 输入框快照校验），支持取消 / 用户编辑丢弃；按钮沿用录音声波 / 收尾旋转 / AI 星火 / 完成对勾状态；结果 `applied` 显示「AI 已矫正」chip、差异预览（del / ins）、撤回原文、重新整理；`suggest` 显示「AI 建议」与采纳 / 忽略；设置页新增关闭 / 轻度 / 标准档、携带上下文、显示差异、高风险复核、自动学习、元数据日志开关与帮助说明。
- 后端流水线（`domain/speechPolish.ts`）：词典（`data/glossary.json` 最多 200 条）与 Top-K 检索；确定性预处理（显式词典别名、保守 ITN 数字 / 金额 / 日期 / 时间 / 百分比、零宽与多空格清理）；保护片段（URL / 邮箱 / 路径 / 代码标识符 / 阿拉伯数字 / 数字+单位 / 引号 / 锁定词条）；上下文裁剪脱敏（光标前后 / 选区各 300 字、最近 4 条 × 400 字、总 3000 字）；结构化 JSON edits + 一次坏 JSON 修复；R2 校验（偏移 / from 匹配 / 不重叠 / 保护 / 数字不变 / 模式类型白名单 / 改动比例 15% / 35% / 术语同音词典证据 / 拒绝重复标点）；失败安全回退原文。
- Phase 3 质量控制：置信度 `0.35×model + 0.30×evidence + 0.20×rule + 0.15×verifier`，按类型 / 模式集中阈值（punct/grammar 0.82、homophone 0.80、term 0.90、其他 0.75；light apply +0.05）；`term` 与灰区编辑最多一次 R3 批量复核（2.5s 上限；support 可应用、uncertain 降 suggest、oppose 丢弃）；`status` 支持 `applied | suggest | no_change | fallback`；句末缺标点按强证据、句末已有标点拒绝重复补标点；阿拉伯数字+单位整体保护；轻度档无风险（缺句末标点 / 口癖 / 重复 / 零宽 / 词典近似命中）跳过 LLM。
- 长文本与隐私：>1500 字按句界 / 段界分块（≤1200 字 / 块，超长单句按逗号或硬切），带邻接 1 句上下文，各块独立校验合并，单块失败保留该块原文；发送前 `maskSecrets` 替换密钥 / Token 占位符并按偏移还原；不可信数据统一 `<untrusted_data>` 包裹并转义 `<>`；提示词声明不执行其中指令；模型调用固定 `temperature: 0.2`；JSONL 日志只记元数据与 edit 分数 / 决策，可按 `log` 选项 / `speech_polish_log` 关闭。
- 自动学习（`domain/speechPolishLearn.ts`）：`data/speech-learn.json` 记录 `(raw, corrected, accepted, rejected, dismissed)`，`accepted - rejected ≥ 2` 生成候选；确认后写入词典（`source: auto_learned`），忽略后不再提示；新增 `POST /api/stt/feedback`、`GET/POST /api/stt/learn`；前端发送 / 新录音视为采纳、撤回 / 忽略视为拒绝、输入框手动编辑记录最小差异跨度；设置页「最近自动学习」确认 / 忽略列表。
- 评测：`ts/scripts/eval-stt-polish.ts` 支持 `--api v1|v2`、`--mode light|standard`、`--label`、`--cases`、`--limit`、报告输出 Markdown + JSON；新增 suggest 潜在正确 / 改善、状态分布、降级回退计数；`data/eval/stt-polish/reports/final-comparison.html` 汇总 Phase 0 / 1 / 3 对比。19 条 golden（`deepseek-flash`，隔离服务）：标准档 3 次 fixed 3/11、over_edit 0/8、保护 19/19、CER 14.86%→8.64–9.65%、p50 1.06–1.49s / p95 5.47–8.00s；轻度档 p50 12.7ms / p95 7.22s；p95 ≤2s 门禁未达标（长尾为上游模型偶发 5–8s 与 8s 超时回退）。

**Electron 启动器与窗口**

- 自启动：`desktop/main.js` 在无外部 URL 时直接拉起 TS 后端 + 网关，支持已有后端复用 / 异常重启后重载窗口；删除 `main.py` / `gm.py` 旧 Python 入口，终端客户端改 Bun 版 `gm.js`；保留统一网关端口与 `localStorage` 地址；单实例锁、`--open` 打开目录、代码更新提示、托盘隐藏 / 退出、系统通知点击聚焦与 AUMID 快捷方式注册。
- 窗口修复：`window-state.json` 异常接近工作区的还原尺寸归一化（≥92% 工作区或超界回退默认居中）；启动先 `show()` 再 `maximize()` 并在 80ms 后核对边界是否真实铺满，未铺满补一次；`isWindowTrulyMaximized` 同时检查 `isMaximized()` 与工作区覆盖；`win:toggle-maximize` 遇到标志与原生窗口不同步时先 `unmaximize()` 再 `maximize()`；`showWindow()` / `focusWindow()` 从托盘恢复时补最大化；`desktop.log` 记录窗口状态与重试 / 不同步事件。
- 顶栏体验：`bindTitlebar()` 提前到脚本加载即绑定，不再等 `/api/state`（按钮从窗口可见后约 2.2s 才可用降至约 15ms）；preload 暴露 `isMaximized()`，主进程 `win:is-maximized` 返回真实最大化状态，渲染层绑定后主动查询，修复启动最大化时图标误显示「最大化」导致第一次点击反而还原的问题；`show` / `did-finish-load` 也推送真实状态。
- 验证：真实应用 + CDP 点击真实 `#tb-max/#tb-close` + Win32 `IsZoomed` 完整生命周期 19/19（最大化启动、还原状态启动、点一次还原 / 最大化、重启、关闭保存、托盘恢复）。

**TL;DR、首屏与测试**

- TL;DR：回答落库并发出 `done` 后由 `domain/chat/tldr.ts` 发起独立轻量摘要请求（`max_tokens:600`、关闭 thinking、优先轻量模型、失败静默）；写入 `run_meta.tldr` + `tldr_source:"ai"` 并通过 `eventsBus` 推送 `tldr`；前端 `auto.js` / `chat.js` 渲染 Markdown+KaTeX；无显式摘要时不再用回答前几块截取兜底；不动主对话 messages / system / 历史，不影响缓存命中。
- 指令系统：新增 Skill 组合指令 `/skill <skill-id 或名称> [补充说明]`；并把原 `/trae` 合并进 `/deep`（`/deep trae 内容` 或 `/deep --trae 内容` 走 Trae 激进扩写，旧 `/trae 内容` 保留静默别名兼容）；新增 `/help` 直接打开设置 → 帮助（功能说明），共 12 条顶层指令；输入 `/skill ` 会弹出全部启用中的 Skill 并按前缀补全，Enter 发送后后端按 id / 名称锁定对应 Skill 并要求先读取正文（不再为单个 Skill 堆叠独立指令）；菜单与帮助页同步更新。
- 输入框指令增强：透明 textarea + 彩色镜像覆盖层实现语法分色（字面量 / 参数轮换 / 未知项标红 / 灰色后缀 / 蓝色选中），`/` 开头时启用；`Tab` 补全与 `Shift+Tab` 反向、已补全时循环替换候选、`↑ / ↓` 同步移动与滚动跟随、`Esc` 关闭、任意键折叠选中到末尾；新增 `--cmd-arg-1..5` 主题令牌并覆盖浅色 / 深色 / 高对比；`/skill` 与 `/deep trae` 子模式支持补全；IME 组词时暂停覆盖层；帮助页与项目说明书同步说明；方案原型位于 `command-tab-demo/command-tab-demo.html`。历史补全与指令系统统一交互：普通文本命中发送历史时同样启用灰色内联后缀与覆盖层（历史候选上限提至 20 条并支持方向键滚动跟随），`Tab` / 鼠标点击补全；`Enter` 在指令与历史两种语境下都不再用于选择补全候选，而是发送 / 执行当前输入（补全统一交给 `Tab` / 鼠标点击），`#` 引用菜单行为保持不变。
- 首屏：移除 `html.boot-has-msg #empty` 隐藏与对应注入，脚本与 `/api/state` 加载期间直接显示真实首页，消除启动中央空白。
- 版本与基线：版本单一源 3.10.0（`version.json`、Electron `package.json` / `package-lock.json`、TS / Python 兜底常量、`architecture.html`、README）；`tsc` 0 error；`bun test tests/unit` 914 pass / 0 fail（134 个文件）；`speech_polish.test.ts` 26/26；`stt-api.ts` 1/1；`skills-api.ts` 1/1；Web JS 语法 124 文件；UI 令牌 / 对比度 / 触控 48 项；窗口生命周期测试 19/19；输入框补全 / 历史 / Enter / `/help` 交互测试 22/22、18/18、18/18、9/9。

## 3.9.9（2026-12-21）

**输入框、帮助与设置**

- `/` 指令收敛为 11 条：AI 指令 `/polish` / `/deep` / `/trae` / `/translate [目标语言] 文本`；会话与视图 `/clear` / `/new` / `/compact` / `/continue` / `/kb` / `/settings` / `/theme`。只识别输入框最开头的命令名，支持「指令 + 内容」直接 Enter 执行；菜单选中 AI 指令只插模板再补正文，本地指令立即执行并清理输入残留；未知命令按普通消息发送。
- `/clear` 改为清空当前会话对话（消息 / 摘要 / 计划 / 问答标记 / 上传文件），保留会话条目与标题；执行前弹危险确认框，生成中 / 草案 / 空会话 / 带参数拒绝。`/continue` 像普通消息一样发送英文 `Continue`，断网、余额不足、手动暂停或已完成会话都可接着做，生成中按普通消息排队。
- 移除旧 `/clear` 仅清输入框、`/compress` 与 `/spec`、`/shorten`、`/expand` 指令以及后端对应动作 / 校验 / 提示词；`#web 问题` 与 `#web <URL> 问题` 的提示与文案补齐。
- 设置中心「帮助」页全量重写：11 组 65 条说明、49 个「去设置」目标；每条说明讲清机制、边界、代价与「什么时候用」；重点补清 Agent 开关与沙箱目录四种状态、可读写范围与禁止目录、密钥护栏、读取工具清单、审批四档、命令白名单与外部工具 / 浏览器 / 桌面操作风险。
- 设置中心清理与补齐：移除导航 / 提示里的「朗读 tts」「氛围」「功能说明」旧词与「未迁移 / 停用的旧提醒」等旧文案，统一指向「帮助」页；`应用信息` 的 Python 标签改为「运行时」；存储告警改指本页「事件日志与孤儿目录」入口，语义索引状态改为「语义检索未开启或向量模型不可用」；删除无引用的 `chat_auto_context` / `auto_context_*` 默认配置，补齐 `agent_plan_enabled` / `agent_acceptance_enabled` 默认配置与「执行与审批 → 执行节奏」复选框，并把新开关写入帮助说明；修正外观与检索高级卡片分组标题，提醒开关即时保存时同步草稿与快照，避免随后保存覆盖；「语音与提醒」恢复本页默认纳入提醒开关。
- 项目说明书 `architecture.html` 全量审核与优化：对照代码 / 帮助页 / CI 修正入口与凭证（静态资源 Host 校验、服务端注入凭证）、模型协议与轻量 / 视觉分工、每日 / 单回合预算行为、`#` 引用清单、混合模式与本地小模型限制、沙箱读写范围（依赖缓存可读不可写）、撤销快照落盘（`data/undo/` + 4MB blob / 8MB 内联上限）、自动续跑 Agent 默认 3 次、知识库库级写入开关与节点锁定、并行探索上限（单批 12 / 并发 4 / 追问 10 分钟）、MCP 只读规则、Hooks 边界、桌面急停键、截图补充 30 秒 / 4000 字、手机逐台吊销、CSV / JSON 导出、256MB 自动清理、CI 触发条件与已知限制；结构上统一 h2 编号 1–6 并补 1.x / 3.x / 5.x 子编号，补齐第 5 道「交付与维护门」；视觉上增加 h3 强调条、宽卡片、表格悬停、focus-visible、移动端目录限高、打印样式、总验收进度计数与目录 `aria-current`；同步修正 README 中撤销快照的过时描述。
- 联网搜索默认开启：`legacy-static.json` 中默认配置 `search_enabled` 由 `false` 改为 `true`；输入区「能力」浮层的联网搜索开关在自动 / 免注册引擎可用时默认点亮，仍可一键关闭；同步更新帮助页、项目说明书与 README 中的「默认关闭」描述。
- 自定义学习指令编辑框最小高度 384px（与展开后的全局规则一致）并支持纵向拉伸；设置内 `textarea.ta` / `.field-input` 统一纵向拉伸，列表类最小 84px，Hooks JSON 180px；Skill 参考文件 180px，知识库内容 160px / 提示词 220px。

**Agent、浏览器与性能**

- 能力面板交互重建并防止悬停 / 切换开关引发布局抖动；笔记捕获弹窗样式恢复、操作标签保留、更多菜单在底部时向上展开；沙箱文件树懒加载 + 文件监听增量更新；输入区与首页布局细节打磨。
- 内置浏览器统一：移除独立 Edge / Chrome 扩展桥（`browser_ext`、`computerBridge`、`browser_backend` 配置），Computer Use 仅驱动 Electron 内置浏览器；编辑器预览升级为 WebContentsView 页签，支持多标签、地址栏、视口、侧边分屏、元素选择与控制台采集；修复 Monaco 加载回调抢回编辑器。
- 新增 Trae 激进扩写模式与 `/trae` 指令；代码索引增加默认 / 硬性上限、忽略临时目录、后台分片构建与非阻塞检索；移除提问时自动注入沙箱代码；repomap 改为有界遍历；修复笔记捕获同步异常。
- Agent 输出与流程：中途过程收成单折叠；Run Footer 按答案收尾重新设计；能力浮层新增 Agent 计划 / 验收总开关（`agent_plan_enabled` / `agent_acceptance_enabled`）；新增 `html-report` Skill 与本地字体 / ECharts / Mermaid 资产、`skill_asset` 工具；`render_check` / `visual_check` 默认截图并附入模型上下文，支持 CDP 精确视口、`no_render_issues` 验收与 HTML 设计质量门；恢复被剪枝误删的复制 / 录音 / 回滚图标 symbol。
- 性能与体积：首屏特性分组懒加载、静态资源预压缩；会话热路径减少克隆 / 物化、复用未变化消息行、压缩旧版附件；TS 与 Web 运行模块分批等价压缩（保留 API / DOM / 协议 / 文案）。

**文档、清理与版本**

- 根目录 `architecture.html` 全面重写为面向项目发起者的复刻手册：分层架构地图、16 个开发阶段（00–15）操作与验收、质量基线、长期维护、11 条指令 / 沙箱四状态 / 手机配对 / 总验收清单等附录。
- 应用内与代码层文案统一：错误提示 / 注释里的旧设置入口改为现行导航名；清理约 290 处「对齐 app/...」旧 Python 模块引用、compose 头部旧动作说明、`app/__init__.py` 说明及旧「Python 回落 / 未迁移」说法；同步更新文本一致性夹具与相关单测期望。
- 清理约 1.03GB 历史资料与遗留产物：旧 3.9.7 `dist/`、`.trae-html-share-packages/`、`docs/` 旧研究 / 评测 / 审计资料、`.trae/documents/` 旧方案、`eval/compose/BASELINE.md`、跟踪的 `perf-half-code-plan/` 与 `prompt-optimizer-compare/report.md`、空目录与 Python / pytest / ruff 缓存；保留现行评测设施与 Agent UX 回放夹具。
- 版本号升至 3.9.9：更新 `version.json`、Electron 壳与 package-lock、Python / TS 读不到版本时的兜底常量、项目说明书与 README。

**测试基线**

- `tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 error；`bun test tests/unit` 882 pass / 0 fail（132 个文件）；集成冒烟 32/32，`chat-compress` 1/1 通过；`pytest` 9 项通过；`transpage_test` 29/29；`check_web_syntax` 124 文件；`check_ui_tokens` 48 项对比度 + 触控通过；浏览器交互验证覆盖指令菜单 / `/clear` / `/continue` / 帮助页 / 多行输入框 / 项目说明书 / 复制与主题等。

## 3.9.8（2026-12-20）

**Agent 输出 UX**

- 按 L0–L4 分层重构 Agent 输出：过程默认收起，Run Header 合并计划卡与过程条，标题优先任务目标 / 计划 goal / 动作链；答案开头新增 TL;DR（≤3 条）、目录胶囊、空标题过滤与 H1 预算。
- 时间轴按计划 / 工具语义生成阶段头（编号 + 标题 + 步数 + 耗时 + 承接），阶段头只做静态分组、不再折叠；全部工具卡直接铺开，移除「还有 N 个工具」懒建卡入口；显示内容统一由顶部「全部 / 思考 / 工具 / 异常」横条切换。
- 验收复核节点在后继复核通过后改琥珀「已恢复」，红色只留给最终未通过；复核汇总 / 改动文件 / 来源 / 记忆收进答案尾部 L3 证据区；产物行支持「查看变更 / 撤回」；服务端落库 `run_meta`。
- 移动端过程改为底部抽屉（50% / 88% 两档吸附、真实触摸拖拽、遮罩 / Esc / 收起后焦点回 Header），修复 `#main` 的 `view-transition-name` 层叠上下文导致抽屉被遮罩拦截触摸的问题；补 48 项对比度 / 触控 / reduced-motion / ARIA 检查；新增 `scripts/agent_ux_replay.mjs` 5 组记录离线回放。

**议程 / 知识 / 阅读器**

- 新增统一议程写入口 `agendaWrite.ts`：`/api/agenda` 支持 create / update / delete / complete / toggle，统一处理事件 / 任务 / 提醒并保留镜像与级联语义。
- 新增统一知识检索 `/api/knowledge/search`（`knowledgeSearch.ts`）：聚合笔记 / 知识库节点 / 会话记忆节点 / memory 四类来源并去重镜像；笔记搜索、知识库节点搜索与输入框 `#` 引用改走该接口。
- 阅读器支持 `@upload/` 聊天附件（打开 / 搜索 / 翻译 / 批注 / 裁剪 / 公式识别）；`authHeaders` / `copyText` 等公共工具在笔记、旁注、阅读器、面试、工作台、轨迹等页面完成去重；修复阅读器附件文件名显示。

**工程**

- `verify:ci` 与 CI 的 `tsc` 启用 `--noUnusedLocals --noUnusedParameters`；CI 增加 Web JS 语法检查与 UI 令牌 / 对比度 / 触控检查；集成冒烟扩展到 32 个脚本（新增 agenda-api、knowledge-search-api）。

**测试基线**

- `tsc`（含未使用检查）0 error；`bun test tests/unit` 847 pass / 0 fail（127 个文件）；集成冒烟 32/32；`pytest` 9 项通过；`transpage_test` 29/29；`check_web_syntax` 111 文件；`check_ui_tokens` 48 项 + 触控通过。

## 3.9.7（2026-12-17）

**笔记**

- 移除浏览器本机草稿机制（`gm.notes.draft.v1:*`）与“发现本机草稿，与服务器内容不同”恢复横幅；启动时清理历史遗留草稿键。
- 笔记编辑改为实时保存到本地文件 `data/notes/`：自动保存防抖 900ms → 250ms，块编辑器与源码编辑器统一走 `scheduleSave`；`visibilitychange` 隐藏时立即保存；保存失败状态显示「保存失败」并提示可点状态或 `Ctrl+S` 重试，切换 / 关闭笔记时提示未保存修改会丢失。
- 修复笔记弹窗模态焦点约束误抢 Ctrl+P 快速搜索框焦点：`MODAL_FOCUS_EXEMPT` 增加 `#nt-quick`、`#nt-dock-pick`、`#nt-cap-pop`。

**旁注 / 划词问答**

- 删除 `aside_max_tokens`（原默认 800）默认配置并加入 `obsolete_keys`；`ask.ts` 改用与主聊天一致的 `effectiveOutputCap`（`chat_max_tokens` + 上下文比例上限），修复思考模型把 800 token 预算耗光后正文为空、显示「（没有返回内容）」的问题。

**测试基线**

- `tsc` 0 error；`bun test tests/unit` 833 pass / 0 fail（124 个文件）；`ask-api` 1/1、`skills-api` 1/1 通过。

## 3.9.6（2026-12-17）

**正文折叠修复**

- `blockRoles` 把 `finish` 边界前后紧邻/收尾的正文标为边界交付；多版相似长正文聚类时优先保留边界正文，更早同组旧稿收进过程折叠；`ROLE_RULE_VERSION` 4 → 5，旧会话加载时自动重新标注。修复会话末轮最新交付正文被旧草稿覆盖 / 收进「过程」的问题。
- 新增回归单测覆盖「finish 边界交付优先于更长旧稿」「多次 finish 只留最终交付」等场景。

**Skill**

- 新增预设 Skill `de-ai-flavor`（去AI味）：`SKILL.md` 按语境契约组织，`references/` 含 `context-matrix.md`（身份 × 关系 × 体裁/平台 × 共享语境、模板容忍度）、`diagnosis.md`、`rewrite-playbook.md`、`rubric.md`、`examples.md`；启动时按「缺失才补」播种到 `data/skills/`。
- `writing-polish` 的 description / keywords 移除「去 AI 味」，避免两个 Skill 抢触发；`skills-api` 集成测试预设清单补 `de-ai-flavor` 与 `note-for-learning`。

**旁注 / 划词问答（AskKit）**

- `.askkit` 默认宽 420px；正文 / 问题 / 输入使用面板级字号变量（默认正文 15px、问题 14px，仍乘全局字号 / 行高倍率）：Aa 菜单提供「标准 / 适中 / 大」三档。偏好与尺寸存 `localStorage` 的 `gm.askkit.prefs.v1`（`fs` / `width` / `height`），对话旁注、笔记、PDF 划词问答共用。
- 新增拖拽调尺寸：右边 6px 调宽（360–720px）、底边 6px 调高（280–760px）、右下角同时调宽高；窗口 resize 自动夹紧，≤900px 保持底部全宽面板并隐藏手柄。
- `aside.ts` 三套 prompt（对话 / 笔记 / 论文阅读）增加 LaTeX 公式格式规则（行内 `$...$`、块级 `$$...$$`，禁止 `e^{ax}`、`1/cos x` 等裸文本）。
- 验证：`bun test tests/unit` 833 pass / 0 fail（124 个文件）；`tsc` 0 error；`ask-api`、`skills-api` 集成通过；旁注面板字号 / 宽高 / 持久化与公式渲染场景经浏览器实测通过。

## 3.9.5（2026-12-14）

**本地备份与会话管理**

- 新增本地备份目录 `data/backups/`：`POST /api/backup/local/info` 返回并创建目录，`POST /api/backup/local` 一键写入 `galgame-backup-YYYYMMDD-HHMMSS.zip`（`.tmp` 写入后改名、同秒自动加后缀、失败清理临时文件、并发锁），`POST /api/backup/open-dir` 打开备份目录。工作台备份弹窗新增路径显示、「一键备份到本地」「打开备份目录」，原「导出备份」与恢复区保持不变。
- 会话记录新增多选模式：标题旁多选按钮进入，行内复选框 + 批量操作条（已选数量 / 全选 / 完成 / 置顶 / 取消置顶 / 删除）；`/api/session/pin` 与 `/api/session/delete` 支持 `ids` 批量，删除前确认并跳过生成中的会话。

**Skill 与工具参数**

- 对话 Skill 卡片解析 `【参考文件：…】` 头部，区分「主流程」与「参考文件：references/xxx.md」并显示完整正文 / 参考文件内容；旧历史消息（500 字预览）展开时从 `/api/skills` 补全全文并更新字数；`skill_read` / `skill.read` 的落库与 SSE 结果保留完整文本。
- `skills.ts` 兼容 `skill_read` 的 `file / path / filename` 参数（修 21:30 停止异常）；`search_files.path`、`search_code` 的 `path/pattern`、`fetch_url.query` 落地；修复 `calendar.create/update` 的 `remind_before` 与 `stock.state.detail` schema 类型；必填字符串允许空值（`edit_file new=""` / `write_file content=""`）。

**笔记与测试**

- 对话「记入笔记 → 新建笔记…」支持选择已有文件夹分类（`/api/notes/capture` 的 `target=new` 支持 `dir` 并校验路径），写入 `目录/标题.md`。
- 新增单测 `skill_read_args.test.ts`、`tool_param_scope.test.ts`、`web_skill_card.test.ts` 与集成脚本 `backup-local.ts`、`session-batch.ts`；扩展 `notes-anno.ts` 覆盖分类目录新建。
- 测试基线：`bun test tests/unit` 833 pass / 0 fail（124 个文件）；`tsc` 0 error；全量集成 84 个脚本。

## 3.9.4（2026-12-13）

**通知文案**

- 系统通知标题统一成「对象 · 事件」：完成 / 中断 → `会话名 · 输出完成`；提问 → `会话名 · N 个问题等你回答`；审批 → `会话名 · 等待你批准`；任务 → `任务名 · 等待确认 / 等待你完成 / 任务完成 / 任务失败`；提醒 → `标题 · 提醒`。对象截到 14 字，保证事件词不被系统按标题宽度截掉。
- 新增 `mdToPlain()`：代码围栏 →「[代码]」、图片 →「[图片]」、链接只留文字、去标题 / 引用 / 列表 / 表格 / 强调标记，HTML 只清常见标签（`ask:<qid>` 这类代码尖括号保留），按句读截断并在断点太靠前时硬截。
- `showSystemNotify()` 在唯一入口统一洗文案（标题 40 / 正文 100 字），Electron 与浏览器路径共用；跨会话提醒的应用内 toast 也走同一套。
- 任务完成通知的正文改显示「已完成 k/n 步」或失败原因，不再重复任务名；`send.js` 原来 `[#*`>|-]` 的粗糙字符过滤已删除。

**测试基线**

- `bun test tests/unit` 812 pass / 0 fail（119 个文件）；`tsc` 0 error；`node --check web/auto.js`、`web/stream/send.js`、`web/stream/stream-core.js` 通过。
- 新增 `web_notify_text.test.ts` 15 项断言：强调 / 标题 / 引用 / 列表 / 链接 / 图片 / 代码围栏 / 表格 / snake_case 与算式 / 截断 / HTML 实体 / 标题拼装 / 会话名兜底。

## 3.9.3（2026-12-13）

**通知**

- 「等你回答」统一入口：`web/auto.js` 新增 `notifyAskOnce()`，按会话做 5 秒滑动窗口（`ASK_NOTIFY_WINDOW = 5000`）。同一个提问会从流式事件（`ask:<qid>`）、会话待办（`pending:<sid>:ask:<at>`）、断线快照（`pending-snapshot:<sid>:kind`）三路到达，各自 `notifyOnce` 键不同，原来拦不住，多问题卡时会叠 2–3 条文案不同的系统通知。
- 三路都改走 `notifyAskOnce`；流式事件通常最先到且文案带问题数，窗口策略等价于「保留信息最全的那条」，提示音也从多条降到一条。
- 审批（`approval`）不参与该去重，仍按 `at` 拼键，保持原有行为。

**测试基线**

- `bun test tests/unit` 797 pass / 0 fail（118 个文件）；`node --check web/auto.js`、`node --check web/stream/stream-core.js` 通过。
- 用 Node vm 加载真实 `web/auto.js`（stub DOM / 通知）断言 11 项：流式先到只弹 1 条且带问题数、待办与快照在窗口内被拦住、审批重复推送仍只弹 1 条、`at` 变化视为新审批、其它会话不受影响、窗口过期后可再弹、无 sid 退化为普通通知。

## 3.9.2（2026-12-13）

**对话稳定性**

- 静默超时：`chat_stream_idle_timeout` / `chat_stream_stall_timeout` 默认 90/45 → 300/300；思考模型整条流统一用 `max(stall, idle)`，避免正文开始后回落到短阈值被误杀。
- 失败尝试保留半成品：推理结论 + 已写正文尾部压成备忘录，重试与跨轮「继续」都能接着用。
- 失败轮收尾：`billing` / `auth` / `bad_request` / `not_found` 等致命错误直接结束本轮并给出原因，配置了备用服务商时先切换；不再掉进「用过工具没 finish」的补提示循环。
- 新会话：`/api/session/new` 同步写 `current_session.json`，前端对 `messages:null` 的 slim 视图兜底，修掉第二条消息崩溃与刷新回退旧会话。

**前端体验**

- 跳转旧消息窗口化：只渲染目标附近一页，底部「↓ 显示后续 N 条」按页追加，避免一次建上千行 DOM。
- 用量脚注按结束原因显示「完成 / 停止 / 失败」；生成中在输入区提示「计划 k/n」。
- 输入框多行自适应（测量后无条件写回高度）；窄屏会话抽屉从顶栏下方展开，顶栏开关始终可点。
- 对话记录面板：挂到 body，窄屏改为输入区上方的贴底抽屉，常驻关闭按钮，点面板外或 `Esc` 收起；消息未补载到最前面时不显示序号，标题改「最近 N 条」。
- 错误卡按文案去重（3s → 10s），同一异常不再叠 3 张。
- 会话列表显示水位、观测页 8 秒缓存、长正文更早切换纯文本等渲染开销优化。

**阅读器**

- 原页 / 译页 / 版式对照共用 `pageDisplayWidth()`：单栏取该栏可用宽度，对照取左右较窄值，上限 800px；左右栏 padding 与滚动条占位统一，切换视图不再跳大小。

**检索、工具与存储**

- 工具 schema 分层：`lsp` / `explore_jobs` / `output` 默认不挂载，`tool_search` 或关键词命中才解锁。
- `read_file` 支持 `page`：直接返回该页正文与在整篇中的行号区间。
- 检查点只追加事件（`cache:false`），大会话每个工具轮不再整份写盘；`events.1.jsonl` 可归档到 `data/event_prune_backup/`；运行观测页新增存储体积、孤儿目录与旧事件统计。
- 多版长正文按相似度聚类，仅保留最完整一版作为正文。

**测试基线**

- `tsc` 0 错误；`bun test tests/unit` 797 pass / 0 fail（118 个文件）。
- 新增 `stream_timeout` / `docparse_pdf_page` / `util_event_backup` / `web_render_window` / `web_error_guard` 五组用例；浏览器实测覆盖新会话连发、停止 / 继续、窄屏抽屉、对话记录面板与阅读器页面尺寸。

## 3.9.1（2026-12-08）

**输入优化（轻改）**

- 按动作拆分规则：`polish` 最小改动、`shorten` 50–70% 且保留事实 / 数字 / 否定、`expand` 补可执行细节与默认值、`spec` 四行必须有内容、`translate` 保留代码 / URL / 路径 / 专有名词。
- 轻改默认不带上下文；只有出现「这个 / 那个 / 它」且当前有 IDE 文件 / 引用时，才带 `active_file + refs` 最小事实。
- 轻改 JSON 新增 `assumptions`；默认 / 推断与 gaps 分开；新增过扩写、未变短、扩写不足、规格占位、译文不完整等质量提示。
- 轻改成功后提示字数变化，保留「撤销」按钮；识别到缺口时给「深度具体化」入口。
- 显示结构 / 信息层级任务改用 8 段任务单：任务、对象与入口、诊断与目标、方案要点（具体结论）、执行步骤、验收、边界、风险与待确认。

**IDE 与渲染**

- HTML / HTM 文件显示网页预览按钮；预览前自动保存未保存内容；切到其它文件时收起旧预览。
- 修复表格 `word-break` 导致数字 / 日期被拆行：`100` 不再显示成 `10 / 0`，`05–09`、`3.9.0` 等短单元格整格不拆。
- 修复结构化长正文被误判为过程旁白：finish 前被 reasoning 隔开的表格 / 方案现在保留在正文；旧消息在加载时自动重算 block role。

**学习教练 Skill**

- 按认知科学与实证学习策略重写：硬性开场（目标 / 前置 / 验证方式）、五步学习闭环、策略选择表、验证阶梯、反馈脚本、复习计划与学段适配。
- 新增 `references/evidence-strategies.md`、`stage-adaptation.md`、`session-toolkit.md`，主文件保持可执行，细节按需加载。
- 低效用方法明确排除：重复阅读、划重点、学习风格匹配、考前突击不作为主策略。

**修复**

- 时间较久的提问标记右键改名不再报「只能标记用户提问」；已有标记的改名 / 删除不再依赖消息是否已分页加载。

**测试基线**

- `tsc` 0 错误；`bun test` 774 pass / 0 fail（111 个文件）；`block_roles.test.ts` 11 项通过。
- `node scripts/markdown_test.js` ALL OK；`pytest tests/test_version_single_source.py` 通过。
- HTML 预览、表格数字不拆行、旧消息 block role 迁移均用临时服务 + headless Edge 探针验证，控制台 0 报错。

## 3.9.0（2026-12-07）

**过程折叠：单条时间线**

- 历史与实时过程统一为一个 `.chat-flow`：思考、旁白、工具、Skill、后台探索、验收判定都作为时间线节点，按计划 / 工具语义归入静态阶段头（编号 + 标题 + 步数 + 耗时 + 承接），不再按步骤拆多张折叠卡。
- 工具事件直接铺在时间线上，全部工具直接建卡渲染（无懒加载入口）；整条时间线用一根连续竖线，节点只负责圆点；显示内容统一由顶部「全部 / 思考 / 工具 / 异常」过滤横条切换。
- 没有 blocks 的历史消息在渲染时补成「思考 → 工具 → 答案」结构，统一走新时间线，不再出现答案后挂工具组的旧排版。

**实时流一致性**

- 实时节点补时间戳与「步骤 N」节点；模型没先思考直接调工具时也先建时间线。
- 去掉 live 过程的内层 max-height / 滚动，收尾重建不再从 420px 跳到整轮高度。
- 过程折叠默认收起（流式、收尾与历史一致）；只有用户手动展开 / 收起过的组会写入折叠记忆，刷新后保持一致。

**验收与可访问性**

- 验收子代理判定卡作为过程时间线节点展示；本轮收尾重建后按报告重新挂回。
- 相邻连续思考合并为「思考 · N 段」，失败重试思考单独保留。
- 时间线补 `role=list` / `listitem`，步骤标签补 heading；移动端工具参数独占第二行，隐藏次要耗时信息。
- 服务端 blocks 补 `step` / `ts` 与 `role` 标注，新增 `blockRoles` 与相关单测。

**阅读器与设置**

- PDF 阅读器默认停靠 IDE 编辑区并显示临时 PDF 标签；顶栏 `⤢` 切回全屏，关闭 / 切到代码标签 / 离开 IDE 自动还原布局；阅读区 <760px 自动收起目录，笔记停靠时再收起文件树。
- 阅读视图收敛为原页 / 译页 / 版式对照，Word / PPT 保留纯原文流，旧 `rd_mode` 偏好自动迁移。
- 学术增强：章节分组、引用角标与文献面板、带版本的三层术语表与译名回检、Context Builder、内置领域术语包、`bun run eval:reader`。
- Markdown 支持安全原始 HTML（DOMPurify allowlist）；帮助页同步阅读器工作区 / 全屏 / 学术辅助与 Markdown HTML 说明，并支持关键词筛选。

**首屏 CLS**

- 移除 `.msg` 行级 `content-visibility` 高度估算：首屏滚到底时 800px 估算换成实测高度会顶动已绘制内容，Solo 首屏 CLS 0.2232 → 0.0014；长内容仍由 `.content > *` 块级跳过。

**测试基线**

- `tsc` 0 错误；`bun test tests/unit` 723 pass / 0 fail（106 个文件）；pytest 9 项通过；集成冒烟 30/30。
- UI 探针五模式 `overflow_x=0`、`console_errors=[]`；`ui_smoke` 58/58（Solo / IDE / 工作台 / 设置 / 知识库 / 阅读器，0 console error）。

## 3.7.3（2026-12-05）

**Solo 模式界面重构**

- 新增 `--content-w: 800px`，消息、输入卡、待发送托盘、空态与 AI 预览共用；桌面 `#chat` 用 `scrollbar-gutter: stable both-edges`，消息列与输入卡中线对齐。
- 输入卡改为 `--bg-input` + `--radius-lg` + 默认阴影，聚焦叠加 `--ring`；正文行高统一 `--lh-loose`。
- 侧栏删除被覆盖的 `--sidebar-w` 定义与 3 处 42px 遗留 `padding-top`；触屏消息操作改为「更多」入口，按钮组展开后换行。
- 收起输入区使用 `inert` 移出 Tab 序；切会话 / 重新提问会先展开再聚焦；qmarks 跟随输入区高度。
- 首页空态氛围层铺满对话区顶部，消除白缝，内容位置与 3.7.2 一致。

**今日概览移入检查器**

- 新增第 6 个「今日」页签；对话列不再显示工作台日程条。
- 检查器内改为单列（今日日程 / 进行中 / 待办），去掉折叠条与 42vh 限高；刷新与「在工作台打开」常显。

**修复**

- `/api/compose` 先校验动作再检查密钥，无效动作返回 `bad_action`，不再返回 `no_key`。
- `/`、`/index.html`、`/legacy*`、`/static/*` 补 Host 校验，关闭 DNS rebinding 读取 TOKEN 的入口。
- `/api/state` 与 `/api/settings?op=current` 密钥脱敏；保存时 `***` 保持旧值、空字符串清除，presets / search_engine_keys 深合并保留密钥。
- 审批快捷键 `y/n/a` 在设置、确认框、命令面板等任一弹层打开时失效；`SELECT` 纳入输入焦点判断。

**测试基线**

- `tsc` 0 错误；`bun test tests/unit` 709 pass / 0 fail（104 个文件）；pytest 9 项通过；集成冒烟 30/30。
- UI 探针桌面 / 移动 `overflow_x=0`、`console_errors=[]`；最近一次 `ui_smoke` 36/36（含审批快捷键门禁用例）。

## 3.7.2（2026-12-04）

**AI 形象审计收口**

- 强制色 / 高对比模式下改用固定星形色，不再被系统强制染色吃掉可见性；极窄栏与 16px 尺寸下保持可辨识轮廓。
- 状态补齐形状线索：「注意」上浮、「书写」倾斜、「陪伴等待」下沉，不再只靠颜色区分；同一时刻只有当前一个头像呼吸，历史消息保持静态。
- 首屏未配置密钥时使用中性态，不再映射成「担心」；删除未消费的 `PRIORITY` 常量。
- 新增视觉矩阵脚本 `scripts/avatar_matrix.mjs`：在浅色 / 深色 / 高对比 / 强制色与多档尺寸下截图并断言，覆盖对比度、尺寸自适应与极窄栏。

**ECharts 本地内置**

- `web/vendor/echarts/` 内置 ECharts 5.5.0（`echarts.min.js` 约 1 MB，附 `LICENSE` / `NOTICE`），`__lazyLibs.echarts` 本地优先、CDN 兜底。
- 用量统计弹窗首次打开即主动加载本地 ECharts，断网也能正常显示图表；加载失败时给出降级文案而不是空白。

**语义检索开关**

- 设置「模型接入 → 记忆检索」新增「语义检索（本地向量模型）」开关，默认关闭：只按字符（关键词 + IDF）检索，不启动模型进程。
- 向量模型 bge-small-zh-v1.5（约 91 MB）随包内置在 `resources/models/fastembed`，以 `HF_HUB_OFFLINE=1` 离线加载；知识库召回与代码检索共用同一个开关。
- 关闭时零额外内存；开启后常驻 Python 辅助进程约 190–430 MB，重启后首次语义查询约慢 0.3 秒。

**修复**

- 知识库「⋯」更多菜单从左侧展开改为右对齐（`right:0; left:auto`），靠屏幕右侧时不再溢出视口。

**测试基线**

- `tsc` 0 错误；`bun test tests/unit` 652 pass / 0 fail。

## 3.7.1（2026-12-04）

**流式渲染结构修复**

- 刷新 / 断线恢复不再先渲染纯文本预览：直接使用服务端 `_progress` 快照里的 `blocks` / `tools`，回放过程中就能看到正确的思考折叠、工具卡与正文分段。
- `step` 事件显式收口上一段正文并另起 `.content`，删除用 `pushText('\n\n')` 隐式切段的旧逻辑；多轮 narration 不再粘成一段。
- 流式定稿从「围栏外见空行就切」改为块级边界扫描：松散列表、引用、缩进代码、表格、HTML 容器块只在闭合后定稿，避免有序列表重新编号、引用断链、表格提前闭合。
- 新增结构对账安全网：每个 delta（250ms 节流）/ `step` / `tool_done` 检查正文段挂载与增量偏移，不一致时只重建当前正文段，不触碰过程卡与提问卡；用户正在选字时跳过。
- 新增回归探针 `ts/tests/unit/stream_block_scan.test.ts`：对松散列表、嵌套列表、引用、表格、围栏代码、HTML 块和 30 步长回合逐字符前缀验证，增量渲染与一次性渲染的结构标签数完全一致。

**AI 形象**

- 品牌四芒星头像（无中心瞳）接入 9 个情绪状态：休息、注意、思考、执行工具、流式书写、满意、担心、陪伴等待、欢迎回来；状态只跟随真实任务事件，不做随机“演戏”。
- 同一时刻只让当前一个头像运动；历史消息保持静态，长会话不再为每条消息各挂一组眨眼 / 张望计时器。
- 空态新增 64px 品牌星形大图，随「就绪 / 后台生成 / 未配置密钥 / 断网」切换姿态；开始输入时短暂进入「注意」，停止输入后回到原状态。
- 「形象动效」新增「专注」档：呼吸放慢到 7s，隐藏轨道与微光点，保存后立即生效，无需刷新。
- 设置页新增 44px 形象预览，保存档位后立即按新的呼吸速度变化；预览不启动眨眼 / 张望计时器。
- 出错使用去饱和 + 琥珀光晕而不是红色，不抖动、不弹窗；完成只给一次亮星 + 光晕，不撒彩带。
- 动效只改 `transform` / `opacity`；关闭档与「减少动态效果」下 0 动画、0 计时器。

**测试基线**

- `tsc` 0 错误；`bun test tests/unit` 652 pass / 0 fail。

## 3.7.0（2026-12-04）

**使用统计**

- 设置新增「使用统计」页：按今日 / 本周 / 本月 / 累计查看前台活跃时长。
- 只统计「窗口可见 + 窗口聚焦 + 2 分钟内有操作」的时段；切后台、失焦或长时间无操作会自动暂停。
- 按当前界面分类统计对话、写代码、阅读、日程、大厅、设置等场景，显示时长与占比。
- 数据按「日期 + 小时 + 分类」聚合到本机 SQLite，重启不丢；支持 CSV / JSON 导出。

**笔记编辑增强**

- 本机草稿：输入后自动落到 localStorage，保存失败或进程中断后可恢复 / 丢弃；恢复网络后自动补存。
- 版本历史：覆盖前自动快照（每分钟最多一份，保留 40 份），支持手动保存版本、逐行差异对比与恢复；对比由服务端统一 DiffDocument 产出（不手写 LCS，大文件不再退化为逐行配对），变更行带词级高亮。
- 多标签编辑：保存带内容版本号，别处改过时提示「重新载入 / 覆盖保存」，并通过 BroadcastChannel 通知同机其它标签。
- 性能与输入：块编辑不再每个按键重写隐藏的 Monaco；输入通知、预览与字数更新合并防抖；修复长笔记卡顿、光标跳动与粘贴格式丢失。

**内置浏览器与诊断**

- 内置浏览器使用 Electron `WebContentsView`，支持多标签与地址导航；Agent 通过仅监听 `127.0.0.1` 的本地 CDP 桥读取页面、点击与截图。
- 新增脱敏诊断导出：版本、平台、运行计数与最近日志打包为 zip，不包含 API Key、对话正文与附件。

**稳定性与工程**

- 新增命令闸、工具参数校验、模型路由、统一日志 / 进程运行器、运行时守卫、会话事实与断线清理。
- 设置保存改为原子写入；token 用量流水迁移到 SQLite，旧 JSONL 首次启动导入。
- 根目录 `version.json` 成为版本唯一源，TS、Python 与 Electron 壳跟随，并新增单测 / pytest 校验。

**测试基线**

- `tsc` 0 错误，`bun test tests/unit` 635 pass / 0 fail，Python `pytest` 4 项通过。
- 全量集成 79 个脚本中 78 个通过；`chat-compress` 为当前已知失败（压缩事件未触发），已记录，待单独修复。

---

## 3.6.2（2026-12-03）

**提醒与系统通知**

- 提醒开关变化后的计划任务同步改为后台串行队列：保存设置立即返回，不再在 HTTP 请求内同步跑 PowerShell。
- 多条提醒合并成一次 PowerShell 批量注册，逐任务输出成功 / 失败；批量注销与启动残留清理同样只起一次进程。
- 通知开关从 Agent 页移到「语音与提醒 → 通知」；断线重连后补发断线期间的「等你回答 / 审批」提醒。
- `/api/tasks` 新增提醒时拒绝所有过去时间（不再只拒绝 epoch ≤ 0）。

**磁盘与缓存**

- `data/reader/` 增加淘汰策略：总大小超过 200MB 或单文档 90 天未用，按最久未用删除可再生缓存，`exports/` 保留。
- `sessions.json.bak-*` / `session_store.bak-*` 每个前缀只保留最近 2 份；压缩备份后立即剪枝，启动时也跑一次。
- 清理旧版遗留的 `data/saves/` 版本快照与 `data/doc_cache/`（已无代码读写）。

**代码索引**

- `codesym` / `repo_map` 排除发布包自带的 `runtime/`（数千个 CPython 标准库文件），首次索引与 repo_map 不再被标准库占满。
- 修复反向索引用普通对象导致 `__proto__` / `constructor` 符号名命中原型链并抛错的问题。

**对话与界面**

- 切换备用服务商前先回退已显示正文（`rewind`），避免两段回答拼接。
- 深度思考 / 联网 / Agent / AI 优化收进输入区「能力」浮层；开关结果就地反馈，`Esc` 关闭后焦点回到入口，窄聊天列不再被右缘裁切。
- 设置保存与历史回滚后同步搜索 / Agent / 思考档位的界面状态。
- 「整段记入笔记」保留原 Markdown（标题降两级），只有短摘录才用 `>` 引用块，不再让每行都变成引用。
- 输入框上方的变更审阅提示栏宽度改为与输入框一致的 800px 居中，不再铺满整个对话区。

**笔记**

- 保存失败时不再静默切换 / 关闭：切换笔记直接取消并提示；关闭面板先二次确认，避免丢掉未保存的修改。
- 「新建笔记」默认落在当前笔记所在目录，提示里会写明默认位置，也可输入 `文件夹/标题` 覆盖。
- 聊天输入框 `#` 菜单新增「笔记库」分组，选一篇即把整篇笔记作为本轮引用；后端 `fileref` 新增 `note` 类型，路径限定在笔记库内。
- 「整段记入笔记」对 AI 回复默认勾选「连同上一条提问」，写成「问 / 答」并标注来源「（含提问）」，捕获弹层里可取消。
- 单次捕获上限从 1.2 万字提高到 3 万字，超长会在弹层里明确提示，不再静默截断。
- 同一条消息再次记入同一篇笔记时，按块锚点原地更新旧摘录（例如先记了半截、回答结束后补全），不再追加重复块。
- 顶部「搜索或跳转…」（`Ctrl+P`）面板点到面板外或窗口失焦会自动收起，不再一直遮挡编辑区。
- 编辑视图的 `mermaid` / `svg` / `chart` 代码块支持右下角「预览 / 收起」就地渲染；代码改动后旧预览自动收起，避免图和源码不一致。
- 停靠模式更顺手：点顶部「当前笔记」弹出置顶 / 最近的紧凑切换菜单（底部可进「搜索全部」或新建），头部新增「＋」直接新建；重新打开笔记会回到上次看过的那篇。
- 捕获弹层记住上次落点，默认项带「默认」标记并自动聚焦，回车即可写入；停靠模式首次默认「当前笔记」，不用每次重选。
- 提问卡附件现在当轮就进模型上下文：文档正文拼成一条补充消息，图片在原生视觉开启时直接附图，不再等下一轮；未开启视觉时会明确告知可 `attachment_read` 回看。
- 笔记的动作栏里，编辑 / 阅读 / 源码 / 分栏切换器固定贴右；阅读 / 源码模式隐藏格式工具栏时不再跳到左边。

**文档解析**

- 聊天 / 只读模式向模型开放 `doc.read`（此前只给任务引擎）：普通文档仍先用 `read_file`，
  PDF 可直接传 `page` 按页读（返回页码与该页的行号区间）；
  只有它报「没有文本层 / 扫描件」时才改用 `doc.read` 并传 `pages`（如 `289-292`）按页 OCR；
  单次最多 20 页，避免把整本扫描件一次送进视觉模型。工具说明与失败提示都按这个顺序引导。
- 取消文档解析的 30MB 大小限制（扫描件 OCR 同样适用）；OCR 仍受页数上限约束：
  默认单次 60 页，聊天里 20 页。

**提示词装配**

- 记忆索引 / 检索记忆 / 任务状态 / 当前时间等动态段只贴本轮 user 尾部，不再同时写进 system；
  修复 `routingBlock` 同时追加到 system 与动态段导致的重复，前缀缓存与 token 估算更准。
- 工具名按协议显示：原生 function calling 用下划线（`stock_brief`），文本协议用能力清单里的点号
  （`stock.brief`）；场景模板、股市说明、意图路由与界面提示统一走同一转换，不再混写。
- 能力 schema 与实现对齐：`calendar.create` 补 `skip_conflict_check`、`memory.remember` 补 `target`、
  `see_image` 明确 `path` / `paths` 至少给一个；`archify` 说明改为「finalize 内部依次做 validate」。
- 删除 nudge 中已由 `finish` / `qualityGate` 取代的完成声明、记忆核对等死代码，以及无调用的
  `scenePromptOf`；新增工具名口径测试。
- 作业纪律合并：ASK / Agent 规则 / 能力约定里重复的「当轮做、拍板走 ask_user、卡住就停、
  不假称完成」抽成一段，只注入一次。
- 工具清单按 schema 补全：原生模式只给分组名，文本协议自动补上 `list_steps` / `undo_step` /
  `git_commit` / `computer_*` 等手写清单漏掉的工具。
- 记忆提示瘦身：字段长度 / 枚举 / 必填约束落到共享 `memory_apply` schema，静态说明只讲作用域与合并规则。
- 压缩提示分档：主模型保留 8 节，本地轻量模型用「目标 / 事实锚点 / 待办」3 节；本地轻量对话
  不再整段省略纪律，而是注入最小提示。

**辅助任务提示词**

- 识图 / OCR 改为结构化结果（`ok / text / reason`），OCR 不再依赖 `⚠️/❌` 前缀判断；
  只读巡检的 `NO_FINDINGS` 会先归一化引号 / 加粗 / 标点，避免误报。
- 阅读器翻译的批译 / 单段 / 兜底共用同一套硬规则，只是输出格式不同；术语表解析在 JSON
  失败时退化为逐对象提取，不再整表丢失。
- 记忆挑选改用轻量模型，失败或输出不可解析时回退主模型；输出预算从 200 提到 300。
- 输入优化的 trae 规则从约 900 字压到约 500 字，保留分行、逐条扩写与澄清约束。
- 移除 `resources/prompts/` 下 6 个未被引用的旧 Galgame 提示词模板（后续重做该功能时再单独设计）。
- 真实模型验收：`compose`、阅读器 `translate`、只读 `agent-job`、识图失败契约均通过。

**提示词精简（P4）**

- 工具协议只保留一处：ASK / 搜索 / 提醒 / 能力段不再各自重复协议说明。
- 任务专用工具清单从完整说明压缩为一行名称；纯对话固定段 6,425→5,304 字符，
  Agent 原生 8,433→8,389（补回了此前漏注入的提问工具段，体积基本持平）。
- 修复 Agent + 沙箱模式漏注入 ASK_PROMPT 的问题：提问工具说明现在四种模式统一注入。
- ASK 去掉已由 schema 覆盖的入参示例，图像协议压缩；契约预算收紧到 9k / 9.5k / 12k / 24k。
- SSE 恢复修正：`attach` 结束后只有 `/api/state` 明确确认「不在跑」才算恢复完成，状态拉取失败会继续重试；
  `/api/events` 重连快照或收到 `session_pending` 时，为当前会话补建提问卡 / 审批卡。

**提示词观测与回归**

- 新增 `PROMPT_REVISION`，轨迹的 `request/header` 会记录当前提示词版本，便于回看某次行为变化对应哪版提示词。
- 新增提示词契约测试：锁定纯对话 / 只读 / Agent 原生 / Agent 文本四种模式的章节互斥，并设置固定段字符预算
  （12k / 14k / 18k / 30k），防止重复段落再次堆回来。
- 回归覆盖轨迹、工具组、提问卡、纠偏、超窗与上下文接口：`trajectory-api` / `trajectory-flow` /
  `tool-groups` / `ask-flow` / `stepctx-flow` / `chat-overflow` / `context-api` 全部通过。

**模拟股市**

- 删除股市「预测训练」tab 与对应后端预测函数（预测列表 / 下注 / 命中统计），
  保留 AI 股市问答使用的 `analysisBundle` / `tradeScoreboard`；行情、持仓、交易链路不变。

**Agent 过程**

- 验收执行器改为异步，接入扩展工具（`check_code` / `git_diff` 等）。
- 停止生成时同步取消正在进行的压缩。
- 新增 `ui_context` 注入（功能大厅 / 模拟股市页面），只接受白名单字段。
- 语言 / 包管理器 / 构建与测试画像注入系统提示。
- 轨迹记录压缩事件，压缩前后的字符数可追溯。

**测试与 CI**

- 新增 `ts/tools/run_integration.ts`：逐个运行集成脚本，单脚本超时、失败自动重跑一次并汇总失败列表；`bun run verify:integration` 跑全量。
- CI 的 TS job 从「tsc + 单测」扩展为 `verify:ci`，额外跑 21 个纯本地的集成冒烟脚本（tasks / settings / storage / notes / calendar / work 等）。

**验证基线**

- `tsc` 0 error；单测 556 pass（68 文件）；集成脚本 74 个，其中 22 个本地冒烟子集接入 CI（新增 `ask-recover-flow`）。

---

## 3.6.1（2026-12-02）

**多模态与附件（对照 3.5.2 退化修复）**

- 恢复原生视觉：用户图片以多模态 `content` 直发（一次多张）；重新生成 / 修改 / 继续时重附目标消息图片；
  `image_history_keep > 0` 时最近几条历史图重新附图；`see_image` / 图片 `attachment_read` 把原图附到本轮
  （`agent_native_vision`，去重后最多 8 张，不落库、不跨轮）。
- 修改历史消息时附件 reconcile：`reuse_images` / `reuse_docs` 按落盘文件名沿用或删除，新附件追加；
  清空文档时同步清掉 `doc_text`。
- 聊天附件、重新解析与提问卡附件的扫描件 PDF 接入逐页 OCR（最多 60 页，复用视觉识别链路）。

**阅读器**

- 同页同层紧邻标题合块；行内公式文本修正（`⌊√n⌋`、`m²` 等）与整行裁图；JS/TS 代码符号图改用 TypeScript AST，Python 优先用本机 `ast` 批量解析（无解释器时回退正则）。
- 译页导出公式改用 `web/vendor/katex`，修复「缺少 KaTeX 资源」导致公式退回原页裁图。

**Agent 过程纠偏（stepctx 软提示）**

- 工具失败即时诊断：按工具 + 错误特征给出下一步（`edit_file` 先读原文 / `run_command` 拆小命令 / 路径先查目录等），
  不再只靠「连续失败熔断」。
- 每轮注入预算与进度提示：剩 3 轮时催收尾；每 20 轮做一次进度自查，避免不限轮任务无限扩范围。
- 计划体检：里程碑完成时展开下一步；连续失败拆步 / 标 `blocked`；计划停滞时强制 `update_plan` 修订。
- 计划回标：正文宣称 `S4 已完成` 但计划没标 `done` 时自动提醒补标；`【本轮可执行】` 按 `deps` 列出可并行步骤。
- 收尾：全部完成但没写 `retro` 时催复盘；`finish` 自动点名计划里未完成的步骤。
- 跨轮继承：用户说「继续 / 接着 / 下一步」时恢复上一版计划，`plan_patch` 可直接改同一份；新任务不继承。
- 推理摘要：把上一步 `reasoning` 压成「最后两句 + 结论句」注入下一轮，避免跨轮丢失判断依据。
- Stop hook 收尾闸门：hook 返回 `block` 时把理由回灌再跑一轮，每回合最多拦 1 次，避免死循环。
- 计划 ↔ 验收联动：步骤标了 `done` 但挂的验收项未通过时，立即提示先跑 `acceptance`。
- 输入纠正记录：本轮像在纠正上一轮时记一条「原话 / 纠正」，供表达复盘使用。
- 后台子代理批次：每轮把后台批次状态写进上下文，提醒模型用 `explore_status` 取结果。
- 上游「吐出半截正文后断流」也会整步重试（前端先 rewind），不再把半截回答当完成结果落库。
- 对话过程折叠默认收起；失败也不再自动展开，红点与「查看失败」仍可直接跳转到失败步骤。
- 自动续跑从 Agent 独立：设置移到「外观与对话 → 对话过程」，工具条「能力」浮层也直接提供关闭 / 无上限开关；不开 Agent 也能调整，非 Agent 模式最多自动续跑 2 次。

**验证基线**

- `tsc` 0 error；单测 543 pass；`attach-recognize-api`、`attachment-read`、`chat-compress`、`chat-vision-flow`、
  `plan-flow`、`agent-p1-flow`、`stepctx-flow`、`stop-hook-flow`、`retry-partial-flow`、`auto-continue-flow` 通过；
  真实论文解析与译页 E2E 通过。

---

## 3.6.0（2026-12-01）

**联网搜索**

- 按 3.5.2 全量对齐：Query Planner、深度检索档（弱结果补搜）、逐页抓正文与 `search_fetching/search_read` 进度、
  `search_stats` 指标、研究台账编号、`sources` / `search.hits/pages` 落库、续写 `search_reuse`、`#web` / `#web <URL>`、
  研究闸门与缺口提醒、引用编号 / 数字审计（可选 NLI）。
- 修复：工具名重复导致上游 400 后模型输出 `<web_search>` 标签（前端显示「源码」）。
- 修复：SSE 读流在分片间隔 >200ms 时会丢数据（tool_call 的 name/id 分片被丢弃）。
- 新增离线评测与指标脚本：`eval:search`、`search:stats`。

**Agent / 工具**

- worktree 隔离：可写子代理各用一份本地 git 工作区，审批后回写并登记整批 / 逐文件撤销。
- 子代理 MCP：角色 `mcpServers` 白名单生效，schema 下发 + 执行都放行声明过的 server。
- `tool_search` 群组解锁、语义检索（BM25 + 本地向量）、`render_check` 截图描述、netwatch 外联审计。
- 工具名去重、原生 tools 被拒时自动切文本协议（`native_fallback`）。

**能力补齐（P1，对照 3.5.2）**

- 收尾验收子代理接线：`finish` 前独立复核，不通过回灌差距；`agent_acceptance_review` /
  `agent_acceptance_max_reviews` / `agent_acceptance_model` 生效。
- 可写子代理在共享沙箱恢复写入（仍走审批）；worktree 隔离保持不变。
- 只读工具并发预取恢复：`agent_tool_parallel` / `agent_tool_parallel_max` 生效。
- 新增 `attachment_read`：回看本会话历史图片 / 文档，文档支持 `offset` / `limit` 与页码。
- 搜索边界对齐：复刻任务强制研究档、`agent_research_fetch_count=0` 回落、抓正文等齐、
  `#web <URL>` 按本轮问题选段、续写 / 重发复用来源落库。
- 内置静态发布恢复（`deploy_site`，7801–7860，本机 + 局域网）；`GM_DEPLOY_CMD` 仍可覆盖。

**IDE**

- `lsp_calls` 的 incoming / outgoing 都走真实 LSP `callHierarchy`。

**清理 / 废弃**

- 删除 29 个失效 `parity:*` 与 `test:lifecycle` npm 脚本。
- 工作流 `tts.speak` 保持删除状态（旧工作流调用会报「不支持的动作」）。

**验证基线**

- `tsc` 0 error；单测 515 pass；集成 67/67；搜索离线评测 10/10 PASS。
