# GM Design System 1.0 · 现代精致 SaaS 工具风（氛围化极简 / Soft-tech Minimalism）

本文件是当前前端界面规范的落库版本（2026-12-26）。视觉方向为「现代精致 SaaS 工具风（氛围化极简 / Soft-tech Minimalism）」：信息层极简清晰——冷中性灰表面 + 单一强调蓝、细边框 + 微阴影、克制圆角；体验层有温度——低对比环境光、柔和径向渐变、卡片悬停抬升与指针跟随高光。氛围只出现在背景与容器层，不使用高饱和彩色阴影；高对比与 reduced-motion 下自动退化。

## 1. 令牌（web/css/tokens.css 是唯一来源）

| 类别 | 令牌 | 浅色 | 深色 |
| --- | --- | --- | --- |
| 画布 / 侧栏 | `--bg` / `--bg-side` | `#ffffff` / `#f8f9fb` | `#141519` / `#101115` |
| 悬停 / 选中 | `--bg-hover` / `--bg-active` | `#f2f4f7` / `#e9ecf1` | `#1c1e23` / `#252830` |
| 强调 | `--accent` / `--accent-hover` | `#3560f5` / `#2c52e0` | `#7391ff` / `#8aa3ff` |
| 正文 / 次要 / 弱提示 | `--text` / `--text-dim` / `--text-mute` | `#0f1115` / `#525a68` / `#666e7b` | `#eef0f4` / `#a8afbd` / `#8b93a3` |
| 描边 | `--border-subtle` / `--border` / `--border-strong` | 15,23,42 低透明三档 | 255,255,255 低透明三档 |
| 状态 | `--ok` / `--warn` / `--danger` + `-soft` / `-line` / `-strong` | 均过 AA | 均过 AA |

- 圆角 6 档：`--radius-xs 4` / `sm 6` / `md 8` / `lg 12` / `xl 16` / `pill 999`；`--radius` 兼容为 `8px`。
- 阴影 4 档：`--shadow-xs`（静置）/ `sm`（微浮）/ `md`（卡片）/ `lg`（弹窗），阴影只用 `var(...)`。
- 间距 4 的倍数：`--sp-1` 到 `--sp-12`；控件 `--ctl-h-sm 28` / `--ctl-h 34` / `--ctl-h-lg 40`；列表行 `--row-h`。
- 布局：`--rail-w 56`、`--topbar-h 48`、`--sidebar-w 240`、`--content-w 760`、`--modal-sm 440` / `md 720` / `lg 960` / `xl 1240`。
- 动效：`--t-press .09s` / `--t-fast .13s` / `--t .17s` / `--t-slow .23s` / `--t-slower .32s`；另有 `--t-instant .001ms`（reduced-motion 瞬间完成）与 `--t-eye 460ms`（护眼切换节奏）；缓动 `--ease` / `--ease-out` / `--ease-in` / `--ease-in-out`。
- 组件别名：`--card-bg` / `--card-border` / `--card-shadow`、`--ctl-bg` / `--ctl-border` / `--ctl-focus`、`--banner-bg` / `--banner-line`；改组件观感只动这些别名。
- 固定色白名单（不随主题变）：`--cat-*`（上下文分类）、`--mark-*`（批注高亮）、`--lightbox-*`（图片查看）、`--theme-preview-*`（主题缩略图）、`--eye-care-*`（护眼层）、`--paper-*` / `--rd-*` / `--ide-*`、`--ft-*`（文件类型图标）、`--ask-hl-*`（高亮取色）、`--stock-*`（行情涨跌）、`--win-close-*`（窗口关闭按钮）。
- 氛围与微交互：`--ambient-1..3` / `--spot-color` / `--spot-size` / `--lift-y` / `--lift-shadow` / `--sheen` / `--logo-glow` / `--z-under`；浅色环境光透明度约 6–13%、深色约 8–20%。
- 高对比：`html[data-theme="light|dark"][data-contrast="high"]` 只提亮文字 / 描边 / 语义色，不改布局；同时把 `--ambient-*` / `--spot-color` / `--sheen` 置为 `transparent`、`--lift-y: 0px`、`--lift-shadow: none`、`--logo-glow: none`。

