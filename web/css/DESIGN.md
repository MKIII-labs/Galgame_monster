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

### 3.1 反馈与状态语言（UX-05 / UX-08）

| 反馈类型 | 载体 | 规则 |
| --- | --- | --- |
| 瞬时成功 / 提示 | `toast()` | 2.4s（成功）/ 5s（普通）自动消失；悬停 / 聚焦 / 页面隐藏暂停计时；同文案去重计数；错误 `role=alert` |
| 可撤销操作 | Undo Toast | 文案含对象与数量，带「撤销」按钮，停留 ≥ 9s，悬停 / 聚焦不消失；已接入通知删除、工作台任务 / 日程删除 |
| 持续状态 | `.gm-status`（`gmStatusSet`） | `saving / saved HH:MM / dirty / error(可重试)`，`aria-live=polite`；设置、知识库、笔记、技能、IDE 统一 |
| 表单 / 字段错误 | `.field-err` + `.settings-errors` | 字段下方红字 + `aria-invalid` + `aria-describedby`；保存前顶部汇总，点击定位并聚焦第一处 |
| 阻塞错误（模块 / 工作区加载失败） | `.gm-async-panel.is-error`（`gmErrorPanel` / `gmAsyncPanel`） | 原因 + 下一步 + 重试 / 复制诊断 / 打开运行观测 / 查看相关帮助；同时写入通知中心「系统」 |
| 离线 / 服务不可用 | `.gm-offline-banner`（`net-status.js`） | 顶部细横幅，不阻塞已加载内容与本地草稿；每 3s 探活 `/api/health`，恢复自动收起并提示「已恢复连接」 |
| 后台任务 | 顶栏运行态指示 `#btn-run-state` + `.run-state-pop` | 需要处理 / 运行中 / 排队（已暂停）；点击展开气泡，可查看 / 停止 / 继续发送 / 取消排队 / 去处理 |
| 后台事件 | 通知中心 / 待处理中心 | 沿用事件 × 通道矩阵与免打扰；长任务完成通知走 `showSystemNotify` |

### 3.2 异步三态与空状态（UX-08 / UX-12）

- 加载中：骨架屏（`gmSkeletonHtml`）带 `aria-busy`；8s 追加「仍在加载，可检查网络或重试」；20s 转为超时失败态。
- 失败态：`gmAsyncPanel(el, loader, opts)` / `gmErrorPanel(el, opts)`；失败原因 + 重试 / 复制诊断 / 打开运行观测 / 查看相关帮助。
- 空状态：`gmEmptyState({ icon, title, desc, actions, help, inline })` → `.gm-empty`；必须给出「下一步 CTA」或模板入口，帮助入口调用 `gmOpenHelp(关键词)` 深链到「设置 → 帮助」对应小节。
- 懒加载失败不允许空 `catch` 吞掉：`gmLoadGroup` 的失败需转成可重试提示或落回失败态（见 `scripts/check_ux_gates.mjs`）。

### 3.3 弹窗 / 浮层 / 键盘平台（UX-04 / UX-09）

- 弹窗：`gmDialog`（`confirm / prompt / sheet`）——`role=dialog aria-modal=true`、焦点陷阱、背景 `inert`、Esc 栈顶、焦点归还、危险默认聚焦取消；业务代码不使用原生 `confirm / prompt / alert`。
- 浮层：`gmOverlay.open({ id, root, panel, initial, trap, inert, inertTargets, esc, onEsc, onClose })`
  - Esc 只关最顶层（`onEsc` 可先消化二级视图）；Tab 在面板内循环（`trap:false` 保留浮层自己的方向键语义）；
  - 背景 `inert`：默认沿根节点逐级把兄弟节点设为 inert；下拉型浮层可用 `inertTargets` 只锁内容区（保留顶栏触发器可点）；
  - 关闭后焦点归还触发元素；叠层关闭回到下一层面板；
  - 已接入：命令中心、通知中心、能力浮层、AskKit、SelKit、IDE 命令面板、IDE 右键菜单、Git 分支菜单、后台任务气泡。设置弹窗继续使用 `settings/modal.js` 的焦点栈（等价实现，含 exempt 浮层白名单）。