## 2. 字体与状态

- 字号 8 档：`--fs-2xs 12` / `xs 13` / `sm 14` / `md 15` / `fs 16` / `lg 18` / `xl 22` / `2xl 26`；正文链路下限 12px。
- 字重只用 400 / 600（MiSans 真字形）；时间、计数、表格用 `font-variant-numeric: tabular-nums`。
- 状态不能只靠颜色：必须同时有图标或文案；危险色只表达错误 / 危险。
- 焦点：可交互元素统一 `:focus-visible` 2px 强调色描边 + 2px offset；输入类改为边框 + `--ring` 柔光环。

## 2.5 氛围与微交互（Soft-tech Minimalism）

- **信息层 vs 体验层**：信息层保持中性、克制、高对比（颜色 / 排版 / 留白负责清晰度）；体验层用低对比环境光与克制的微交互提供空间感与反馈，避免纯文本堆砌的疲劳。
- **氛围层位置**：`#main`、设置页 `.settings-card`、笔记 `.notes-shell`、阅读器 `.rd-root`、首页 `.nh-atmos` 与移动端 `body`；只放在背景与容器层，透明度浅色约 6–13%、深色约 8–20%，不进入正文、表格与表单内容层。
- **微交互**：
  - **指针跟随高光**：由 `web/ui-kit.js` 在 `document` 上委托 `pointermove` + `requestAnimationFrame` 给 `.nh-resume` / `.nh-recent-item` / `.nh-project-main` / `.hall-card` / `.work-task` / `.wv-bcard` / `.wv-card` / `.ask-card` / `.theme-card` / `.gm-card.gm-interactive` 写入 `--mx` / `--my`，`ui-kit.css` 用 `::before`（`z-index: var(--z-under)`，位于内容之下、背景之上）呈现；`.nh-card` 在 `home.css` 里有同款高光。
  - **悬停抬升**（`translateY(var(--lift-y))` -2px + `var(--lift-shadow)`，按下 `scale(.995)`）：只作用于 `.nh-card`（home.css）与 `.hall-card` / `.work-task` / `.wv-bcard` / `.wv-card` / `.theme-card`（ui-kit.css）。
  - **其余悬停反馈**：`.nh-resume` 换底色 + 边框；`.nh-recent-item` / `.nh-project-main` 轻移 `translateX(2px)`；`.gm-card.gm-interactive` 边框 + `--shadow-sm`；`.ask-card` 只有指针高光、无抬升。`ui-kit.css` 规则带 `html[data-theme]` 前缀，保证按需加载的模块 CSS 后加载时仍生效。
  - 主按钮 / 发送按钮顶部 1px `--sheen` 内高光；品牌标 / 头像 `--logo-glow` 柔光。
- **可退化**：`data-contrast="high"` 下氛围透明、悬停抬升取消、指针高光与主按钮 sheen 关闭；`prefers-reduced-motion: reduce` 下停止环境光漂移、取消卡片悬停位移与图标旋转（含首页 `.nh-card` / 最近会话 / 项目条目的悬停位移，统一用 `--t-instant` 瞬间完成）。
- **触控（pointer: coarse）**：除 `gm-*` 组件与图标 / 关闭按钮外，大厅 chip、工作台按钮 / 输入 / 页签、设置目录 / 表单控件 / 行开关、笔记顶栏 / 动作栏 / 大纲、阅读器按钮 / 模式切换 / 目录、IDE 页签 / 侧栏头部按钮均提升到 ≥44px；资源树虚拟滚动行高与 IDE 状态栏保持原密度，避免破坏 VS Code 布局。

## 2.6 页面级版式（2026-12-26 落地）

- **统一骨架**：整屏页面用 `PageHeader`（22px 标题 + 13px 副标 + 右侧 Segmented 视图切换 / 主操作按钮），内容对齐到 1280 宽内容列（左右 28px 留白），≤900 收紧为 16px；卡片 `var(--bg)` + 1px 边 + `var(--shadow-xs)`，列 / 分组用 `var(--bg-side)`。
- **功能大厅**（`web/css/hall.css` + `web/hall.js`）：PageHeader + 筛选 chips + 「继续上次 / 推荐开始」特色卡 + 4 列卡片墙（`auto-fit minmax(230px,1fr)`，≤1180 两列、≤760 单列）。
- **工作台**（`web/css/work.css` + `web/work/`）：PageHeader + 4 张 KPI 卡 + 三列主流程看板（待开始 / 进行中 / 已完成；已暂停 / 失败 / 已取消有任务时追加为「其他状态」）+ 右侧 AI 助手面板。内部三视图：今日驾驶舱改白卡三列（时间轴条目卡片化、下一步浅强调条、任务卡与看板同语言、产出 dock 白卡标题条）；计划周视图加「本周计划」摘要卡 + 7 日列白卡条目，月视图标题左/操作右 + 白卡月格（选中 `var(--ring)`）+ 白卡当日明细；复盘改 4 张 KPI 卡 + 次要指标条 + 2 列卡片（完成/专注趋势、标签、逾期）+ 全宽「AI 周报摘要」卡，保留范围切换与「让 AI 写复盘」入口。整屏唯一主操作是顶部「新建任务」：AI 助手面板 CTA、今日「新建日程 / 快速添加」与复盘「让 AI 写复盘」均为次级描边按钮（2026-12-26 自查收敛）。弹窗家族（`workOpenDialog` 共用壳）统一为 580px / 16px 圆角浮层（`--shadow-lg` + 标题条 / 内容 / `bg-side` 底栏）、13px 粗标签 + 34px 控件、34/28 高按钮、胶囊时间选择器，以及统一的步骤 / 工作流 / 记忆 / 备份列表卡片语言。
- **设置页**（`web/css/shell.css` 末段）：两栏版式——左侧 204px 分组目录（透明底 + 2px 左强调条选中态）+ 右侧 1000px 内容列（22px 页标题 + 副标 + 恢复默认）；卡片用 `bg-side` 标题条 + 行式设置（标签左 / 开关·控件右，控件统一 34px 高、13px 字号）；主题三卡等宽预览（选中 `border accent + var(--ring)`）；≤900 保持列表 → 详情切换。
- **对话首页 / 消息**（`web/css/home.css` / `base-chat.css` / `run-footer.css` / `web/chat.js`）：首页保留氛围层、大标题（46px）与星形头像；灵感卡图标块中性 → 悬停强调（与大厅一致）、标题 600、箭头常显弱提示；消息正文段落 10px / 列表 4px 节奏，用户气泡上限 80%（12 12 4 圆角不变），纯聊天收尾动作条去掉顶部横线。首页入场动画用 `backwards` 而非 `both`，避免终帧 transform 覆盖悬停抬升。窄对话列（`.chat-col[data-cw="narrow"｜"tiny"]`，由 `init.js` 按实际宽度写入）：标题降到 22 / 18px、分段切换占满整行、灵感卡改单列紧凑卡、底部快捷键只保留命令面板 / 润色，避免 IDE 右栏（约 300–340px）卡片标题被截断。AI 消息对齐原型 `c-ai-head`：第一行星形头像 + 「Galgame Monster」+ 完成时间（HH:MM，旧消息无 `done_at` 则只显示名称），正文改通栏（与头像左缘对齐）；过程折叠收起态收成一行轻量 muted 文字（去卡片壳 / 左轨 / 展开按钮 / 阶段条，状态徽标只在运行 / 失败 / 停止时显示），展开态保持完整时间线卡片。
- **笔记 / 阅读器**（`web/css/notes.css` / `reader.css` / `selkit.css`）：笔记的阅读视图保持原有 Obsidian 风格（白底通栏阅读、`#notes-modal .nt-read-box.notes-preview` 居中 max 784px，无纸卡边框 / 阴影 / 圆角；原设计是有意保留，2026-12-26 按用户要求撤回了纸卡化改造）；阅读器阅读流改居中白纸卡片（max 780px）、PDF 工作台 / 译页底色统一 `bg-side`、页面容器细边 + 12px 圆角 + `--shadow-sm`、目录选中 `accent-faint + 左强调条`；划词条（SelKit）改为胶囊浮层（`padding 3px` + 胶囊按钮 + `--shadow-md`）。
- **IDE**（`web/css/ide.css`）：保持 VS Code 结构（48px 活动栏 / 资源树 / 35px 标签栏 / Monaco / 底部面板 / 24px 状态栏）；对齐原型细节：标签与资源树字号 13px、活动标签顶部 2px 强调条、底部面板激活页签 2px 底部强调线、状态栏字号 12px；VS Code 调色板（侧栏 / git 装饰 / 编辑器底色）保留在 `tokens.css` 固定色白名单中按主题切换。