- 快捷键：`window.gmKeys`（`register / defs / keysOf / labels / hit / conflicts / syncHints / label`）；按作用域注册并做同作用域冲突拒绝与跨作用域提示；`[data-hk]` 按钮的 `title / aria-label` 统一展示当前平台按键。

### 3.4 草稿与可逆（UX-11）

- `window.gmDraftStore`：按「模块 + 对象 id」存储表单草稿（localStorage，7 天过期，带时间戳）；`askRestore` 展示时间戳 + 摘要后由用户选择恢复 / 丢弃；`bind({ module, id, root })` 自动监听输入写草稿并在刷新 / 关窗时触发 `beforeunload` 保护。
- 已接入：工作台任务新建 / 编辑、日程新建 / 编辑、技能编辑器、子代理编辑器、笔记批注、设置页草稿（`module='settings'`）。
- 可逆优先：删除前拍快照，删除后给 Undo Toast 重建（工作台任务、日程）；不可逆操作必须保留危险确认并在正文说明影响范围（如清理过期日程、删除技能目录）。

### 3.5 P1 新增组件清单

- `.gm-async-panel`（骨架 / 慢提示 / 失败卡片）、`.gm-offline-banner`、`.gm-mode-error`；
- `.gm-empty`（配合 `gmEmptyState`）、`.work-empty-actions`、`.nt-empty-acts`、`.kb-empty-hint`、`.rd-open-fail-acts`；
- `.field-err`、`.field-input.is-invalid`、`.settings-errors` / `.settings-errors-list` / `.settings-error-jump`；
- `.run-state-btn` / `.run-state-dot` / `.run-state-label` / `.run-state-pop` / `.rs-*`；
- `.gm-anim-in` / `.gm-anim-out`（插入 / 删除统一过渡，走 `--t` 与 `--t-fast`，`prefers-reduced-motion` 下取消）。

## 3.6 术语表（UX-13）

| 概念 | 统一叫法 | 说明 / 不再使用 |
| --- | --- | --- |
| Agent 模式 | **Agent**（首次出现可写「Agent（文件助手）」） | 不再写「文件助手」单独指代；开关叫「Agent 沙箱」 |
| 输入区高级设置浮层 | **能力浮层** | 不写「能力面板 / 能力设置」；入口按钮文案「能力」 |
| Agent 可读写目录 | **沙箱目录**（能力浮层里叫「Agent 沙箱」的设置项） | 与「工作目录」区分：沙箱即权限边界 |
| 审批强度 | **审批档位** | manual / smart / auto / full 等值统一称档位 |
| 待办聚合入口 | **待处理中心**（顶栏「待处理」按钮 / 通知中心「待处理」区） | 不写「待办中心 / 审批中心」 |
| 通知历史抽屉 | **通知中心**（分区：待处理 / 通知；筛选：全部 / 未读 / 系统） | — |
| 文件改动审阅 | **变更审阅**（接受 / 撤销 / 全部接受 / 全部撤销） | 不写「审查确认」 |
| 子代理团队 | **子代理**（Agent 团队） | 与模型「Agent 模式」区分 |
| 能力包 | **技能（Skill）** | 首次说明后统一用「技能」 |
| 任务 / 日程 | 工作台里任务与日程分开称呼，统一入口为**工作台** | 不混用「待办事项」 |

### 3.7 P2 增补：可访问性 / 快捷键增强 / 性能预算 / 全库搜索 / 跨端交接（UX-17 ~ UX-21）