## 3. 组件层（web/css/ui-kit.css + web/ui-kit.js）

新组件统一 `gm-*` 命名，只引用 `tokens.css` 令牌，不写 hex / rgb / px 圆角 / px 字号 / 阴影字面量 / 裸 z-index / 手写时长：

- Button：`.gm-btn` + `.gm-primary` / `.gm-ghost` / `.gm-subtle` / `.gm-soft` / `.gm-danger` / `.gm-danger-ghost`，尺寸 `.gm-sm` / `.gm-lg` / `.gm-icon`，状态 `.gm-loading` / `disabled`。
- IconButton：`.gm-icon-btn`（`.gm-bordered` / `.gm-on` / `.gm-sm` / `.gm-lg`）。
- Input：`.gm-field` + `.gm-label` / `.gm-input` / `.gm-select` / `.gm-textarea` / `.gm-search` / `.gm-help` / `.gm-error`。
- Card：`.gm-card`（`.gm-compact` / `.gm-accent` / `.gm-interactive`）+ `.gm-card-head` / `.gm-card-title` / `.gm-card-desc`。
- Dialog：`.gm-dialog-overlay` + `.gm-dialog[data-size="sm|md|lg|xl"]` + `.gm-dialog-head/body/foot/title/close`。
- Banner：`.gm-banner` + `.gm-info` / `.gm-ok` / `.gm-warn` / `.gm-danger`。
- Empty：`.gm-empty`（`.gm-inline`）+ `.gm-empty-icon` / `.gm-empty-actions`。
- Tabs：`.gm-tabs` + `.gm-tab[aria-selected]`；筛选型加 `.gm-pills`。
- Chip / Tag / Badge：`.gm-chip`（`.gm-on`）、`.gm-tag`（`.gm-accent` / `.gm-ok` / `.gm-warn` / `.gm-danger`）、`.gm-badge`（`.gm-muted` / `.gm-danger`）。
- Toast：`.gm-toast-stack` / `.gm-toast`（优先由 `GMKit.toast` 委托全局 toast）。
- Skeleton / Spinner / Progress：`.gm-skeleton`（`.gm-line` / `.gm-block`）、`.gm-spinner`、`.gm-progress`。
- AskCard / WaitState：`.gm-ask` / `.gm-ask-opt` / `.gm-wait`（`.gm-error` / `.gm-ok`）/ `.gm-done-note`。

`web/ui-kit.js` 暴露 `window.GMKit`：`focusables` / `trapFocus` / `bindDialog(overlay, { onClose, initialFocus })` / `toast` / `copy`。`bindDialog` 默认把焦点放在弹窗内第一个表单控件，关闭时归还焦点。

旧类名（`.primary` / `.ghost` / `.modal` / `.msg-warn` 等）由 `web/css/ui.css` 与各模块保留兼容，不一次性改名；新页面优先使用 `gm-*`，旧页面按域迁移。

## 4. 门禁与维护