#### 3.7.1 可访问性（UX-17）
- 模态契约：静态带 `.modal` 类名的弹窗容器必须同时具备 `role="dialog"`、`aria-modal="true"`、可访问名称（`aria-label` 或 `aria-labelledby`）；所有 `role="dialog"` 浮层必须有可访问名称。焦点进入 → Trapped（Tab 循环）→ 关闭后归还触发元素；`#hk-panel` / 设置 / 笔记 / 知识库 / 审阅 / 用量 / 上下文 / 回滚弹窗全部纳入同一焦点栈（`settings/modal.js` 或 `gmOverlay`）。
- 读屏播报：
  - 阶段播报 `#sr-status`（流式状态条 aria-hidden，只播报阶段：正在输出 / 等待确认 / 完成）；
  - 正文节流播报 `#sr-stream`（`gmAnnounceStream`，`aria-live="polite"`，约每 2.5 秒播报最近 80 字，后台标签页不播报）；
  - 不要在流式每个 delta 上直接写 aria-live 区域。
- 图谱 / 图表等价文本：`gmGraphMountSummary(host, nodes, edges, { title, note })` 在画布右下角挂可折叠数据表 + 视觉隐藏文字摘要（节点数 / 关系数 / 连接最多节点 / 节点与关系表，最多 40 / 60 行），画布容器带 `role="group"` 与 `aria-label`；ECharts 图表由 `chartDataTable()` 在图表下方生成可折叠数据表，绘图区 `role="img"` + `aria-label`。
- 键盘：静态 HTML 不允许正数 `tabindex`；图标按钮必须有 `title` 或 `aria-label`；浮层关闭后焦点不得落回 `body`。

#### 3.7.2 快捷键体系增强（UX-18）
- 面板（`?` 与「设置 → 快捷键」同一套渲染）：按作用域分组 + 作用域 chips；「仅看已改」「仅看冲突（N）」筛选；冲突汇总条；顶部「速查 · 当前场景」展示当前工作区最常用的 7–9 条（`HK_QUICK`，改键后同步）。
- 冲突提示：同作用域重键直接拒绝并提示「与「X」冲突」；跨作用域同键允许，但必须弹 `gmDialog` 冲突确认（标题「快捷键冲突」，按钮「仍然使用 / 取消」），确认后按「用户自定义优先」生效并在面板标「跨组同键」。
- 预设方案（`HK_PRESETS`）：默认方案 / 聊天精简（解除 IDE 与编辑器作用域的 GM 绑定）/ IDE 专注（解除输入框 AI 润色·具体化·清空·历史翻页，保留发送）；应用前二次确认，会覆盖当前自定义键位。
- 平台键位提示：`window.gmKeys.syncHints()` 扫描 `[data-hk]`，把 `title` 与 `aria-label` 统一为当前平台键位（Mac 显示 `⌘`）；新增带快捷键的按钮必须加 `data-hk` + `data-tip`；惰性挂载面板在挂载后补一次同步。

#### 3.7.3 性能预算与降级（UX-19）
- 首屏脚本预算：`scripts/check_ux_gates.mjs` 的 `MAX_FIRST_SCREEN_KB = 1750`（只减不增），单脚本上限 `MAX_SINGLE_SCRIPT_KB = 430`（当前最大 `chat.js` ≈ 416KB）；新增非首屏能力优先放入 `feature-loader.js` 按需分组（hall / ide / notes / knowledge / settings 等）。
- 长列表：会话侧栏（分组 / 平铺水位 `SESSION_GROUP_WATERMARK = 5`）、通知中心（每次建 30 行，`NOTIFY_CENTER_PAGE`）、笔记大纲（超过 80 条折叠）、命令搜索结果（≤80 条 / 会话全文 ≤12 条 / 笔记 ≤20 条 / 代码 ≤20 条）。
- 图片与附件：聊天消息图片 `loading="lazy" decoding="async"` + `.msg-image` 脉动占位；Markdown 图片、沙箱图片、待发送缩略图、产物预览与附件缩略图同样懒加载。
- 图谱降级：`gmGraphDegradeLimit(nodes, edges, { maxNodes: 240, keep })` 超过 240 节点 / 720 边时只绘制连接最多的子图并在摘要里说明省略数量；`prefers-reduced-motion` 或低功耗设备（`deviceMemory <= 2` / `hardwareConcurrency <= 2`）关闭物理动画或减少稳定迭代（≤60）。
- 图表降级：`prefers-reduced-motion` / 低功耗 / 数据点 > 2000 时关闭 ECharts 动画并启用 `sampling: 'lttb'`。
- 行情图（大厅 · 模拟股市）：`stockDrawKline` 为 SVG K 线写 `role="img"` + 文字摘要（根数 / 起止日期 / 最高最低 / 最新收盘 / 成交标注）；主图超过 `STOCK_CHART_MAX_BARS = 180` 根只保留最近一段；放大浮层窗口缩放用 `stockZoomSchedule` 合并到下一帧重绘，避免连续 resize 重建 SVG。