- `node scripts/check_ui_tokens.mjs`：64 项四组合对比度（新增 `--text-dim` / `--text-mute` on `--bg-hover`、`--on-accent` on `--accent`、`--on-danger` on `--danger`）、高对比覆盖、必需令牌（含 `--home-w` / `--ambient-*` / `--spot-color` / `--lift-*` / `--sheen` / `--logo-glow`）、高对比下氛围令牌必须为 `transparent` 的退化校验、触控目标、业务 CSS 字面量棘轮。
- 字面量棘轮基线在 `scripts/ui_tokens_baseline.json`，任何文件任一指标（hex / rgb·hsl / px 圆角 / px 字号 / 手写阴影 / z-index 字面量 / 手写时长）回升都会失败；清理后用 `node scripts/check_ui_tokens.mjs --update-baseline` 收紧基线，不得为通过而放宽。
- `node scripts/check_web_syntax.mjs`、`node scripts/check_ide_ux.mjs --no-write`、`node scripts/check_ide_ci.mjs` 任一改动后都要跑；IDE 代码行数 / 复杂度基线只作独立报告（`node scripts/check_ide_budget.mjs`），不再作为 CI 门禁（2026-12-26 起）。
- 深色画布 `#141519` 通过 `gm-light` / `gm-dark` Monaco 主题（`web/ide-core.js`）同步到编辑器；修改编辑器底色时同步改这两处。
- 移动端 `web/m/style.css` 的 `:root` 与桌面深色令牌同源（冷中性近黑 + `#7391ff` 强调蓝）。

## 5. 仍待按域清理的债务

当前基线仍记录部分历史文件的字面量（集中在 `base-chat.css` / `ide.css` / `reader.css` / `selkit.css` / `ui.css` 之外的历史布局类），已在棘轮中锁定不得新增；后续按「设置 → 全局反馈 → 大厅 → 工作台 → 笔记 / 阅读器 → IDE → 移动端」逐域迁移到 `gm-*` 并把对应文件指标降到 0 后收紧基线。

2026-12-26 第一批清理后（基线已收紧）：`notes.css` 圆角 / 字号归零，剩 6 条内嵌强调条阴影与 7 条模块内小层级；`reader.css` hex / rgba / 圆角 / 字号全部归零，剩 5 条精确阴影与 9 条模块内小层级；`ide.css` hex / rgba / 圆角 / 字号 / 时长全部归零，剩 5 条内嵌阴影与 13 条模块内小层级。白纸 / 阅读器荧光笔 / IDE 调色板统一收进 `tokens.css` 固定色白名单（`--paper-*` / `--rd-*` / `--ide-*`）。总字面量 136/80/210/43/99/97/19 → 89/58/179/39/93/88/16（hex/colorFn/radius/fontSize/shadow/z-index/duration）。未动 `web/m/style.css`（移动端）。

2026-12-26 P2 批清理（基线已收紧，与 P2 四项同批）：圆角 / 字号 / 动效时长全部归零（业务 CSS 0 处）；字重 650/700/500 改走 `--fw-bold` / `--fw-medium`；选中态内嵌强调条收进 `--edge-accent-left/bottom/top`，`0 0 0 3px var(--accent-soft)` 改走 `--ring`；文件类型图标 / 高亮取色 / 行情涨跌 / 窗口关闭按钮收进固定色白名单（`--ft-*` / `--ask-hl-*` / `--stock-*` / `--win-close-*`）；`--t-instant` / `--t-eye` 入动效令牌。总字面量 89/58/179/39/93/88/16 → 21/56/0/0/72/88/0。剩余债务：hex 21（全部为星形头像底板 / 星形渐变，保留原设计资产未动）、colorFn 56（头像光晕 / 局部渐变 / 浮层阴影）、shadowLiteral 72（焦点环 / 局部浮层阴影，含头像分层阴影）、zIndexLiteral 88（模块内局部层级，直接映射 10 档会改变叠放次序，暂不批量改）。

2026-12-26 P3 收尾：① 文档与实际微交互覆盖对齐（指针高光 10 类 + `.nh-card`；悬停抬升仅 `.nh-card` 与 ui-kit 5 类；其余 hover 反馈单独列出）；② 工作台周 / 月视图的 `task_due` 镜像日程不再与任务行重复（统一在 `workEventsOnDay` 过滤，任务由 `workTasksOnDay` 单列）；③ 统计视图无数据的趋势卡加 `.wv-card-empty`（不撑高，空态改紧凑虚线框）；④ 资源依赖现状：highlight / echarts / vis-network / katex 均有本地副本（CDN 仅缺失兜底），mermaid 仍按需从 CDN 加载（仅出现 mermaid 代码块时请求，离线不阻塞首屏）。