#### 3.7.4 全库搜索（UX-20）
- 统一入口仍为 `Ctrl/⌘ K` 命令中心，范围 chips：全部 / 命令 / 会话 / 笔记 / 知识 / 代码 / 文件 / 设置（`file` / `code` 仅在当前会话有沙箱目录时显示）。
- 数据源：会话全文 `/api/session/search`（命中片段跳到消息并高亮）、笔记 `/api/notes/search`（打开笔记工作区并载入目标笔记）、知识 `/api/memory op=search`、代码索引 `/api/codeindex/search`（分类标签「在 IDE 中打开 · 第 N 行」）、文件 `/api/sandbox/files`（在 IDE 中打开）。
- 异步态：每个数据源有加载中 / 失败重试（`data-act="retry-*"`）/ 构建中 / 空结果提示；同一查询完成后缓存（`done` 标记），不会因重新渲染循环请求。
- 最近搜索：最近 8 条查询存 `gm.cmdCenter.recentQueries.v1`，空查询时以「最近搜索」分组置顶，点选回填查询继续搜索；最近使用项仍存 `gm.cmdCenter.recent.v1`。

#### 3.7.5 移动端继续会话与交接（UX-21）
- 手机端（`web/m/`）：聊天页顶部「在桌面继续」按钮把当前会话 id / 标题、未发送草稿、待处理状态 POST 到 `/api/mobile/handoff`（`from: 'mobile'`）；输入草稿时 800ms 防抖同步；切换会话 / 发送 / 语音输入 / 页面隐藏 / 重连成功后都会刷新交接状态。草稿同时存手机本地 `gm.m.draft.<sid>`，切回会话自动恢复。
- 桌面端（`web/handoff.js`）：每 20 秒 + 窗口聚焦 / 可见时读取 `/api/mobile/handoff?op=get`，24 小时内的手机交接在对话区顶部显示「手机端最近在… · 有未发送草稿（N 字）· 待处理」+「在桌面继续 / 忽略」；继续时先写入该会话的 `state.composerDrafts` 再切会话（不覆盖电脑已有不同草稿），随后清除交接；忽略记录 `gm.handoff.dismissed.v1` 并清除交接。
- 断连提示：手机端 `#net-banner` 在 WS 断开 / 重连时显示「连接已断开，正在重连（第 N 次，约 X 秒后）…」+「立即重连」；恢复连接后收起并 toast「已重新连接」。
- 手机端能力范围仍遵循设备页「手机能做什么 / 请在电脑上完成」清单；新增手机可调用的后端路径必须登记在 `domain/mobile/policy.ts` 白名单。

## 4. 门禁与维护

- `node scripts/check_ux_gates.mjs`（UX 回归门禁，发布前必跑）：原生弹窗 0；首屏脚本预算（`MAX_FIRST_SCREEN_KB = 1750`）与单脚本上限（`MAX_SINGLE_SCRIPT_KB = 430`）；静态 `.modal` 必须具备 `role=dialog` + `aria-modal=true` + 可访问名称；所有 `role=dialog` 必须有可访问名称；无正数 `tabindex`；`#sr-status` / `#sr-stream` 读屏区域存在；懒加载空 catch 0；统一浮层接入；术语检查；P2 可访问性 / 性能 / 交接资产存在性（图谱摘要、图表数据表、流式节流播报、页面轮询与分页上限等）。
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
