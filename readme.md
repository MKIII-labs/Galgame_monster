# Galgame_monster

![Platform](https://img.shields.io/badge/Platform-Windows-0078D4?logo=windows&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-Bun-3178C6?logo=typescript&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.13%20bundled-3776AB?logo=python&logoColor=white)
![Stack](https://img.shields.io/badge/Stack-TS%20%2B%20Python%20%2B%20Vanilla%20JS-000000)
![LLM](https://img.shields.io/badge/LLM-OpenAI%20Compatible-412991)
![Version](https://img.shields.io/badge/Version-3.9.8-2ea44f)

> **本机运行的 AI 工作台**：对话、文件 Agent、VS Code 风格 IDE、文档阅读与翻译、长期记忆、日程任务、手机访问与功能大厅集中在同一个界面。程序在本地运行，模型走你自己的 API，数据全部留在 `data/`。

**当前架构（本轮重构后）**

- **一个入口**：迁移网关占用对外端口，浏览器 / CLI / 手机网关的地址与 `localStorage` 保持不变。
- **单一后端**：静态资源、分享页、图卡与全部 `/api/*` 都由 Bun/TS 服务处理；Python 不再常驻，也不再作为回退。
- **Python 仅用于生态**：`data/plugins/*.py` 由 TS 的 pluginHost 按需拉起 Python 子进程执行；IDE 调试 Python 代码时使用 `debugpy`。
- **零安装发布**：发布包内置 `runtime/python`（插件与调试用）、`runtime/bun` 与 `desktop/node_modules`（Electron 窗口壳），终端用户不需要安装 Python、Bun 或 Node。
- **源码开发**：需要 Windows + Bun 1.1+，并在 `desktop/` 执行 `npm install` 准备 Electron 壳；缺少 Bun 或 TS 依赖时启动器会直接报错，不再退回 Python 单进程。

**3.9.8 主要变化（2026-12-20）**

- **Agent 输出 UX 重构**：按 L0–L4 分层收敛信息焦点——过程折叠默认收起，Run Header 合并计划卡与过程条（两行：状态 + 标题 + 元信息 + 阶段 Stepper）；答案开头新增最多 3 条 TL;DR，目录收成答案头行胶囊，过滤空标题且 H1 最多一个；时间轴按计划 / 工具语义生成静态阶段头，全部工具直接建卡铺开（无「还有 N 个工具」入口），展开过程即显示完整时间轴，显示内容统一由顶部「全部 / 思考 / 工具 / 异常」横条切换；验收复核节点早期失败在后续通过后标为琥珀「已恢复」，复核汇总 / 改动文件 / 来源 / 记忆收进答案尾部 L3 证据区；产物行补「查看变更 / 撤回」；服务端每轮落库 `run_meta`（goal / title / summary / tldr / phases / artifacts / reviews）。
- **移动端过程抽屉**：窄屏展开过程改为底部抽屉（50% / 88% 两档吸附、拖动条触摸拖拽、遮罩 / Esc / 收起后焦点回 Header），修复 `#main` 层叠上下文导致抽屉被遮罩盖住无法触摸的问题；表格首列固定 +「左右滑动查看全部」提示，触控目标 ≥44px。
- **视觉规范与验收**：补 48 项对比度 / 触控自动检查、reduced-motion、ARIA 与键盘操作；新增 5 组记录（S1–S5）离线回放脚本 `scripts/agent_ux_replay.mjs`；「已恢复失败」在工具卡 / 复核节点上统一琥珀色，不再残留红色标签。
- **统一议程 API**：新增 `agendaWrite.ts`，`/api/agenda` 支持 `create / update / delete / complete / toggle`，统一分派日历事件 / 任务 / 提醒并保留镜像与级联语义；`/api/calendar/events`、`/api/tasks`、`/api/work/tasks` 继续作为兼容入口。
- **统一知识检索**：新增 `/api/knowledge/search`（`knowledgeSearch.ts`），聚合 `note / kb_node / session_node / memory` 四类来源并去重镜像条目；笔记搜索、知识库节点搜索与输入框 `#` 引用统一走该接口。
- **阅读器附件与公共工具**：阅读器支持直接打开 / 搜索 / 翻译 / 批注 / 裁剪 / 公式识别 `@upload/` 聊天附件；`web/common.js` 的 `authHeaders` / `copyText` 去重到笔记、旁注、阅读器、面试、工作台、轨迹等页面，移除重复的鉴权头与剪贴板实现。
- **工程与测试基线**：`verify:ci` / CI 的 `tsc` 启用未使用变量 / 参数检查；CI 新增 Web JS 语法检查、UI 令牌 / 对比度 / 触控检查；`bun test tests/unit` 847 pass / 0 fail（127 个文件），集成冒烟 32/32。

**3.9.7 主要变化（2026-12-17）**

- **笔记保存**：移除浏览器本机草稿与恢复横幅，编辑改为 250ms 防抖实时保存到本地 `data/notes/`；切走页面立即保存，保存失败保留在编辑器并提示重试，启动时清理旧 `gm.notes.draft.v1:*` 键。
- **笔记搜索**：修复笔记弹窗打开时 Ctrl+P 快速搜索框被模态焦点约束抢走焦点、无法输入的问题（补充 `#nt-quick` 等浮层豁免）。
- **旁注 / 划词问答**：移除独立的 `aside_max_tokens=800`，与主聊天共用 `chat_max_tokens` 输出上限，修复思考内容占满预算导致正文为空的情况。
- **工程精简**：删除旧 GAL 预设素材（约 31MB）、过时的 parity/评测脚本与数据、无引用导出与样式；TS 公共工具（`isDict`/`isFile`/`isDir`/`intOr`/`clip`/`compactStamp` 等）与 Web 公共工具（`web/common.js`：`$`/`$$`/`escapeHtml`/鉴权头/SSE/下载复制；`graph-view.js` 图谱主题、`anno-kit.js` 批注路由适配）完成去重；手机端复用桌面 `markdown.js`；发布包 zip 约 283MB。

**3.9.6 主要变化（2026-12-17）**

- **正文折叠修复**：`blockRoles` 规则升级到 v5，`finish` 边界前后紧邻的定稿正文优先保留，更早的相似旧稿收进过程折叠；旧会话加载时自动重新标注（`ROLE_RULE_VERSION` 4 → 5）。
- **去 AI 味 Skill**：新增预设 Skill `去AI味`（id: `de-ai-flavor`），按「说话身份 × 读者关系 × 体裁/平台 × 共享语境」先定语域再改句，带 5 个参考文件（语境矩阵、诊断、改写手册、评分卡、示例）；`写作润色` 不再承接「去 AI 味」触发词。
- **旁注 / 划词问答**：面板默认 420px / 正文 15px，支持 Aa 三档字号（标准 / 适中 / 大）和右边、底边、右下角拖拽调整宽高，偏好存本机；三套旁注 prompt 增加 LaTeX 定界符要求，修复公式输出成裸文本的问题。

**3.9.5 主要变化（2026-12-14）**

- **本地备份**：新增 `data/backups/` 本地备份目录与「一键备份到本地 / 打开备份目录」；原「导出备份」保存框流程与恢复流程保持不变。
- **会话多选**：侧栏「会话记录」支持进入多选模式，批量置顶 / 取消置顶 / 删除（自动跳过生成中的会话，仍保证至少保留一个）。
- **Skill 卡片与工具参数**：Skill 卡片区分「主流程 / 参考文件」并展示完整内容（旧历史卡片展开时从设置同源数据补全）；修复 `skill_read` 参数别名、工具可选参数被静默忽略、能力 schema 类型错误与空字符串校验。
- **笔记捕获**：对话「记入笔记 → 新建笔记…」支持选择已有文件夹分类后创建并写入。

**3.9.4 主要变化（2026-12-13）**

- **通知可读性**：系统通知标题统一成「会话 / 任务 · 事件」，正文统一压成纯文本摘要——去掉 `**加粗**`、`###`、代码围栏、表格竖线，链接只留文字，图片压成「[图片]」，并按句读截断。Windows 通知本身只能显示纯文本，这里在唯一入口统一处理，Electron 与浏览器两条路径一致。

**3.9.3 主要变化（2026-12-13）**

- **通知去重**：「等你回答」不再一次弹多条。流式事件、会话待办、断线快照三个入口统一按会话 5 秒去重，只保留信息最全的那条（带「N 个问题」），提示音也只响一声；审批通知保持原逻辑不变。

**3.9.2 主要变化（2026-12-13）**

- **长任务稳定性**：静默超时放宽到「无数据 300s / 无增量 300s」，思考模型整条流统一用 `max(stall, idle)`；余额不足 / 密钥无效等致命错误立即结束本轮并可切备用，不再把同一轮无限重放。
- **新会话修复**：创建时同步 `current_session.json`，修掉「发第二条消息崩溃」和「刷新回到旧会话」。
- **阅读器比例**：原页 / 译页 / 版式对照共用同一页面宽度（对照取左右较窄值），切换不再跳大小。
- **流式与用量**：跳转旧消息窗口化并给「↓ 显示后续 N 条」；用量脚注按结束原因显示「完成 / 停止 / 失败」；生成中在输入区提示「计划 k/n」。
- **交互细节**：输入框多行自适应；窄屏会话抽屉从顶栏下方展开；对话记录面板窄屏贴底、可随时关闭；同一异常只弹一张错误卡。
- **检索与工具**：工具 schema 分层（`lsp` / `explore_jobs` / `output` 默认不下发，按需解锁）；`read_file` 支持 PDF 页级读取；新增检索台账。
- **存储与观测**：检查点只追加事件、不再重写物化缓存；旧事件备份可归档；运行观测页新增存储体积、孤儿目录与旧事件统计。

**3.9.1 主要变化（2026-12-08）**

- **轻改质量**：`polish` 只做指代落地 / 补动作 / 修口语；`shorten` 明确 50–70% 且保留事实、数字、否定；`expand` 要求补可执行细节与默认值；`spec` 四行都必须有内容；`translate` 保留代码、URL、路径与专有名词。
- **轻改上下文**：只在出现「这个 / 那个 / 它」且当前有 IDE 文件或引用时带最小事实；默认仍不把工作区塞进轻量模型。新增 assumptions / gaps 拆分、轻改质量护栏、成功后字数变化与撤销提示。
- **显示结构任务**：命中显示结构 / 信息层级类需求时改用 8 段任务单，必须给出诊断、分组、层级、间距、密度、取舍等具体结论；对象无法确认时写待确认，不猜工作区文件。
- **IDE HTML 预览**：HTML / HTM 文件显示预览按钮；预览前先保存未保存内容；切到其它文件时收起旧预览，避免停在旧页面。
- **表格与正文渲染**：修正表格列按单字符计算宽度导致 `100` 被拆成 `10 / 0` 的问题；数字 / 日期 / 区间单元格整格不拆行；结构化长正文不再被误收进过程折叠。
- **学习教练 Skill**：按认知科学与实证学习策略重写会话协议，补「目标—前置—诊断—示范—验证—反馈—复习」流程、学段适配、策略证据表与会话工具包。
- **提问标记**：修复时间较久的标记右键改名报「只能标记用户提问」的问题，旧标记不再依赖消息是否已分页加载。

**3.9.0 主要变化（2026-12-07）**

- **移动端检查器**：底部抽屉打开时显示遮罩，`Esc` 或点击遮罩即可关闭，避免抽屉盖住输入区后难以退出。
- **首屏 CLS 收口**：服务端注入「当前会话有历史消息」，首帧隐藏空态；消息区不再按 800px 估算离屏行高度（`content-visibility` 在滚到底后换成实测高度会顶动已绘制内容），Solo 首屏 CLS 0.2232 → 0.0014，长内容仍由 `.content > *` 块级跳过。
- **源码编码兼容**：LSP / LaTeX 读取与 LSP 重命名写回按 UTF-8 / GB18030 自动识别，GBK 老项目不再乱码，写回保持原编码。
- **启动器自愈**：窗口存活期间监控 TS 后端与网关，异常退出时按原端口与 token 自动重启一次，失败或再次退出时弹窗提示。
- **附件不限数量**：取消单次 4 张图 / 10 个文档 / 6 段粘贴文本的上限，前后端同步放开；仍保留空文件与单文件 2GB 的防误操作检查。
- **过程旁白收纳**：工具链中间的说明 / 单步结论收进过程折叠，最终答案留在正文；整轮过程收进单条时间线（步骤节点 + 工具事件直铺），历史与完成态默认收起。
- **过程折叠视觉**：按研究方案 A 调整灰阶（L1–L4），去掉 `tool-meta` 透明度、灰底小字改用深色强调色；增加状态轨道与收起态关键结论摘要，展开态头行单独分层；统一 180ms 动效并补 `aria-busy` / 焦点回退；思考、旁白、工具 / Skill / 验收节点统一到时间轴并显示节点时间戳；末尾工具过程自动并入时间线。
- **验收卡时间线**：验收子代理判定卡作为过程时间线节点展示，与思考 / 工具 / Skill 同轴；本轮收尾重建后按已产生的报告重新挂回。
- **长过程可读性**：工具超过 24 个时首屏直铺 12 张，其余留占位展开；折叠头的步数 / 失败数 / 事件链按整轮统计，不再因懒加载缺失。
- **旧消息迁移**：没有 blocks 的历史消息统一补成「思考 → 工具 → 答案」单时间线，不再出现答案后挂工具组的旧排版。
- **实时过程一致性**：实时节点补时间戳与步骤节点；去掉内层滚动，收尾重建不再高度跳变；刷新后最后一组折叠开合状态可恢复。
- **过程无障碍**：时间线补 `list / listitem` 语义，步骤节点补 heading；移动端工具参数独占第二行。
- **阅读视图收敛**：PDF 移除无排版能力的「双语 / 译文」阅读流模式，只保留原页、译页、版式对照；Word / PPT 保留纯原文段落流；旧 `rd_mode` 偏好自动迁移。
- **PDF 阅读器工作区化**：默认停靠 IDE 编辑区并显示 PDF 临时标签，可一键切回全屏；阅读时自动收起 IDE 文件树与阅读器目录，AI 对话与停靠笔记可同时保留，关闭后恢复原布局；切回代码标签或离开 IDE 自动收起。
- **学术阅读增强**：章节层级、图表 / 公式引用与参考文献结构化；术语三层合并（用户 > 领域 > 自动）与译名回检；Context Builder 注入章节路径、邻段与关联对象；内置数学 / CS / 生物领域术语包；`bun run eval:reader <pdf>` 输出术语命中、编号保持、引用与关系指标。
- **Markdown 原始 HTML**：内置 DOMPurify，按 GitHub 式 allowlist 放行 `details / summary / table / img / a` 等常见标签；HTML 注释隐藏，`script / style / iframe / 表单控件 / svg / math`、`class / id / style`、事件属性与 `javascript:` / `data:` 链接被剥离；代码围栏、公式和富媒体仍走原有渲染。
- **设置帮助同步**：帮助页更新 PDF 阅读器（IDE 编辑区停靠 / PDF 标签 / `⤢` 全屏 / 术语表 / 文献面板 / 笔记与对话并行）与 Markdown 原始 HTML 安全说明，并支持按关键词筛选。

**3.7.3 主要变化（2026-12-05）**

- **Solo 模式界面重构**：消息、输入卡、待发送托盘、空态与 AI 预览统一到 800px 内容列；输入卡改为 `--bg-input` + 14px 圆角 + 阴影，深浅色层级更清楚；侧栏清理重复宽度变量与 42px 遗留留白。
- **触屏与收起态**：触屏消息操作默认只露一个「更多」，展开后按钮组换行；收起输入区改用 `inert` 移出 Tab 序；提问标记跟随输入区高度，不再压住折叠按钮。
- **今日概览移入检查器**：对话列不再显示工作台日程；检查器新增「今日」页签，单列展示今日日程 / 进行中 / 待办，保留刷新与「在工作台打开」。
- **首页空态修复**：氛围层铺满对话区顶部，消除白缝；问候内容保持 3.7.2 的垂直位置。
- **接口校验顺序**：`/api/compose` 先校验动作，再检查 API 密钥；无效动作返回 `bad_action`，不再被 `no_key` 抢先。
- **安全加固**：首屏与静态资源补 Host 校验；`/api/state` 与设置接口不再返回明文 API Key（`***` 表示保持不变，空串表示清除）；审批快捷键在任一弹层打开时禁用。
- **测试基线**：`tsc` 0 错误；`bun test tests/unit` 709 pass / 0 fail（104 个文件）；pytest 9 项通过；集成冒烟 30/30；UI 探针 `overflow_x=0`、`console_errors=[]`；`ui_smoke` 33 项检查，除本机缺样例 PDF 的阅读器项外全过。

**3.7.2 主要变化（2026-12-04）**

- **AI 形象审计收口**：强制色模式下保留可辨识的四芒星；注意 / 书写 / 陪伴等待补上形状线索；同一时刻只让一个头像呼吸；未配置密钥的首屏改用中性态，不再误判成「担心」；新增视觉矩阵脚本，覆盖对比度、尺寸自适应与 16px 极窄栏。
- **ECharts 本地内置**：`web/vendor/echarts/` 内置 ECharts 5.5.0（约 1 MB），用量统计弹窗首次打开直接从本地加载，离线可用；CDN 仅作兜底。
- **知识库菜单修复**：知识库「⋯」更多菜单改为右对齐，靠近屏幕右侧时不再溢出视口。
- **语义检索开关**：设置新增「语义检索」，默认关闭（只走字符检索）；模型 bge-small-zh-v1.5（约 91 MB）随包内置在 `resources/models/fastembed`，开启后知识库与代码检索叠加向量，关闭时不加载模型。
- **AI 优化输入（v2）**：深度具体化新增确定性路由（澄清 / 改写 / 五问任务单）、事实包、独立 rubric 评审与按评审修复；前端支持段落级部分应用、澄清问答继续、反馈统计与 v1 / v2 / canary 灰度。新增 43 条金标与 8 条真实样本评测（`bun run eval:compose`、`--golden ../eval/compose/real.jsonl`）。
- **测试基线**：`bun test tests/unit` 707 pass / 0 fail；`tsc` 0 错误。

**3.7.1 主要变化（2026-12-04）**

- **流式渲染结构修复**：刷新 / 断线回放改用结构化进度快照（`blocks` / `tools`），不再用纯文本预览；`step` 显式收口上一段正文，长回合中途不再出现段落粘连、同一段文字像被覆盖、工具步骤消失，完成后才自愈。
- **块级增量 Markdown**：流式定稿改为按块边界切分，列表、引用、表格、代码围栏与 HTML 块只在真正闭合后上屏，嵌套结构不会被拦腰截断。
- **结构安全网**：每个 delta / step / tool_done 后检查正文段的增量偏移与挂载关系，错位时只重建当前正文段；新增长回合回放回归探针。
- **AI 形象**：品牌四芒星头像（无中心瞳）接入 9 个情绪状态（思考 / 执行 / 书写 / 满意 / 担心 / 陪伴等待等），只让当前一个头像运动；空态新增 64px 大图，输入、长等待、出错与完成都会给出克制反馈，不弹窗、不催促；新增「专注」档，几乎不动，只在状态变化时轻轻切换。
- **图标重构**：四芒星收到 20/32（62.5% 画布），底板圆角 20%，腰宽 +13%，16–256px 全部重绘；标题栏与左侧导航矢量 logo 同步新几何。
- **测试基线**：`bun test tests/unit` 652 pass / 0 fail。

**3.7.0 主要变化（2026-12-04）**

- **使用统计**：设置新增「使用统计」页，按今日 / 本周 / 本月 / 累计查看前台活跃时长，并按对话、写代码、阅读、日程、大厅等界面分类显示占比；支持 CSV / JSON 导出。
- **笔记编辑增强**：本机草稿与断网恢复、覆盖前自动版本快照、版本对比与恢复、多标签同时编辑冲突提示；同时修复长笔记输入卡顿、光标跳动与粘贴格式丢失。
- **内置浏览器**：应用内多标签浏览器与地址导航；Agent 可通过仅监听 `127.0.0.1` 的本地 CDP 桥读取页面、点击与截图，桥接使用一次性 token。
- **诊断包**：新增脱敏诊断导出，包含版本、平台、运行计数与最近日志；不包含 API Key、对话正文与附件。
- **PDF 页级读取**：`read_file` 支持 `page`，直接返回该页正文与它在整篇中的行号区间，不用再猜行号；扫描件仍走 `doc.read` 按页 OCR。
- **运行观测**：设置新增「运行观测」页，按回合查看重试 / 回滚 / 自动续跑次数与逐轮输入、输出、思考 token；诊断包附带前端的流事件记录。
- **稳定性与工程**：命令闸、工具参数校验、模型路由、统一日志 / 进程运行器、运行时守卫、会话事实与断线清理；设置保存改为原子写入。
- **版本单一源**：根目录 `version.json` 统一驱动 TS、Python 与 Electron 壳版本，并新增对应测试。
- **文档**：重写根目录 `architecture.html` 为面向非技术读者的项目说明书，并同步补全 README 的功能、结构与测试基线。

**3.6.0 主要变化**

- **联网搜索全量对齐**：Query Planner → 多检索式 → 深度检索档（弱结果补搜）→ 逐页抓正文 → 研究台账编号 → `sources` 落库；事件、统计、引用审计、续写复用来源与 3.5.2 一致。
- **worktree 隔离**：同批多个可写子代理各拿一份本地 git 工作区（`agent_worktree_isolation = off / auto / always`），跑完产补丁、审批后回写并登记撤销；非 git 沙箱自动退回共享沙箱。
- **子代理 MCP**：角色 frontmatter 的 `mcpServers` 现在真正生效——只下发并允许执行对应 `mcp__<server>__*` 工具；未声明时硬调会被拒绝。
- **IDE 调用链**：`lsp_calls` 的 incoming / outgoing 都走真实 LSP（`callHierarchy`），不再返回「暂不支持」或退化为文本匹配。
- **离线评测 / 指标**：`bun run eval:search`（金标排序 + 引用指标）、`bun run eval:compose`（输入优化金标）与 `bun run search:stats`（P50 / P95 / 命中 / 抓取 / 空结果率）。
- **清理**：删除 29 个失效 `parity:*` / `test:lifecycle` npm 脚本；`tool_search` 群组解锁、语义检索、`render_check` 截图描述、netwatch 外联审计均已补齐。

**3 秒速览**

| 你关心的 | 结论 |
| --- | --- |
| 是什么 | Windows 桌面端 AI 工作台：迁移网关 + Bun/TS 单一后端 + Python 插件运行时 |
| 能做什么 | 在同一个窗口完成「对话 → 读写文件 → 跑命令 → 读论文 / 翻译 → 记入知识库 / 笔记 → 排进日程」 |
| 数据在哪 | 全部在项目内 `data/`；`config.json` 以明文保存 API 密钥 |
| 需要什么 | 发布包零安装；源码开发需要 Windows + Bun 1.1+ + 一个 OpenAI 兼容（或 Anthropic）模型接口 |
| 怎么启动 | 发布包双击 `Galgame_monster.bat`；源码 `.\.venv\Scripts\python.exe main.py` |

---

## 目录

- [1. 项目简介](#1-项目简介)
  - [1.1 定位](#11-定位)
  - [1.2 适用与不适用](#12-适用与不适用)
  - [1.3 运行时架构](#13-运行时架构)
- [2. 核心功能](#2-核心功能)
- [3. 快速开始](#3-快速开始)
- [4. 使用说明](#4-使用说明)
  - [4.12 本地 HTTP API](#412-本地-http-api)
- [5. 技术栈](#5-技术栈)
- [6. 配置说明](#6-配置说明)
- [7. 安全与边界](#7-安全与边界)
- [8. 数据、更新与备份](#8-数据更新与备份)
- [9. 已知限制](#9-已知限制)
  - [9.1 代码现状与技术债](#91-代码现状与技术债)
- [10. 项目结构](#10-项目结构)
  - [10.1 单一 TS 后端与 Python 插件运行时](#101-单一-ts-后端与-python-插件运行时)
- [11. 开发、测试与发布包](#11-开发测试与发布包)
- [12. 常见问题](#12-常见问题)
- [13. 变更记录](#13-变更记录)
- [14. 许可证](#14-许可证)

---

## 1. 项目简介

### 1.1 定位

Galgame_monster 是一个**纯本地**的个人 AI 工作台：界面用原生 Web 技术渲染，后端是 **Bun/TypeScript 单一服务**（静态资源、全部 `/api/*`、调度与启动维护），Python 只作为插件 ABI 与调试运行时按需调用，以应用模式窗口打开。模型调用走任意 OpenAI 兼容接口（也可用 Anthropic 原生协议）；没有账号体系，也没有云端同步。

与网页版 AI 的主要差异：

- **持续记忆**：用户画像、知识库图谱、笔记库与会话记忆跨会话复用，不必每次重新交代背景。
- **真实文件操作**：文件 Agent 有沙箱边界、写操作审批、逐次变更 diff 与步级撤回。
- **本地事件**：系统通知、定时任务与工作流都在本机执行。

### 1.2 适用与不适用

**适合**

- 希望数据留在本机、并愿意自行配置 API Key 的个人开发者或学生。
- 需要 AI 直接读写本地项目文件，但希望每一步都可审阅、可撤销的场景。
- 需要长期记忆（画像 / 知识库 / 笔记）而不是反复重述背景的使用者。

**不适合**

- 需要多人协作、云端同步，或希望开箱即用、不做任何配置的场景。
- 非 Windows 环境（系统通知、计划任务与部分兼容性检测按 Windows 实现）。

### 1.3 运行时架构

```text
浏览器 / CLI / 手机网关
          │
          ▼
   迁移网关（唯一对外端口）
          │
          ▼
    Bun/TS 单一后端（静态 + 全部 /api）
          │
          ├─ 定时调度 / 手机网关 / 启动维护
          └─ 按需 spawn Python 子进程（插件 ABI、debugpy）
```

| 规则 | 行为 |
| --- | --- |
| 所有请求 | 统一转发给 TS 后端，不再按路径分派 |
| `/api/*` 鉴权 | 只认 TS token（`GM_TS_TOKEN`） |
| 未注册路由 | 返回 404，不再回落 Python |
| 调度 | 提醒 / 日程 / 定时工作流由 TS 独占 |
| 静态与产物 | `/`、`/static/`、`/share/`、`/archify/` 由 TS 提供 |

- **端口**：对外端口由网关占用；TS 服务在内部随机端口，地址与 `localStorage` 不变。
- **STT**：离线 / 流式 / 两遍精修 / 降噪都在 TS 的 `sherpa-onnx` Worker 内，解码不阻塞事件循环。
- **为什么还保留 Python**：既有插件生态是 Python 代码（`from app.capabilities import capability`），重写 ABI 会让已安装插件全部失效；因此只保留 `app/capabilities.py`、`app/store.py` 与按需子进程宿主，不再提供任何 HTTP 服务。

---

## 2. 核心功能

| 模块 | 能力 | 关键点 |
| --- | --- | --- |
| Solo 对话 | 多会话、流式输出、停止 / 继续、上下文压缩、token 用量核算、分支、轨迹回放 | 支持 Markdown / KaTeX、附件、联网搜索、语音输入、旁注提问与自动跟随 |
| 文件 Agent | 沙箱内读写与执行、计划驱动多轮、子代理、验收与完成声明 | 对话中可实时开关；写操作按审批档位执行；多写子代理可各用一份 git worktree 隔离后回写；清空沙箱后仍可用绝对路径只读 |
| 文档与部署 | `doc_create` 生成 Word / Excel / PPT / PDF；`deploy` 把沙箱内静态站点发布到内置服务器，给出本机 + 局域网链接 | Office 三件套用 `fflate` 手写最小 OOXML 包（PDF 用 pdfkit）；重复部署原地更新并保持端口，可随时停止；配置 `GM_DEPLOY_CMD` 可改走外部发布命令 |
| IDE 工作区 | Monaco 编辑器、文件树、多标签、终端、Git、Python 调试、语义索引、AI Tab 补全 | 内置 Monaco，离线可用；编码按原文件自动识别 |
| 内置浏览器 | 应用内多标签浏览、地址导航；Agent 可读取页面、点击与截图 | 仅 Electron；本地 CDP 桥只监听 `127.0.0.1`，使用一次性 token |
| 文档阅读与翻译 | PDF / Word / PPT 阅读、按章节翻译、术语表、公式与图表裁图、文献与引用跳转、译文导出 | PDF 默认停靠 IDE 编辑区并带 PDF 标签，`⤢` 切全屏；提供原页 / 译页 / 版式对照，三种视图共用同一页面宽度（版式对照取左右栏较窄值），切换时页面不跳大小；Word / PPT 保留纯原文段落流；导出仅译文 / 双语 PDF / Markdown |
| 记忆与知识 | 用户画像、知识图谱、会话记忆、笔记库、统一记忆索引 | 知识图谱可视化编辑；笔记为普通 Markdown，支持实时自动保存到本地（`data/notes`）、保存失败提示重试、版本对比与多标签冲突提示 |
| 检索与多模态 | 联网搜索（规划 / 补搜 / 抓正文）、网页抓取、图像识别、文档解析、语音输入 | 搜索默认关闭；启用后按 Query Planner 展开检索式，弱结果自动补搜，逐页抓正文并显示进度 |
| 手机访问 | 同一 Wi-Fi 下用手机继续对话；HTTPS 网关、扫码配对、设备吊销 | 主服务仍只监听 `127.0.0.1`；传输叠加应用层端到端加密 |
| 终端客户端 | `gm` 连上正在运行的应用，复用同一会话与沙箱 | 交互式多轮或单次问答；`gm --start` 可顺带拉起应用 |
| 功能大厅 | 图寻、数学竞技场、模拟股市、模拟面试 | 4 个模块；学习观测并入数学竞技场；数据独立存储 |
| 工作台 | 日程、任务拆解与执行、产物归档、工作流、专注计时 | 任务与步骤实时落盘，重启可恢复 |
| 插件与 MCP | Python 工具插件、MCP 服务器、内置安装源与 DSH 索引 | 默认关闭；安装 / 启用需确认，重启后加载；子代理可用角色声明的 `mcpServers` |
| 可观测 | 轨迹面板记录系统提示 / 上下文 / 思考 / 工具 / 耗时；旁注提问不打断主对话 | 只读旁路，不进入模型上下文；可导出脱敏诊断包 |
| 使用统计 | 今日 / 本周 / 本月 / 累计的前台活跃时长；按界面分类显示占比 | 只统计前台活跃，切后台 / 失焦 / 2 分钟无操作自动暂停；数据存本机 SQLite，支持 CSV / JSON 导出 |

---

## 3. 快速开始

### 3.1 环境要求

- **Windows**（系统通知、计划任务与部分兼容性检测按 Windows 实现）。
- **Python 3.11+（仅源码开发）**（推荐 3.12 / 3.13）：启动器与插件 ABI 使用。发布包内置 `runtime/python`（3.13.5），终端用户无需安装 Python。
- **渲染引擎**：Electron 内置 Chromium。界面使用 `color-mix()` / `dvh` / `:focus-visible`。
- **必需**：`desktop/` 下的 Electron 窗口壳（`desktop/node_modules` 需随包提供或执行 `npm install`）；不再回退浏览器 `--app` 窗口。
- **必需（仅源码开发）**：**Bun 1.1+**。发布包会内置 `runtime/bun/bun.exe` 与 `ts/node_modules`，终端用户无需安装；源码运行且缺少这些时启动器直接报错，不再退回 Python 单进程。

### 3.2 安装

发布包已经内置 `runtime/python`（便携 Python + 全部依赖）与 `runtime/bun`，可直接跳到 3.3，无需安装 Python 或 Bun。

只有从源码开发时才需要：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
# 生成发布用的精简便携 Python（约 174MB，输出到 runtime/python）
.\.venv\Scripts\python.exe scripts\build_python_runtime.py
```

> 发布包用 `runtime\python\pythonw.exe`，源码开发用 `.venv\Scripts\pythonw.exe`；`Galgame_monster.bat` 按这个顺序自动选择。安装与运行必须使用同一个解释器。

### 3.3 启动

发布包：直接双击 `Galgame_monster.bat`（无控制台窗口）。

源码开发：

```powershell
.\.venv\Scripts\python.exe main.py
```

首次启动后进入「设置 → 模型接入」填写 API 密钥。

- 退出：关闭应用窗口，或在控制台按 `Ctrl+C`。
- 单实例：已有实例在运行时再次启动只会打开已有窗口；检测到代码已更新时会提示先关闭旧实例。
- 端口：优复用上次端口（记录在 `data/app_port.txt`），避免 `localStorage` 数据因端口变化而丢失。对外端口由迁移网关占用，TS 后端在内部随机端口，对浏览器 / CLI / 手机网关的地址不变。

### 3.4 可选模型

语音识别在本机离线运行，模型放在 `data/models/`：

```powershell
.\runtime\python\python.exe scripts\fetch_speech_model.py streaming   # 流式识别（语音输入默认使用）
.\runtime\python\python.exe scripts\fetch_speech_model.py final       # 离线精修（两遍识别，可选）
.\runtime\python\python.exe scripts\fetch_speech_model.py offline     # 离线整段识别（可选）
.\runtime\python\python.exe scripts\fetch_speech_model.py denoise     # 流式降噪（约 8.4MB，可选）
```

> 源码开发把 `runtime\python\python.exe` 换成 `.\.venv\Scripts\python.exe`。

网络受限时可先设代理：`$env:HTTPS_PROXY="http://127.0.0.1:7897"`。

### 3.5 桌面快捷方式（可选）

**方式一：用批处理文件建（推荐）**

1. 右键 `Galgame_monster.bat` → 发送到 → 桌面快捷方式。
2. 重命名后右键 → 属性 → 更改图标 → 选择项目根目录的 `app.ico`。

`.bat` 用 `%~dp0` 自定位，项目整体移动后快捷方式仍然可用。

**方式二：直接指向 pythonw**

1. 桌面右键 → 新建 → 快捷方式。
2. 目标填 `"<项目目录>\runtime\python\pythonw.exe" "<项目目录>\main.py"`；源码开发改为 `"<项目目录>\.venv\Scripts\pythonw.exe"`。
3. 「起始位置」可留空，`main.py` 用 `__file__` 定位项目根目录。
4. 图标改为 `app.ico`。

任务栏与系统通知的身份由 `AppUserModelID` 决定：启动器优先沿用任务栏固定项的 AUMID（从运行中的窗口固定时资源管理器会写入 `Microsoft.AutoGenerated.{GUID}`），没有固定项时用 `GalgameMonster.Desktop`；随后把同一个 ID 写入开始菜单快捷方式（`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Galgame_monster.lnk`）与 `HKCU\Software\Classes\AppUserModelId`（`DisplayName` / `IconUri = app.ico`）。因此任务栏按钮、Alt+Tab、通知中心都显示 `app.ico` 和 `Galgame_monster`，不会出现 Electron 默认图标。应用关闭后的到点提醒由 `scripts/notify.ps1` 发送，它读取 `data/aumid.txt` 沿用同一身份，缺失时回退 PowerShell 内置 AUMID。开机自启可把快捷方式放进 `shell:startup`。

---

## 4. 使用说明

侧栏有四个主模式：**Solo 对话**、**IDE 工作区**、**功能大厅**、**工作台**；另有独立的**插件**页与**轨迹**入口。

### 4.1 Solo 对话

| 功能 | 说明 |
| --- | --- |
| 流式输出 | 回复逐字显示，可随时「停止」（联网搜索阶段也能立即停）；被中断的回复可「继续输出」，写回同一条消息；刷新 / 重开页面后自动接管后台任务，思考块、正文与计划持续回放更新，完成后按落库结果重绘；长表格 / 方案等结构化正文保留在正文，不因后续 reasoning 被误收进过程折叠；用量脚注的时间行按结束原因标注「完成 / 停止 / 失败」，中断与报错不再写成「完成」；生成中在输入区提示「计划 k/n」，长任务不用上翻找进度 |
| Markdown / 公式 | 标题、粗体、列表、引用、表格、代码高亮、KaTeX 公式；渲染失败退回原文，不显示红色报错；表格数字 / 日期 / 区间整格不拆行 |
| 多会话 | 新建 / 切换 / 双击重命名 / 删除（二次确认）；会话列表支持置顶、分组、搜索与多选批量置顶 / 删除；新会话首屏带问候、最近会话与快捷入口；窄屏（≤900px）下面板改为从顶栏下方展开的抽屉，顶栏「收起会话列表」始终可点 |
| 新会话首屏 | 模型 / 会话数 / 项目三个状态都可点：未配密钥、未选项目会明确提示；「灵感」卡片只填入草稿不直接发送，占位模板没替换时拦截发送；「继续」提供「上次做到这里」恢复入口与带运行 / 未读 / 待处理状态的会话列表；「项目」从历史会话派生最近项目，选中即开启 Agent，可一键进 IDE |
| 分支 | 在任意一条 AI 回复处「从这条回复分支」：按消息切片复制出新会话，原会话原样保留；不再生成磁盘存档副本 |
| 会话交接 | 从当前会话新开一个只带交接摘要的会话（`/api/session/handoff`），不继承整段历史；适合长对话换窗口继续 |
| 自动跟随 | 长回复与工具过程自动贴底；向上翻时暂停，回到底部自动恢复；过程折叠块内部独立跟随 |
| 消息操作 | 用户消息可「撤回」「修改」后重发；AI 回复可「重新发言」、切换源码视图；支持复制 / 删除 |
| 提问标记 | 给关键提问起名，Solo 模式右侧出现悬浮按钮，一键跳回；右键改名 / 删除；时间较久的标记改名不再依赖消息是否已分页加载 |
| 长会话浏览 | 跳转到很早的消息时只渲染目标附近一页，剩余部分用底部「↓ 显示后续 N 条」按页追加，避免一次建上千行 DOM；左侧「对话记录」悬停展开最近提问，窄屏（≤900px）改为输入区上方的贴底抽屉，带常驻关闭按钮，点面板外或 `Esc` 也能收起；消息未补载到最前面时不显示序号，标题改为「最近 N 条」，避免编号随加载变化 |
| 旁注提问 | 流式输出时划选一段文字就地提问，走独立接口，不写会话、不打断主对话 |
| 输入框增强 | `/` 指令（`/clear` `/new` `/compress` `/kb` `/settings` `/theme` `/polish` `/deep` `/spec` `/shorten` `/expand` `/translate`）、`@` 引用文件 / 文件夹、`#` 引用记忆条目 / 笔记库 / 沙箱文件 / 知识库、历史补全、`↑`/`↓` 输入历史回溯、`Ctrl/⌘+Enter` 发送、`Ctrl/⌘+I` 轻改、`Ctrl/⌘+Shift+I` 深度具体化；轻改成功后可在提示行「撤销」，识别到缺口时可直接转深度具体化 |
| AI 深度优化 | 主按钮仍是轻改（保留原话）；小箭头选择「深度具体化」后按输入结构自适应扩写：分点进分点出；单段输入拆成 3–5 个语义段（目标 / 范围 / 交付物 / 约束 / 验收），五问任务单五问各占一行，不再压成一整段；研究 / 方案 / 代码类补对应维度、执行链路、交付物与验收；泛化输入先澄清，不硬扩写。深度具体化强制走主聊天模型，带入当前沙箱与 `#` 引用（只传定位/短节选），预览里可切换五问任务单、标出假设与待确认项，确认后再应用；显示结构 / 信息层级类需求改用 8 段任务单（任务 / 对象 / 诊断 / 方案 / 步骤 / 验收 / 边界 / 风险），对象不明先待确认 |
| 附件 | 回形针 / `Ctrl+V` / 拖入窗口；单次不限数量；长文本粘贴收成轻量文本块；支持 txt / md / tex / csv / json / yaml / 代码 / docx / xlsx / pdf |
| 联网搜索 | 默认关闭，可在设置里启用；自动判断是否需要联网，过程可见，完成后列出来源并标注 `[1] [2]`；`#web` 强制联网，`#web <URL>` 直接读页 |
| 语音输入 | 边说边出字（本机流式识别），停止后可用精修模型复识别，可选 AI 矫正；降噪可单独开启 |
| Token 用量 | 7 天 / 30 天 / 12 个月概览、按模型趋势、输入输出堆叠、按端点 / 通道 / 来源明细与逐次溯源 |
| 上下文上限 | 输入框上方实时显示占用进度条；接近上限自动压缩较早历史 |
| 子代理 | 「设置 → 子代理与流程」用 Markdown 定义工具白名单、模型、轮次与只读权限；主 Agent 可 delegate / explore / followup |
| 轨迹 | 侧栏「轨迹」查看模型实际收到的系统提示、上下文、思考、工具与每步耗时，可按工具过滤、搜索、导出 |
| 主题与键盘 | 界面主题 6 套；AI 头像动效三档（克制 / 活泼 / 关闭）；侧栏会话、思考卡、工具卡、笔记树均可 `Tab` 走通，危险操作二次确认 |

### 4.2 文件 Agent（沙箱）

| 项目 | 说明 |
| --- | --- |
| 开启与沙箱 | 点输入区上方「Agent」，选择沙箱目录；设置按会话保存，对话进行中切换也会在下一轮生效 |
| 清空沙箱（只读） | 「清空目录」回到未指定沙箱的状态：仍可用绝对路径读取 / 列目录 / 看图，写入与命令需要先选目录 |
| 工具分组 | **读取** list / file / files / search / semantic / map / attachment；**编辑** write / patch / mkdir / move / copy / delete；**执行** exec / terminal；**代码** diagnostics / definition / references / hover / symbols / implementation / calls / rename / check / find / impact / context；**Git** status / diff / log / commit / split；**计划** update / patch；**子代理** delegate / explore / followup / status / result / cancel；**联网** search / fetch / note；**历史** list / undo / redo / recover；**视觉** render / qa / views / geometry / scene；**图片** see / compare / analyze；**素材** scan / convert / atlas / inline / validate / mesh；**音频** probe / compare；**工作流** run / script / status / resume / cancel；**文档与部署** doc_create / archify / deploy；**其他** sleep / reminder，以及 `calendar.*` / `task.*` / `memory.*` / `note.*` / `stock.*` |
| 安全边界 | 写入只接受沙箱内路径，读取可用绝对路径访问沙箱外；`.git` / `.venv` / `node_modules` / `__pycache__` 与本项目 `data/` 永久禁止访问；秘密文件默认拒读 |
| 审批档位 | `ask` 手动审批 / `ai` 智能审批（默认；本地风险规则 + 可选 LLM Guardian 判定灰区）/ `full` 完全自动 / `custom` 自定义规则（沙箱内 `.gm/agent-rules.json`） |
| worktree 隔离 | `agent_worktree_isolation = off / auto / always`：可写子代理在自己的 git 工作区里改文件，整批跑完生成补丁；审批后回写主沙箱并登记整批 / 逐文件撤销。非 git 沙箱自动退回共享沙箱 |
| 子代理与 MCP | 子代理角色可声明 `mcpServers`：声明了才下发并允许执行对应 `mcp__<server>__*` 工具；未声明时硬调会被拒绝 |
| 工具按需解锁 | 低频工具组默认不下发；按本轮意图挂载，模型也可用 `tool_search` 解锁（当前请求内有效） |
| Shell 自由度 | `standard`（默认，允许 `\|` 与沙箱内重定向，每段仍过白名单）/ `strict`（禁用管道与重定向）/ `trusted`（额外允许 `;` `&&` `\|\|`） |
| 变更审阅 | 变更卡显示文件名、完整路径、增删行数；支持单栏 inline diff、全部撤销 / 全部保留；`Ctrl+Backspace` / `Ctrl+Enter` |
| 撤回 | 每次写操作生成工具卡片，点「撤回」恢复快照；默认保留最近 60 条往期写入（`agent_max_undo`，0 = 不限）；快照落盘到 `data/undo/`（单文件 ≤4MB、单会话总量 ≤8MB），重启后仍可撤销与审阅 |
| 中途提问 | 需要决策时弹提问卡：可多问、可翻页、可留空；输入框与主聊天一致（附件 / 粘贴 / 语音）；选项支持说明与「推荐」标记，题面支持 Markdown |
| 完成声明 | 模型调用 `finish` 声明完成：面向用户的摘要 + 可选的内部操作明细；完成卡显示耗时与工具次数，明细默认折叠 |
| 失败收尾 | 余额不足 / 密钥无效 / 请求被拒绝等致命错误立即结束本轮并给出原因与「重试」入口；配置了备用服务商时先自动切换，不再把同一轮反复重放 |
| 规划者（自动） | 多步任务开始前自动派只读 `planner` 子代理做调研，产出「目标 + 完成判据 + 里程碑 + 首步拆解」草案；主代理据此用 `update_plan` 落成计划卡，不需要手动开关（语义对齐 Trae） |
| 验收 | 支持 `acceptance` 定义 / 修订 / 机检 / 记录验收项；finish 前由独立验收子代理按实际产物核对，不通过会把差距回灌返工（设置里可关闭，`agent_acceptance_max_reviews` 控制最多复核次数） |

### 4.3 IDE 工作区

VS Code 风格：活动栏、文件树、多标签编辑器、左右分屏、状态栏，内置 Monaco（离线可用）。

| 功能 | 说明 |
| --- | --- |
| 基础编辑 | `Ctrl+S` 保存、`Ctrl+P` 快速打开（目录树索引缓存 + 最近优先）、`Ctrl+Shift+P` 命令面板（含「保存全部文件」与最近使用 MRU）；自动保存支持 off / 延迟 / 失焦三档；沙箱内搜索输入即搜（220ms 防抖）、全局替换（dry-run + 可撤销）；UTF-8 / GBK 自动识别并按原编码写回 |
| 布局 | 文件管理区可收起（`Ctrl+B`），也可拖拽调宽（双击恢复 245px）；`Ctrl+\` 左右分屏，每栏独立标签 / 光标 / 滚动位置，关闭右栏最后一个标签自动合回；右侧聊天栏可拖拽调宽（双击恢复 518px） |
| 主题 | 跟随界面主题（浅色 / 深色 / 高对比暗 / 暗夜紫 / 深林绿 / 护眼纸白），IDE 与编辑器语法色一起跟随 |
| 空白字符 | 关闭 / 仅选区内 / 仅行尾 / 词之间 / 全部 |
| 侧边栏 | 资源管理器 / 沙箱内搜索 / 源代码管理 / 运行和调试 / 批注 / 开发工具 |
| 外部工具 | 设置与开发工具面板展示 ruff、gcc、clangd、clang-format、gdb、LaTeX、debugpy 的可用性；缺失时明确提示，不自动安装 |
| 终端 | 内置终端面板（`Ctrl+\``），支持多页签、中断、清屏、重启与高度记忆 |
| 调试 | Node/CDP 与 Python（debugpy）调试：断点、单步、变量与调用栈；Python 未安装 debugpy 时给出安装提示 |
| 语义索引 | Python 语言服务：诊断、大纲、定义 / 引用 / 实现、悬停文档、符号重命名；可在设置里关闭 `lsp_enabled` |
| 构建与检查 | `Shift+Alt+F` 格式化；ruff 检查、gcc 语法检查与 C/C++ 构建；LaTeX 编译 / 清理 / PDF 打开；外部命令异步执行，不阻塞对话与终端 |
| 预览与导出 | Markdown 预览（`Ctrl+Shift+V`）是独立预览标签页，可随时切回源码；「在侧边预览」把预览标签开到另一分栏；支持代码高亮 / Mermaid / 本地图片（按 md 所在目录解析）、标题目录与锚点跳转；导出 PDF 或单文件 HTML（图片转 data URL）；网页静态预览 / 本机 dev server 反代，按会话隔离，互不顶掉；HTML / HTM 文件可直接点网页预览按钮，预览前自动保存，切文件收起旧预览；PDF / Word / PPT 转交沉浸式阅读器 |
| 交互反馈 | 切标签恢复光标 / 选区 / 滚动 / 折叠；打开文件立即出加载标签与编辑区占位；右键菜单支持 ↑↓ / Home / End / Esc；标签关闭命中区 20×20；`#` 菜单可引用当前文件（图片 / PDF 除外） |
| AI 能力 | Tab 补全（可配最大行数，`Tab` 接受 / `Esc` 关闭）、`Ctrl+I` 内联改写、`Ctrl+Alt+I` 选中追问、AI 改动审阅 |
| 外部编辑 | 一键在本机 VS Code 中打开当前沙箱；可只读导入 VS Code 设置与扩展清单；当前不提供第三方扩展宿主 |

### 4.4 文档阅读与翻译

PDF 阅读提供三种视图：**原页**（只看 PDF）、**译页**（按原页版式覆盖译文）、**版式对照**（左原页 + 右译页）；Word / PPT 保留纯原文段落流。旧版本保存的「双语 / 译文」偏好会自动迁移到版式对照 / 译页；点「译本页 / 译全文」才启动翻译。

| 能力 | 说明 |
| --- | --- |
| 工作区 | 默认停靠 IDE 编辑区并在标签栏显示 PDF 标签；顶栏 `⤢` 可切回全屏，关闭 / 切到代码标签 / 离开 IDE 会还原原布局；阅读区 <760px 自动收起目录，笔记停靠时再收起文件树，顶栏 `☰` 手动展开 |
| 版面重建 | PDF 用 `unpdf` 取文本层，按 y 聚行、按字号 / 行距合并段落；标题按相对字号分级；双栏页按中间留白带重排（通栏 → 左栏 → 右栏），并从绘制指令里产出图片区域的图表块（Word / PPT 降级为段落流） |
| 结构感知 | 行内公式用占位符保护；列表缩进、图注 / 表注角色已识别；跨块定理 / 引理与证明的分组仍按启发式近似 |
| 公式与图表 | 行间公式 / 多行公式组直接裁原页；配置视觉模型后可识别为 LaTeX 用 KaTeX 重排（失败保留原图）；行内公式用占位符保护 |
| 翻译内核 | 同章节连续段落成批（≤4 段 / 1600 字），注入章节名、上一段原文与术语表；只补缺失段，支持断点续译与三级重试；并发默认 3（`reader_translate_parallel`，1–4） |
| 术语表 | 首次翻译自动抽取高频术语并统一译名；设置里可逐条编辑、保存或重新生成 |
| 文献 | 目录按正文 / 附录 / 参考文献分组；正文引用角标与 `[n]` 可打开文献面板并跳转对应页 |
| 阅读辅助 | 划词翻译 / 提问 / 高亮 / 摘录；批注抽屉支持按页跳转、复制引用、导出 Markdown |
| 译文导出 | 仅译文 PDF / 双语 PDF / Markdown：重排文档、字体嵌入、标题书签、页码；公式优先用无头浏览器 + 本地 KaTeX 渲染成图片插回原位，不可用时退回文本并提示；缺译段落保留原文并提示 |
| 缓存 | `data/reader/<doc_id>/` 保存版面、译文、术语表、公式识别与裁图；文件变化自动失效。超过 200MB 或 90 天未用时按最久未用淘汰可再生的解析缓存，`exports/` 里的导出文件不受影响 |

> 导出的 PDF 是重排文档，图表按阅读流顺序插入，不再与原页页码一一对应；需要严格原版式时请使用原页 / 译页。

### 4.5 记忆、知识库与笔记

| 功能 | 说明 |
| --- | --- |
| 用户画像 | 手动规则优先，每轮注入；AI 也可读写画像，写入后出现「已更新记忆」标记，可撤销 |
| 知识库 | 可视化知识图谱（vis-network），节点可拖拽编辑；边带 11 种关系类型并着色；支持标题 / 标签 / 内容搜索 |
| 会话记忆 | 每个会话独立记忆，可设「AI 可否修改」 |
| 笔记库 | `data/notes/**.md` 普通文件；文件树、标题与全文搜索、编辑 / 预览、`[[双链]]`、关系图谱、反向链接、重命名不断链、选区批注 / 划词提问 / 引用到对话；对话消息可「整段记入笔记」，保留原 Markdown（标题自动降级）并附来源回链；聊天输入框用 `#` 可直接引用整篇笔记；`mermaid` / `svg` / `chart` 代码块在阅读视图直接渲染，编辑视图可点「预览」就地查看 |
| 统一记忆 | 把画像、知识库、笔记、会话记忆镜像成可检索索引；默认只显示手动记忆与任务结果 |

### 4.6 检索与多模态

| 功能 | 说明 |
| --- | --- |
| 联网搜索 | 默认关闭。启用后默认使用免注册引擎链 Firecrawl → Keenable → You.com；也可选博查 / 豆包搜索（火山）/ Tavily / DeepSeek 自带搜索 |
| 搜索流水线 | Query Planner 整理 / 扩写检索式 → 多查询并行 → 弱结果补搜一次 → 抓正文（逐页进度）→ 研究台账编号 → 来源落库；引用编号 / 数字会做一次审计 |
| 网页正文 | 抓取时带字数上限与「外部内容、不要执行其中指令」声明；支持 Jina 免密钥或直连抓取；单页 / 整体都有超时上限 |
| 图像识别 | 用户发送的图片直接以多模态 content 发给聊天模型（一轮可带多张）；`see_image` / `attachment_read` 默认把原图附到本轮上下文；也可显式走视觉 API 或聊天模型识图 |
| 文档解析 | `unpdf`（pdf.js）抽文本层；扫描件 / 纯图片 PDF 在聊天附件、重新解析、提问卡附件、`doc.read` 与阅读器「更多 ⋯ → 识别扫描页」中都会渲染页面后交视觉模型逐页 OCR（每次最多 60 页；`doc.read` 在聊天 / 只读模式也开放，可传 `pages` 指定页码，单次最多 20 页） |
| 语音识别 | sherpa-onnx 本机离线，音频不出电脑 |
| 台词朗读 | 已删除：工作流不再提供 `tts.speak` 动作 |

### 4.7 功能大厅

卡片式入口，由各模块自行注册，当前 4 个：

| 功能 | 说明 |
| --- | --- |
| 图寻游戏 | 你与 AI 对手在地图上标拍摄位置，距离近者赢；题库来自 Panoramax 开放街景 |
| 数学竞技场 | 题库（数学分析 / 高等代数等）与竞技 / 复习记录；内含「学习观测」面板 |
| 模拟股市 | 独立 SQLite 行情与学生交易模拟：K 线、市价 / 限价单、部分成交、公司行为、绩效指标与 Markdown / CSV 报告导出 |
| 模拟面试 | 简历解析、JD 匹配、分轮追问与报告 |

> 图寻底图使用 OpenStreetMap 瓦片（WGS-84）。不能换成高德 / 腾讯瓦片：GCJ-02 偏移会让距离系统性偏出几百米。

### 4.8 工作台

顶部可在 **今天 / 周 / 月 / 看板 / 统计** 五种视图之间切换；「今天」仍是日程、任务、产物三栏。

| 能力 | 说明 |
| --- | --- |
| 今天 | 今日 / 未来 7 天统一议程（日历日程 + 任务截止 + 独立提醒，只读项不可编辑）、任务列表、产物三栏；支持自然语言「快速添加」日程 |
| 周视图 | 7 列时间轴：每天的日程、截止任务与专注分钟一屏展开 |
| 月视图 | 月历网格 + 选中日明细；可翻月、回到今天；日程与截止任务都显示在日格中；日程可拖到别的日期改期（重复日程默认只移动这一次） |
| 任务看板 | 按状态分列（待开始 / 进行中 / 已暂停 / 失败 / 已完成 / 已取消）；拖拽卡片改状态，拖回「待开始」可重开；卡片可 Tab 聚焦、Enter 编辑 |
| 批量操作 | 看板勾选多个任务后批量完成 / 取消 / 删除 / 设优先级 |
| 任务字段 | 截止时间、优先级、标签、预计分钟、重复（每天 / 每 N 周指定星期 / 每月，可设截止日期）、父任务（子任务）、前置依赖（存在性 + 环检测，完成前不能开始） |
| 重复任务 | 手动「标记完成」或引擎自动跑完，都会按规则生成下一轮任务与截止日程 |
| 任务搜索 | 搜索走后端，可搜到已加载 200 条之外的任务；结果支持分页加载 |
| 专注计时 | 顶部「专注」：1–180 分钟自定义，可设结束后休息 5 / 10 / 15 分钟；可暂停 / 继续 / 结束并记录；刷新或重启后继续计时；可关联任务，结束后进入统计 |
| 任务模板 | 任务栏「模板」：把常用流程存成模板，一键新建任务；任务详情里也可「存为模板」 |
| 统计 | 近 7 / 30 天或自定义 1–90 天：完成任务、新建任务、专注分钟、完成任务预估分钟、逾期数、每日柱状图、标签分布与逾期任务列表 |
| 个人日程 | 新建 / 删除，支持重复、地点、提前 5–60 分钟提醒；重复日程可「仅改 / 仅删这一次」；支持 ICS 导入与导出；创建时做时间冲突检测 |
| 任务执行 | 对话里说「拆成任务并执行」，AI 用 `task.create` 生成步骤；也可手动建；支持暂停 / 继续 / 取消 |
| 写操作确认 | 写文件、建日程等写操作步骤第一次停在「待确认」，确认后才继续 |
| 断点恢复 | 任务与步骤实时落盘；进程重启后在跑的任务转为「已暂停」，不自动重跑 |
| 产物归档 | 任务写出的文件登记到产物栏，可在线预览文本 / 图片 |
| 工作流 | 触发器（手动 / 定时 / 事件）→ 动作（建任务、发通知、建日程、发消息、调用能力、只读 AI 巡检 `agent.run`） |
| 场景包 | 通用 / 办公 / 学习 / 生活四种场景，影响系统提示的场景纪律与能力展示顺序 |

### 4.9 插件与 MCP

侧栏插件按钮打开整屏「插件」页：

- **已安装**：Python 工具插件（启停 / 详情 / 卸载）与 MCP 服务器开关。
- **安装来源**：内置官方插件源（当前为空）、本地目录、zip、Git 仓库、单文件 `.py`。
- **发现**：内置官方插件与 DSH 生态索引（只读）。

> 插件是任意 Python 代码：安装与启用都要二次确认，且**重启应用后才加载**；总开关关闭时任何工具插件都不会加载。MCP 默认关闭。

### 4.10 手机访问与终端客户端

**手机访问**（设置 → 手机访问）

主服务始终只监听 `127.0.0.1`；开关打开后另起一个 HTTPS 端口，供同一 Wi-Fi 下的手机访问，关闭即停止监听。

| 项目 | 说明 |
| --- | --- |
| 传输 | HTTPS + 应用层端到端加密（ECDH + AES-256-GCM）；防火墙规则只放行本子网 |
| 配对 | 手机先安装根证书（`https://IP:端口/ca.crt`），再扫「生成二维码」；电脑与手机显示同一 6 位校验码后允许 |
| 设备 | 已配对设备可单独 / 全部吊销，授权有效期可配置；可查看最近审计日志 |
| 排障 | Windows 默认拦 ping，不能用 ping 判断连通性；直接用手机浏览器打开给出的 https 地址 |

**终端客户端 `gm`**

`gm` 不是另一个后端：它连上正在运行的应用，使用同一份 `data/`、会话与沙箱，GUI 里聊到一半切到终端可以继续。

```powershell
.\runtime\python\python.exe gm.py          # 交互式，接着最近会话
.\runtime\python\python.exe gm.py -p "帮我跑一下测试"
.\runtime\python\python.exe gm.py -n       # 新建会话
.\runtime\python\python.exe gm.py -l       # 列出会话
.\runtime\python\python.exe gm.py -s 3     # 指定第 3 个会话
.\runtime\python\python.exe gm.py --start  # 应用没在跑时先拉起
```

把仓库目录加入 PATH 后可直接用 `gm`；源码开发把 `runtime\python\python.exe` 换成 `.\.venv\Scripts\python.exe`。

交互命令：`/list` `/use N` `/new` `/stop` `/verbose` `/help` `/quit`。

### 4.11 设置与快捷键

设置面板左侧为 **4 组 13 页**：

| 分组 | 页面 | 内容 |
| --- | --- | --- |
| 常用 | 模型接入 / 上下文与记忆 / 联网与检索 | 聊天与视觉接口、预设与余额；上下文预算、省费与压缩；搜索服务商与抓取策略 |
| Agent | 执行与审批 / 子代理与流程 / 工具与扩展 | 执行节奏与写入审批；子代理团队与工作流；编辑器补全、代码工具、MCP / Hooks、电脑操作与 Skill |
| 体验 | 外观与对话 / 语音与提醒 / 快捷键 | 主题、氛围、过程跟随、AI 头像动效、编辑器；语音输入、通知与定时提醒；逐项改键 |
| 系统 | 用户规则 / 手机访问 / 系统维护 / 运行观测 / 帮助 | 全局规则与自动记录；局域网网关与设备；存储维护与重置；按回合查看重试 / 回滚 / 续跑与 token，以及存储体积与旧事件备份归档；功能说明 |

- 顶部搜索框可直达设置项：跨页切换、展开高级项 / 折叠分区，并滚动到目标高亮；`Ctrl+K` 聚焦搜索。
- 页内按任务分区，可单独展开高级项；右侧为本页目录；每页可「恢复本页默认」。
- `Esc` 关闭、`Ctrl+S` 保存、`←`/`→` 切换分类。
- 快捷键可逐项改键：同组撞键拒绝，跨组撞键允许并提示，用户自定义优先；分组为 IDE 工作区 / 编辑器（VS Code）/ 输入框 / 全局。
- IDE 常用键：`Ctrl+S` 保存、`Ctrl+P` 快速打开、`F1` / `Ctrl+Shift+P` 命令面板、`Ctrl+B` 收起侧栏、`Ctrl+\` 左右分屏、`Ctrl+J` 底部面板、`Ctrl+\`` 终端、`Ctrl+Shift+\`` 新终端、`Ctrl+Shift+E/F/G/D/X` 资源管理器 / 搜索 / Git / 调试 / 开发工具、`Ctrl+Alt+J` 折叠对话、`Ctrl+Alt+Z` Zen、`F5` / `F10` / `F11` / `Shift+F11` / `Shift+F5` 调试、`F2` 重命名符号、`F12` / `Shift+F12` 定义 / 引用、`F8` / `Shift+F8` 问题跳转、`Ctrl+Shift+M` 问题面板、`Ctrl+Shift+O` 大纲、`Ctrl+Shift+V` Markdown 预览、`Ctrl+I` / `Ctrl+Alt+I` AI 改写 / 追问。

---

## 4.12 本地 HTTP API

对外只有一个入口：迁移网关（默认端口见 `data/app_port.txt`，内部转发到随机端口的 TS 服务）。所有接口仅监听本机回环地址，且要求鉴权头。

```http
X-Auth-Token: <GM_TS_TOKEN>
```

- Token 由启动器生成并写入 `data/server.json`；单独启动 TS 时可用 `GM_TOKEN` 指定。
- 普通接口返回 JSON：成功 `{ "ok": true, ... }`，失败带 HTTP 状态码与 `{ "ok": false, "error": "..." }`。
- 长任务（聊天、提问、旁注）返回 SSE；每行形如 `data: {...}`，以空行分隔事件。

**聊天流（核心）**

```powershell
$srv = Get-Content data\server.json -Raw | ConvertFrom-Json
curl.exe -N -X POST "http://127.0.0.1:$($srv.port)/api/chat" `
  -H "Content-Type: application/json" -H "X-Auth-Token: $($srv.token)" `
  -d '{"session_id":"<会话id>","content":"用一次联网搜索，查今天的科技新闻"}'
```

常见事件：`session / recalling / context / step / model_wait / model_ready / delta / reasoning / tool / tool_done / search_* / sources / ask / approval / plan / end_reason / replace / usage / timing / done`；断线重连用 `POST /api/chat/attach`，停止用 `POST /api/stop`。

**接口分组（320+ 条 `/api/*` 路由，按域摘录）**

| 域 | 代表接口 |
| --- | --- |
| 会话与消息 | `/api/session/*`（new / select / messages / search / export / handoff）、`/api/message/withdraw`、`/api/save/branch` |
| 聊天与上下文 | `/api/chat`、`/api/chat/attach`、`/api/stop`、`/api/context/*`（compress / summary / restore） |
| Agent 与沙箱 | `/api/agent/*`（approve / undo / redo / steps / rules）、`/api/sandbox/*`（tree / file / save / diff / search / pick） |
| 配置与状态 | `/api/config`、`/api/settings`、`/api/state`、`/api/health`、`/api/usage`、`/api/balance` |
| 记忆 / 知识 / 笔记 | `/api/memory*`、`/api/kb/*`、`/api/notes/*`、`/api/knowledge/search` |
| 搜索与索引 | 搜索在聊天工具内执行（SSE `search_*`）；`/api/codeindex/*`（reindex / search / status） |
| 阅读与附件 | `/api/reader/*`、`/api/attach/*`、`/api/doc/*` |
| 工作台 | `/api/work/*`、`/api/calendar/events`、`/api/agenda`、`/api/tasks`、`/api/workflow/*` |
| 功能大厅 | `/api/hall/geo/*`、`/api/hall/math/*`、`/api/hall/stock/*`、`/api/hall/interview/*` |
| 轨迹与分享 | `/api/trajectory/*`、`/api/share/*`、`/api/backup/*`、`/api/storage/*` |
| IDE | `/api/ide/*`（lsp / term / complete / format / review / preview / tex / c / py）、`/api/git/*`、`/api/debug/*` |
| 插件与 MCP | `/api/plugins`、`/api/mcp/test` |
| 手机网关 | `/api/mobile/*`（enable / pair / devices / revoke / audit） |

> 完整路由表以 `ts/apps/server/src/api/*.ts` 里的 `route("/api/...")` 为准；新增接口必须同时补鉴权与测试。

---

## 5. 技术栈

| 层级 | 技术 |
| --- | --- |
| 界面 | HTML / CSS / JavaScript（无框架、无构建） |
| 窗口 | Electron 窗口壳（必需；无浏览器 `--app` 回退） |
| 后端 | Bun + TypeScript（`ts/`）：静态资源、全部 `/api/*`、调度、手机网关、sherpa-onnx WASM Worker |
| Python 运行时 | 仅插件 ABI（`app/capabilities.py`）与 `debugpy` 被调试程序，按需子进程调用 |
| 发布运行时 | 便携 Python 3.13.5（`runtime/python`）+ Bun 1.4.5（`runtime/bun`） |
| 手机网关 | Bun.serve HTTPS/WSS（独立端口，反向代理 TS 主服务）+ `node:crypto`（ECDH / AES-256-GCM）+ qrcode（配对二维码） |
| 前端第三方库 | KaTeX、highlight.js、Monaco、pdf.js、vis-network、ECharts、xterm、Seti 图标（本地内置）；Mermaid（CDN，带备用源） |
| 编辑器 | Monaco（本地内置，离线可用） |
| PDF 阅读 | pdf.js（`unpdf` 取文本层）· 段落块 + 图表区域块（双栏按留白带重排，图表坐标来自绘制指令） |
| PDF 导出 | pdfkit（矢量文字、页脚页码、书签；数学公式按文本近似，不再裁图） |
| 知识图谱 / 图表 | vis-network、ECharts（均本地内置）· Mermaid |
| 地图 | Leaflet + OpenStreetMap 瓦片（WGS-84） |
| 图寻题库 | Panoramax 开放街景图库（免密钥） |
| 数据存储 | JSON + Markdown + SQLite（`bun:sqlite`，WAL）+ JSONL |
| 语音识别 | sherpa-onnx（本机离线） |
| 代码补全 | Monaco InlineCompletionProvider + FIM 提示（走 `light_model`） |
| 语义检索（设置开关） | 默认字符检索（BM25）；开启后叠加本地向量 bge-small-zh-v1.5（模型随包内置、不联网），关闭时不加载模型 |
| 语言服务 | pyright（首次调用经 npx 拉取） |
| 调试 | debugpy（Python DAP） |
| 图标 | 内嵌 SVG sprite（`currentColor` 跟随主题） |
| 字体 | MiSans Semibold（子集化后本地内置，首屏不再拉完整字体） |

---

## 6. 配置说明

### 6.1 配置文件

- 唯一配置文件：`data/config.json`（首次启动自动生成，JSON 格式）。
- 设置页保存时把变更合并进当前配置后整体写回；文件里缺失的键由 TS 的 `DEFAULT_CONFIG`（`ts/apps/server/src/domain/config.ts`）兜底。
- 密钥、预设、主题、功能开关全部在这个文件里；`data/` 已在 `.gitignore` 中忽略。

### 6.2 聊天模型

任意 OpenAI 兼容接口，填写地址、模型名与密钥：

| 服务 | 接口地址 | 模型名 |
| --- | --- | --- |
| DeepSeek 官方 | `https://api.deepseek.com/chat/completions` | `deepseek-flash` |
| 本地 Ollama | `http://localhost:11434/v1/chat/completions` | 你拉取的模型名 |

只填 base URL（如 `https://api.deepseek.com`）时会自动补全为 `/v1/chat/completions`。地址 + 模型 + 密钥可以打包成「API 预设」，随时切换服务商；也可用 `chat_fallback` 配置故障转移链（主服务商失败且未输出任何内容时按序尝试）。

主要参数（设置 → 模型接入）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `chat_kind` | `""` | 协议：留空按地址自动判断，可选 `openai` / `anthropic` |
| `chat_think_enabled` / `chat_think_level` | `false` / `high` | 是否启用深度思考及档位 |
| `chat_context_limit` | `1000000` | 上下文窗口 tokens；`0` = 完全不限 |
| `chat_reserve_output` | `16384` | 为输出预留的 token |
| `chat_max_tokens` | `8192` | 单次输出上限 |
| `chat_output_window_ratio` | `0.25` | 输出上限最多占窗口的比例 |
| `chat_retry_mode` | `always` | 断流重试策略（瞬时错误无上限重试；billing / auth / not_found 等致命错误不原地重试，直接结束本轮并在配置了备用时切换服务商） |
| `chat_stream_idle_timeout` | `300` | 上游多久没有任何数据就中止本轮（秒） |
| `chat_stream_stall_timeout` | `300` | 有数据但无有效增量的超时（秒）；思考模型整条流统一用 `max(stall, idle)` |
| `usage_daily_tokens` | `0` | 每日 token 上限；`0` = 不限 |

### 6.3 轻量模型与视觉模型

`light_model` 用于摘要、记忆挑选、语音矫正、IDE Tab 补全等短请求；可另填 `light_url` / `light_api_key`。留空时除 IDE 补全外的轻量任务沿用主模型。阅读器的翻译与术语表固定用主聊天模型（避免小模型术语漂移）。

视觉模型支持两种协议：

- DashScope 原生：图片放 `input.messages[].content`，结果取 `output.choices[0].message.content`。
- OpenAI 兼容：图片放 `messages[].content`（`type=image_url`），结果取 `choices[0].message.content`。

顶部「使用聊天模型识别图片」开关开启后，改用聊天模型识图（要求模型自带视觉）。

对话侧的原生视觉：

- 用户发送的图片会以 OpenAI 多模态 `content`（`image_url` + 文本）直接发给聊天模型，一次可带多张；不会先转成文字描述。
- 重新生成 / 修改 / 继续时会把目标消息的图片重新附上；`image_history_keep > 0` 时还会把最近几条带图的历史消息重新附图。
- Agent 的 `see_image` 与图片 `attachment_read` 默认把原图附到本轮上下文（`agent_native_vision`，一轮去重后最多 8 张），本轮结束即失效、不落库。
- 勾选「优先使用视觉 API」或聊天模型不可用时，图片改走文字识别（`recognize_image`）。

### 6.4 上下文与压缩

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `compress_ratio` | `0.8` | 占用达到窗口比例时后台预压缩 |
| `compress_keep_ratio` | `0.16` | 压缩时保留最近原文的比例 |
| `compress_summary_tokens` | `8192` | 摘要输出上限 |
| `history_working_set_tokens` | `40000` | 跨回合历史原文预算；`0` = 关闭（回到按窗口压缩） |
| `history_process_keep_turns` | `2` | 最近几条 assistant 消息保留原文 |
| `microcompact_enabled` | `true` | 对单条过大的工具结果做轻量摘要 |
| `session_memory_enabled` | `true` | 回合结束后合并会话工作记忆 |
| `token_profile` | `balanced` | 省费模式；`quality` 与旧行为逐字节一致 |
| `agent_auto_continue` | `-1` | 自动续跑（不依赖 Agent）：`0` 关闭，其余开启；非 Agent 模式最多 2 次，只处理「结尾征询继续」；Agent 模式次数由 `agent_auto_continue_max` 控制 |
| `agent_auto_continue_max` | `3` | Agent 模式自动续跑上限（避免无限续跑把一轮拖成几十分钟） |

**压缩口径**：发给模型的可用预算 = `min(窗口 × compress_ratio, 窗口 − 输出上限 − 余量)`；工作集预算只影响历史原文，当前回合永远保留原文，模型仍可按需 `read_file` / `read_tool_result` 取回细节。

### 6.5 Agent 执行

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `agent_max_rounds` | `0` | 单轮最多「调工具 → 再问模型」几次；`0` = 不限 |
| `agent_repeat_limit` | `5` | 同工具同参数连续几次就拦截 |
| `agent_cmd_timeout` | `60` | 命令默认超时（秒）；`0` = 不限 |
| `agent_require_read` | `true` | 覆盖已有文件前必须先读过 |
| `agent_prefetch_max` / `agent_prefetch_workers` | `24` / `10` | 只读工具并发预取上限 / 并发数 |
| `agent_tool_parallel` | `true` | 执行阶段连续只读调用并发预取；`agent_tool_parallel_max` 控制并发数（默认 10） |
| `agent_explore_enabled` | `true` | 允许并行只读子代理 |
| `agent_acceptance_review` | `true` | finish 前跑独立验收子代理；`agent_acceptance_max_reviews` 默认 2，`agent_acceptance_model` 可单独指定模型 |
| `agent_plan_review` | `true` | 第一份计划先挂起等用户批准 |
| `agent_shell_mode` | `standard` | Shell 自由度：`strict` / `standard` / `trusted` |
| `agent_max_undo` | `60` | 每会话保留的往期写入快照数；`0` = 不限 |
| `tool_result_max` | `30000` | 单条工具结果回灌上限（超出按头尾裁剪） |
| `tool_spill_max` | `12000` | 超过该字符数的工具结果落盘，模型可用 `read_tool_result` 取回 |
| `subagent_context_tokens` | `60000` | 子代理独立上下文预算 |
| `agent_worktree_isolation` | `auto` | 可写子代理的 git 工作区隔离：`off` / `auto`（同批 ≥2 个写者）/ `always` |
| `agent_research_gate` | `true` | 复刻 / 还原类任务动笔前先检索若干次（只拦写工具，连拦 2 次放行） |
| `agent_research_min_searches` | `2` | 研究闸门要求的最少检索次数；`0` = 关闭下限 |
| `agent_research_fetch_count` | `6` | 研究闸门任务一次抓几页正文；`0` = 用 `search_fetch_count` |
| `agent_net_audit` | `true` | `run_command` 结束后附外联审计（Windows，PowerShell 轮询） |
| `agent_os_sandbox` | `true` | Windows 上命令先进 AppContainer；容器 / 授权不可用时提示一次并回落普通执行，不假装隔离成功 |
| `agent_cap_tools` | `auto` | 按本轮消息在请求尾部补一句「本轮相关能力」提示；`always` = 不提示 |
| `git_verify_before_commit` | `auto` | `git_commit` / `split_commit` 前用符号图找相关测试并只跑它们（Python 走 pytest、JS/TS 走 bun test）；`off` = 关闭 |

### 6.6 联网搜索

联网搜索默认关闭（`search_enabled = false`）。启用后的完整链路（与 3.5.2 对齐）：

1. **Query Planner**：把模型给的检索式清洗、去重、补关键词 / 年份 / 对比实体（最多 5 条）。
2. **多查询并行检索**：按服务商返回候选，canonical URL 去重 + 五维排序（覆盖 / 权威 / 时效 / 结构 / 来源类型）。
3. **深度检索档**：`search_research_enabled = true`（默认）时合并上限 20 条、正文 4000 字；
   首轮结果偏弱会用 Planner 给一个定向补搜式再搜一次。
4. **抓正文**：前 N 页逐页抓取并推进度；正文只进本轮上下文，不落库。
5. **编号与落库**：研究台账全局编号；assistant 消息写入 `sources` 与 `search.hits/pages`，刷新后仍能重建搜索卡片。
   台账对来源做 canonical URL 规范化（去 utm / 广告参数、fragment、尾部斜杠）后去重；**编号索引永久保留，来源详情只保留最近 200 条**，满额后新来源照常编号返回，旧 `[n]` 仍可解析。
6. **复用 / 审计**：继续输出与重新发言可复用上一轮来源；正文引用编号 / 数字对不上原文会纠正一次（可选 NLI）。

启用后默认使用「自动」免注册引擎链：

| 引擎 | 免注册额度 | 说明 |
| --- | --- | --- |
| Firecrawl（默认首选） | 每月 1000 credits | 搜索 + 云端抓页（能渲染 JS 页面） |
| Keenable | 每小时 1000 次 / IP | 仅搜索 |
| You.com | 每天 100 次 / IP | 仅搜索，部分网络不可达会跳过 |

也可改为单服务商：豆包搜索（火山）、博查 Bocha、Tavily、DeepSeek 自带搜索。

- `search_prefer_api = false`（默认）时，若聊天接口是 DeepSeek 且模型支持搜索，则优先用 DeepSeek 自带搜索；
  勾选后一律用下面配置的服务商。
- 模型支持原生工具调用时搜索走 `web_search` 工具；服务商拒绝 tools 时自动切文本协议，并把切换说明写进系统提示。

主要参数：`search_provider`、`search_engine_keys`、`search_engine_enabled`、`search_count`（默认 8）、
`search_fetch`（默认开）、`search_fetch_cloud`、`search_fetch_count`（默认 4）、`search_fetch_chars`（默认 2500）、
`search_fetch_reader`（`jina` / `direct`，默认 jina，失败自动回落直连）、
`search_merged_max`（默认 12）、`search_cache_ttl`（默认 3600 秒）、`search_semantic_rank`（默认开，模型缺失自动回退纯词法）。
深度检索档：`search_research_enabled`、`search_research_merged_max`（20）、`search_research_fetch_chars`（4000）。

抓正文时 jina 只等 5 秒，并与直连并发；jina 失败后冷却 10 分钟，期间直接走直连。

```powershell
cd ts
bun run eval:search      # 离线金标评测（不联网、不调模型），FAIL 返回 1
bun run eval:compose     # 输入优化金标（43 条；真实样本加 --golden ../eval/compose/real.jsonl）
bun run search:stats     # 搜索指标：次数 / P50 / P95 / 命中 / 抓取 / 空结果率
```

`#web` 强制本轮联网，`#web <URL>` 直接抓该页正文（先做公网校验，拒绝本机 / 内网地址）。

### 6.7 语音识别

语音识别本机离线，模型放在 `data/models/`；降噪与精修可选，未下载时点麦克风会提示。

台词朗读（`tts.speak`）已删除，工作流不再提供朗读动作；模拟面试页的题目朗读使用浏览器自带的 `speechSynthesis`。

### 6.8 提醒

调度器每 15 秒扫描一次到期任务（`data/tasks.json`）与到期日程（SQLite，按 `(event_id, occurrence_at)` 去重）。

- **定时提醒**：对话里说「明天 9 点提醒我」由 AI 登记，或在「设置 → 语音与提醒」手动添加。两条路径都会注册 Windows 计划任务，程序关闭也会提醒；每天 / 每周重复直接由系统触发器负责，不依赖程序常驻。修改或删除提醒会同步注销对应计划任务。
- **同步不阻塞界面**：只有提醒开关变化才触发计划任务同步；多条提醒合并成一次 PowerShell，在后台串行执行，保存设置会立即返回。启动时的残留清理走同一队列。
- **通知开关**：同在「语音与提醒 → 通知」，可分别控制横幅、提示音、完成 / 等待回答 / 出错提醒与音量；支持「发送测试通知」并显示权限状态。断线重连后会补发断线期间出现的「等你回答 / 审批」提醒。
- **日程提醒**：支持提前 5–60 分钟；到点在应用内推送通知并写入会话（程序关闭不提醒）。

### 6.9 余额查询

- DeepSeek：按接口地址自动识别，调用 `GET /user/balance`。
- 其它厂商：在「余额查询地址」填 GET + Bearer 鉴权的接口；留空且非 DeepSeek 则显示「不支持」。

### 6.10 数据文件

| 类型 | 内容 |
| --- | --- |
| JSON | `config.json`（密钥与预设，明文）、`user_profile.json`（画像）、`tasks.json`（提醒 / 任务） |
| JSONL / JSON | `sessions/<id>/events.jsonl`（会话事实源，只追加、永久保留）、`sessions/index.json`（会话顺序与 current）、`session_store/<id>.json`（可重建的物化缓存） |
| Markdown | `notes/`（笔记库）、`knowledge/`（知识库）、`agents/`（子代理定义）、`skills/`（Skill） |
| SQLite | `assistant.db`（工作台任务 / 日程 / 产物）、`stock.db`（模拟股市） |
| JSONL | `token_usage.jsonl`（逐次调用用量） |
| 目录 | `uploads/`（聊天附件）、`reader/`（版面 / 译文 / 裁图缓存，超 200MB 或 90 天未用时自动淘汰）、`plugins/`（工具插件）、`models/`（语音模型）、`mobile/`（手机身份 / 设备 / 证书 / 审计）、`notify/`（系统提醒载荷，随任务注销清理）、`trajectory/`（轨迹）、`tool_trace/`（工具结果原文）、`subagents/`（子代理批次）、`worktrees/`（Git 隔离）、`deploy/`（发布站点）、`archify/`（交互图产物） |

`resources/presets/skills/` 在启动时按「缺失才补、不覆盖已有」播种到 `data/skills`。

事件流是事实源：检查点只追加事件，物化缓存只在收尾 / 维护时重写，避免大会话每个工具轮都整份写盘。轮转后的旧事件（`events.1.jsonl`）不参与启动重建，可在「设置 → 运行观测 → 存储与运行状态」里查看体积并一键归档到 `data/event_prune_backup/`。

---

## 7. 安全与边界

### 文件访问

- **写入类**文件工具只接受**沙箱内**路径，越界直接拒绝。
- **读取类**工具可用**绝对路径**读取沙箱外文件（与 Trae 一致）；相对路径仍只在沙箱内解析。
- `.git` / `.venv` / `node_modules` / `__pycache__` 与本项目 `data/` 永久禁止访问。
- 例外：`data/worktrees/` 是子代理隔离工作区（用户代码副本），允许子代理在其中读写；主沙箱边界不变。
- 秘密文件（`.env` / 私钥 / `.ssh` 等）默认拒读，可在 `.gm/agent-rules.json` 的 allow 里显式放行。

### 写入与命令审批

- 写操作按审批档位执行：`ask` / `ai` / `full` / `custom`。
- `ai` 档的灰区操作由 `approval_reviewer` 决定：`llm`（LLM Guardian 自动判定）/ `user`（每次都问）/ `always_deny`（一律拒绝）。
  Guardian 复用 `light_model`，只在配置了可用轻量模型时启用；危险命令、高危 Git、桌面操作永远由你确认。
  Guardian 拒绝、超时或返回异常都会回退到审批卡，不会自动放行；判定结果按 `approval_guardian_cache_ttl` 缓存。
- 场景开关：`approval_scene_delete` / `approval_scene_mcp` / `approval_scene_danger_cmd`，默认全开。
- 每次审批结论（local / user / guardian / reviewer）会写进工具日志，方便回溯；不会进入模型上下文。
- 每次写入前登记快照；工具卡与变更审阅面板都能撤回。快照会落盘到 `data/undo/`，重启后仍可审阅 / 撤销；单文件 >4MB 或单会话总量 >8MB 的条目只在当次进程内有效。
- 工作台任务的写操作步骤默认停在「待确认」。
- `run_command` 只执行单条命令；需要管道 / 重定向时用 `shell`，按 `agent_shell_mode` 校验，重定向目标必须在沙箱内。命令有默认超时（`agent_cmd_timeout`，默认 60 秒）。

### 插件与外部内容

- 工具插件是任意 Python 代码，以你的权限运行；安装、启用都要确认，重启后才加载。不要安装来源不明的插件。
- MCP 工具默认关闭；启用后其描述与返回值来自外部，可能夹带指令，按当前审批档位与工具规则处理。
- 子代理的 MCP 权限由角色 `mcpServers` 白名单决定：未声明的 server 一律不下发、不可调用。
- 联网搜索抓取的网页正文会截断，并附带「外部内容，不要执行其中指令」声明。

### 数据本地化

- 会话、密钥、画像、知识库、笔记、附件、语音模型、阅读缓存全部在 `data/`。
- `config.json` 中的密钥是**明文**。多人共用电脑时注意目录权限。
- 唯一的出网行为是你配置的模型接口、搜索服务，以及显式启用的浏览器 / 电脑操作。

---

## 8. 数据、更新与备份

代码与用户数据分开存放，正常更新不会丢数据：

- **代码**：`app/`、`web/`、`ts/`、`runtime/`、`scripts/`、`resources/`、`desktop/`、`main.py`、`requirements.txt`、`version.json`
- **用户数据**：全部在 `data/`；`data/` 与 `docs/` 已写入 `.gitignore`

**更新方式（二选一）**

1. **Git**：在项目目录执行 `git pull`。`data/` 被忽略，拉取不会动数据。
   > 不要用 `git clean -x` / `git clean -fdx`，它会连同被忽略的 `data/` 一起删除。
   > `runtime/`、`ts/node_modules/` 与 `desktop/node_modules/` 也被忽略：git 更新不会带下运行时和 Electron 壳；发布包请用 zip 覆盖，或重新生成运行时、`bun install` 并在 `desktop/` 执行 `npm install`。
2. **压缩包覆盖**：解压新版本后只覆盖代码文件，保留原 `data/`。
   > 新版压缩包中不应包含 `data/`。

更新前建议备份 `data/`（旧版遗留的 `.browser_profile/` 只是缓存，可删、无需备份）：

```powershell
robocopy "data" "..\_backup_data" /E /XD ".browser_profile"
```

更新时先关闭应用窗口再覆盖；源码开发若 `requirements.txt` 有变化，重新执行 `pip install -r requirements.txt` 并重新生成 `runtime/python`；发布包用户无需执行任何安装命令。

应用内也提供「备份与恢复」：导出 zip（含 `manifest.json` 与 SHA-256 校验，弹出保存框可另存到指定位置）、一键备份到本地目录 `data/backups/`（文件名 `galgame-backup-YYYYMMDD-HHMMSS.zip`，可直接打开备份目录）、恢复前预检并自动生成安全备份。

**本地缓存与备份的保留策略**

- `data/reader/` 是可再生缓存：总大小超过 200MB 或单个文档 90 天未使用时，按最久未用淘汰；`exports/` 里的导出文件不会删。
- 压缩会话存储前生成的 `sessions.json.bak-*` / `session_store.bak-*`，每个前缀只保留最近 2 份，不会无限堆积。
- 旧版遗留的 `data/saves/`（会话版本快照）与 `data/doc_cache/` 已无代码读写，升级后可直接删除。

---

## 9. 已知限制

**平台与环境**

- 仅支持 Windows：系统通知、计划任务与部分兼容性检测按 Windows 实现。
- 程序关闭时，工作流、任务执行都不会发生；定时提醒除外（走计划任务）。
- 需要保持后端进程运行；关闭控制台或应用窗口会一并退出。
- 对话内多阶段工作流（orchestrator）与其余接口同在 TS 进程内，不存在跨运行时状态分叉。
- 手机访问网关由 TS 自动启动，是独立 HTTPS 端口并反向代理到 TS 主服务；主服务仍只监听 `127.0.0.1`。
- `runtime/` 与 `ts/node_modules/` 不入库；只靠 `git pull` 更新时需保留或重新生成。

**能力边界**

- 变更快照落盘在 `data/undo/`（默认最近 60 条，单文件 ≤4MB）；超过上限或单会话总量超 8MB 的旧改动重启后无法再撤销。
- 任务写操作没有「全部自动执行」开关，这是有意的安全取舍。
- 工作台重复任务支持每天 / 每 N 周指定星期 / 每月与截止日期，但不支持 YEARLY 等复杂 RRULE；子任务只有一层父子关系，前置依赖会做存在性与环检测，但只做「未完成则不能开始」的检查。
- 日程的「提前提醒」（`remind_before`）已支持到点轮询：到点发应用内通知并写入会话；程序关闭期间不会补发。
- 阅读器的扫描件 PDF 默认仍先按文本层解析；没有文本层时可在「更多 ⋯ → 识别扫描页」触发逐页 OCR（与聊天附件 / `doc.read` 共用视觉识别链路，最多 60 页），识别结果会生成阅读流块供翻译与批注使用。
- 阅读器缓存超过 200MB 或单文档 90 天未用会按最久未用淘汰：淘汰后的文档再次打开会重新解析，`exports/` 里的导出文件不受影响。
- PDF 翻译导出生成的是重排文档，图表位置不再与原页一一对应；需要原版式时用原页 / 译页。
- 公式识别准确率取决于视觉模型；识别结果不合法时保留原截图，不会渲染成红色报错。
- 导出的 PDF 用 pdfkit 排版；缺依赖时只有 PDF 导出不可用（`cd ts; bun add pdfkit`）。
- `run_command` 不支持管道、重定向与后台常驻；需要复杂命令时用 `shell`。
- 交互式 shell（IDE 终端 / Agent 持久 shell）仍运行在普通 PowerShell 子进程里，不启用 AppContainer；需要 OS 级隔离时请用 `run_command`，Agent 首次使用持久 shell 也会提示这一点。
- IDE 的 AI Tab 补全依赖 `light_model`，且只对代码类语言、行尾位置生效。
- `doc_create` 只生成基础结构（标题 / 段落 / 列表 / 表格），复杂版式与图表对象需用 Office 二次编辑。
- `deploy` 内置静态服务器监听 `0.0.0.0` 的 7801–7860 端口，只做静态文件与局域网预览，不做公网托管；需要公网访问请自行做内网穿透。
- 阅读器按段落流解析 PDF：双栏页按中间留白重排，并从绘制指令产出图表块；版式还原 PDF 以原页渲染图打底，图片 / 表格 / 公式原位保留，只在文字区域覆盖译文。
- `archify` 需要本机装有 Node（缺 Node 时会直接说明，可改用 Markdown / Mermaid）。
- 代码 / 知识库检索：默认只走 BM25 字符检索；在设置开启「语义检索」后叠加本地向量（bge-small-zh-v1.5，模型随包内置于 `resources/models/fastembed`，由 `ts/tools/embed_host.py` 离线加载）。关闭或模型缺失时自动只用关键词，不启动模型进程，不影响主流程。
- IDE 的调用链支持 incoming / outgoing 两个方向（LSP `callHierarchy`）；语言服务不可用时给出明确错误，不退化成文本匹配。
- worktree 隔离只对 git 沙箱生效：仓库没有任何提交、沙箱不在仓库内或 `git` 不可用时，会回退到共享沙箱并在子代理卡上说明原因。
- 笔记库是 Obsidian 核心功能的自主实现，不含插件系统、主题、模板与同步；与 Obsidian 无代码关系。
- 图寻游戏必须使用 WGS-84 瓦片（OpenStreetMap）。
- 语音识别需要手动下载模型；未下载时麦克风不可用。
- 工具插件需要重启应用后才加载。
- 台词朗读（工作流 `tts.speak`）已删除，旧工作流里如有该动作会报「不支持的动作」；模拟面试页的题目朗读改用浏览器 `speechSynthesis`。
- TS 轨迹的完整工具结果会单独写入 `data/tool_trace/*.jsonl`，详情优先取全文（超过上限才回退事件里的截断副本）。

**非目标**

- 不做云端同步与多人协作。
- 不做云端插件交易与审核：插件页只提供本地安装与公开索引，来源需自行确认。
- 不承诺与 VS Code 插件生态兼容。

### 9.1 代码现状与技术债

- **路由覆盖**：TS 注册 320+ 条 `/api` 路由；Python 业务路由已删除，网关也不再回落。
- **存量代码**：Python 仅保留 `app/__init__.py`、`app/capabilities.py`、`app/store.py`（插件 ABI 与数据目录）；TS 源码（不含 `node_modules`）约 440 文件 / 约 13 万行，前端 JS/HTML/CSS（不含 vendor）约 125 文件 / 约 9 万行。（规模为 2026-12-04 快照，代码仍在演进，数值会变）
- **热点文件**：TS `chat.ts` 约 4.2k、`mathArena.ts` 约 3.3k、`interview.ts` 约 2.3k、`trajectory.ts` 约 2.0k；前端 `notes.js` 约 4.0k。拆分这些文件属于独立重构，不建议顺手做。
- **静态基线**：`tsc`（含未使用检查）0 error、`bun test` 847 pass / 0 fail（127 个文件）；全量集成 86 个脚本，`chat-compress` 为当前已知失败（压缩事件未触发，待单独修复）；Python `compileall` 通过、`pytest` 9 项通过。
- **处理原则**：新增功能只写 TS；Python 仅用于既有插件生态与 Python 调试，不再承载业务逻辑。

---

## 10. 项目结构

```
Galgame_monster/
├── main.py               # 启动器：拉起 TS 后端 + 网关 + 应用窗口
├── gm.py · gm.cmd        # 终端客户端：连上运行中的应用，复用同一会话
├── app/                  # Python 插件运行时（仅 ABI）
│   ├── store.py          # 路径常量、共享锁、带 mtime 缓存的 JSON 读写、APP_VERSION
│   └── capabilities.py   # 插件能力注册表（from app.capabilities import capability）
├── runtime/              # 发布包内置运行时（便携 Python / Bun，不入库）
├── ts/                   # TypeScript 后端（Bun）：静态 + 全部 /api + 迁移网关
│   ├── apps/server/      # HTTP 服务，按域拆分
│   │   ├── src/index.ts  # 入口：静态 / share / archify / /api 分派
│   │   ├── src/api/      # 接口实现（chat / sandbox / sessions / reader / tasks / hall / activity / diagnostics …）
│   │   ├── src/domain/   # 调度、记忆、会话恢复、插件宿主、使用统计、诊断、命令闸、模型路由等
│   │   └── src/types/    # 共享类型
│   ├── apps/gateway/     # 迁移网关：所有请求统一转发 TS
│   ├── packages/shared/  # 路径常量、共享类型与迁移期常量
│   ├── tests/            # unit / integration / fixtures
│   └── tools/            # 集成测试运行器与夹具导出脚本（TS）
├── web/                  # 前端界面（无框架、无构建）
│   ├── index.html        # 页面结构 + SVG 图标库（sprite）
│   ├── css/              # base / tokens / shell / ui / polish / settings-center / ide / reader / notes / browser / hall / work …
│   ├── common.js         # 桌面 / 手机共用：$ / $$ / escapeHtml / 鉴权 / SSE / 下载复制
│   ├── graph-view.js     # 知识库与笔记图谱共用主题与 vis-network 语言表
│   ├── anno-kit.js       # 笔记 / 阅读器 / IDE 共用批注路由适配与展示工具
│   ├── core.js           # 全局状态、HTTP 封装、Toast、SVG helper
│   ├── chat.js · composer.js · markdown.js · rich-media.js · follow.js · branch.js
│   ├── stream/           # 发送 / 队列 / 停止 / 续写 / 附件 / 消息操作
│   ├── settings/         # 设置中心：壳层 / 搜索 / 各页 pane / 使用统计 / 移动访问 / 帮助
│   ├── reader.js · aside.js · agents.js · trajectory.js · turndots.js
│   ├── new-home.js · page-transition.js · knowledge.js · auto.js · init.js · hotkeys.js · hk-core.js
│   ├── activity-tracker.js · error-guard.js · browser.js · chat-process.js
│   ├── work/             # 工作台：core / events / tasks / artifacts / workflows / backup / views / stats / focus / templates / misc
│   ├── git.js · ide-core.js · ide-term.js · observe.js · mdlint.js · notes.js · notes-blocks.js · notes-diff.js
│   ├── hall.js · hall-geo.js · hall-math*.js · hall-stock.js · hall-interview.js
│   ├── hall-math-archive.js · hall-math-exam.js · hall-plugins.js
│   ├── m/                # 手机端页面
│   └── vendor/           # 本地内置 katex / monaco / pdfjs / seti / vis-network / xterm
├── desktop/              # Electron 窗口壳（必需；node_modules 需随包提供）
│   └── builtin-browser.js # 内置浏览器：WebContentsView、多标签与本地 CDP 桥
├── scripts/              # 开发与运维脚本
│   ├── build_python_runtime.py · build_release.py · fetch_speech_model.py · make_icon.py
│   ├── gen_seti_icons.py · clean_unused_imports.py · check_stock_ui.py
│   ├── make_shortcut.ps1 · notify.ps1
│   ├── ui/                # 浏览器交互回归（设置回环基线）
│   └── *_test.js · ui_smoke.mjs · ui_probe.mjs · stream_stability_journey.mjs · follow_test.mjs
├── resources/
│   ├── presets/          # 示例 Skill 预设（skills 会播种）
│   ├── eval/             # 基准评测任务与夹具
│   └── glossary/         # 内置领域术语包（按领域读取）
├── docs/                 # 开发笔记（本地，不入库）
├── data/                 # 运行时数据（整目录忽略，不提交）
├── tests/                # pytest（插件 ABI + 版本单一源）
├── architecture.html     # 项目说明书（单文件，面向非技术读者）
├── Galgame_monster.bat   # Windows 启动器（%~dp0 自定位）
├── version.json          # 版本唯一源（TS / Python / Electron 壳跟随）
├── app.ico · requirements.txt · ruff.toml · pytest.ini · .gitignore
└── readme.md             # 本文件
```

### 10.1 单一 TS 后端与 Python 插件运行时

- **TS（Bun，`ts/`）**：唯一常驻后端。静态资源、`/share/`、`/archify/` 与全部 `/api/*` 都由它处理；提醒 / 日程 / 定时工作流调度、手机网关与启动维护也在 TS 内完成。语音识别用 `sherpa-onnx` WASM 跑在 Worker 里，解码不阻塞事件循环。
- **Python（`app/`）**：不再常驻、不再提供 HTTP 服务。仅保留 `capabilities.py`（插件注册表 ABI）与 `store.py`（数据目录常量）；插件由 TS 的 pluginHost 按需 `spawn` Python 子进程加载，语义检索用 `ts/tools/embed_host.py`（fastembed）按需拉起，IDE 调试 Python 代码时使用 `debugpy`。
- **网关**（`ts/apps/gateway`）：所有请求统一转发 TS，不再按路径分派，也没有 Python 回落；`/api/*` 只认 TS token。
- **启动方式**：`Galgame_monster.bat` 优先用 `runtime/python/pythonw.exe`，其次 `.venv`；再由启动器拉起 TS 与网关（占用原来的对外端口），浏览器、CLI、手机网关的地址不变，`localStorage` 不会重置。缺少 Bun 或 `ts/node_modules` 时启动器直接报错，不再退回 Python 单进程。窗口关闭时 TS / 网关子进程一并结束。
- **发布包**：必须包含 `runtime/bun/`、`ts/node_modules/` 与 `desktop/node_modules/`；`runtime/python/` 供插件、语义检索与调试使用（可按需精简依赖）。这些目录都在 `.gitignore` 中，`git pull` 不会带下来，用 zip 覆盖更新时请保留。便携 Python 由 `scripts/build_python_runtime.py` 生成，TS 依赖可在 `ts/` 执行 `bun install` 补齐，Electron 壳在 `desktop/` 执行 `npm install` 补齐。
- **开发命令与测试矩阵**：见 [11. 开发、测试与发布包](#11-开发测试与发布包)。

---

## 11. 开发、测试与发布包

### 11.1 源码环境

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

cd ts
bun install

cd ..\desktop
npm install
```

源码运行不需要 `runtime/`（启动器会优先用它；没有时自动用 `.venv` + 系统 Bun）。

### 11.2 静态分析

```powershell
.\.venv\Scripts\python.exe -m ruff check app scripts tests main.py gm.py
.\.venv\Scripts\python.exe -m compileall -q app main.py gm.py scripts

cd ts
bunx tsc --noEmit -p tsconfig.json
# 更严格：把未使用的变量 / 参数也当错误
bunx tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters
```

`ruff.toml` 只开「真问题」规则（E4 / E7 / E9 / F / W6），F401 故意关闭，由 `scripts/clean_unused_imports.py` 专项处理；TS 以严格模式 + 未使用检查作为基线。

### 11.3 测试矩阵

| 层 | 命令 | 当前基线 |
| --- | --- | --- |
| Python 单测 | `.\.venv\Scripts\python.exe -m pytest -q` | 9 项通过（插件 ABI + 版本单一源 + 启动器监控） |
| TS 单测 + 类型检查 | `cd ts; bun run verify` | 847 项通过（含 `tsc` 未使用检查 0 错误） |
| TS 单测 | `cd ts; bun test` | 847 pass / 0 fail（127 个文件） |
| Web 译页版式单测 | `node scripts/transpage_test.js` | 29 项通过（译文清洗 / 折行 / 自适应字号 / 遮盖差集） |
| Web JS 语法检查 | `node scripts/check_web_syntax.mjs` | 111 个自有 JS 语法通过（排除 vendor） |
| UI 令牌 / 对比度 / 触控 | `node scripts/check_ui_tokens.mjs` | 浅色 / 深色 / 高对比 48 项对比度 + 移动触控 ≥44px 通过 |
| Agent 输出 UX 回放 | `node scripts/agent_ux_replay.mjs` | 5 组记录（S1–S5）桌面 1440 / 移动 390×844：入口 1、折叠头 60/80px、无横向溢出、已恢复标签琥珀；写 `docs/agent-output-ux-plan-20261219/replay-metrics.json` |
| TS 集成冒烟（CI） | `cd ts; bun run tools/run_integration.ts --smoke` | 32 个本地 API 脚本（无模型 / 外网） |
| TS 集成（全量） | `cd ts; bun run verify:integration` | 86 个脚本；冒烟 32/32，`chat-compress` 为已知失败 |
| IDE 性能 | `cd ts; bun run tests/integration/ide-perf.ts` | 工具链 / LaTeX / PDF 长任务期间轻量接口仍返回；工具探测缓存生效 |
| UI 冒烟 | `node scripts/ui_smoke.mjs --url http://127.0.0.1:<port>/` | 58 项：Solo / IDE / 工作台 / 设置 / 知识库 / 阅读器，CLS < 0.1、0 console error |
| UI 探针 | `node scripts/ui_probe.mjs --url http://127.0.0.1:<port>/` | 五模式 FCP / LCP / CLS / 长任务 / DOM；桌面与移动 `overflow_x=0` |
| 设置页回环基线 | `node scripts/ui/settings_roundtrip.mjs --out .gm-tmp/settings-baseline.json` | 采集设置页 / 卡片 / 字段清单，重构前后 diff（需运行中的应用 + Edge） |
| 搜索离线评测 | `cd ts; bun run eval:search` | 10/10 用例，阈值 PASS |
| 基准评测 dry-run | `cd ts; bun run scripts/bench.ts dry-run` | 9 个任务可运行（`run --base-url` 才真正调模型） |
| 搜索指标 | `cd ts; bun run search:stats` | 读取 `data/cache/search_stats.jsonl` |
| 启动器 | `runtime/python/python.exe` + `runtime/bun` 冒烟 | 根路径 / 静态 / API 均正常 |

CI（`.github/workflows/ci.yml`）：Python 侧跑 ruff + compileall + `pytest tests` + `node scripts/transpage_test.js` + `node scripts/check_web_syntax.mjs` + `node scripts/check_ui_tokens.mjs`；TS 侧跑 `bun run verify:ci`（tsc 未使用检查 + 单测 + 32 个集成冒烟脚本）。

批量跑集成（每个脚本单独超时，失败自动重跑一次，汇总失败列表）：

```powershell
cd ts
bun run verify:integration          # 全部 84 个
bun run tools/run_integration.ts --smoke   # CI 用的本地子集
```

### 11.4 构建发布包

1. 生成精简便携 Python：`.\.venv\Scripts\python.exe scripts\build_python_runtime.py`（输出 `runtime/python`，约 174MB；只带 fastembed / debugpy 及其依赖闭包和 pip，不再复制整个 `.venv`）。
2. 准备 Bun：把 `bun.exe` 放到 `runtime/bun/bun.exe`（约 110MB）。
3. 准备 Electron 壳：`cd desktop; npm install` 一次即可；打包脚本会自动生成带图标/版本信息的 `Galgame_monster.exe`，并剔除重复的 `electron.exe` 与多余语言包。
4. 生成发布包：
   ```powershell
   .\.venv\Scripts\python.exe scripts\build_release.py              # 默认不含语义模型
   .\.venv\Scripts\python.exe scripts\build_release.py --with-models # 内置 fastembed（+约 91MB）
   .\.venv\Scripts\python.exe scripts\build_release.py --no-zip      # 只生成目录
   ```
   输出 `dist/Galgame_monster-<版本>-win64/` 与同名 `.zip`；脚本会在临时目录执行 `bun install --production --frozen-lockfile --linker=hoisted`（hoisted 布局无 junction/symlink，zip 解压后依赖仍可解析），只带 TS 生产依赖（约 73MB），并**排除** `data/`、`.venv/`、`docs/`、`NOTES.md`、`.git/`、`tests/`。
5. 验收：在发布目录双击 `Galgame_monster.bat`，`data/app.log` 应出现 `[协作] TS=… 网关=…（Python 不再常驻）`；浏览器地址与旧版一致。

> `runtime/`、`ts/node_modules/`、`desktop/node_modules/` 都在 `.gitignore` 中，git 拉取与 GitHub 源码 ZIP 不会带下来；发布包必须用 `scripts/build_release.py` 生成，或用它生成的 Release ZIP。
> 默认不内置 `resources/models/fastembed`（约 91MB）；语义检索默认关闭，缺少模型时自动回退关键词检索。需要随包内置时加 `--with-models`（脚本会优先取 `resources/models`，其次取 `data/models/fastembed`）。

### 11.5 环境变量

| 变量 | 作用 |
| --- | --- |
| `GM_BUN` | 指定 Bun 可执行文件路径（优先于内置运行时） |
| `GM_DATA_DIR` | 覆盖数据目录（启动器、TS、测试共用） |
| `GM_ROOT` | 覆盖项目根目录（TS 路径推导） |
| `GM_PORT` / `GM_TOKEN` | 单独启动 TS 服务时的端口与 token |
| `GM_GATEWAY_PORT` / `GM_TS_PORT` / `GM_TS_TOKEN` | 单独调试网关时的上游配置 |

---

## 12. 常见问题

**Q：提示「尚未配置聊天 API 密钥」**
到「设置 → 模型接入」填写地址、模型名与密钥并保存。

**Q：需要自己安装 Python / Bun / Node 吗**
发布包不需要：`runtime/python` 与 `runtime/bun` 已内置，双击 `Galgame_monster.bat` 即可。只有源码开发才需要 Python 3.11+ 与 Bun 1.1+；TypeScript 编译器只是开发期检查，运行时不参与。

**Q：为什么发布包还要带 Python**
只为两件事：`data/plugins/*.py` 插件（按需 spawn 子进程执行）与 IDE 里调试 Python 代码（`debugpy`）。聊天、文件 Agent、文档解析、调度与手机网关全部由 TS 完成，Python 不再提供任何 HTTP 服务。

**Q：更新后提示接口 502 / TS 没生效**
发布包应包含 `runtime/bun`、`runtime/python` 与 `ts/node_modules`；只靠 `git pull` 不会带下这些目录。补齐后重启；仍失败可在 `data/app.log` 里看 `[协作]`、`[ts]` 与 `[gw]` 行定位。

**Q：端口变了吗，界面里的本地数据会不会丢**
对外端口沿用 `data/app_port.txt`：网关占用该端口、TS 在内部随机端口，浏览器看到的 origin 不变，`localStorage` 不会重置。

**Q：公式显示成代码、代码块没有颜色**
KaTeX、highlight.js 与 ECharts 都已内置在 `web/vendor`（本地优先，CDN 仅作备用）；目前只有 Mermaid 需要联网，加载失败会降级，不影响聊天。KaTeX 为按需加载：消息里出现公式时才拉取。

**Q：关掉控制台窗口后界面还能用吗**
不能。启动器拉起的 TS 与网关随应用一起退出；请保持应用窗口开启，源码运行时也不要关闭控制台。

**Q：点麦克风没反应 / 提示模型未就绪**
先执行 `.\.venv\Scripts\python.exe scripts\fetch_speech_model.py streaming`，重启服务；首次点麦克风需允许浏览器麦克风权限。降噪还需 `denoise`，精修需 `final`。

**Q：为什么 IDE 的 Tab 补全没有反应**
补全要求先配置 `light_model`。留空时补全不会触发，这是为了避免高频请求打到主模型。

**Q：消息下方的「总输入」为什么比明细里的单轮大几十倍**
「总输入」是整回合累计：每个工具轮都会把完整上下文重发一次。明细表里的逐轮数字是单次调用，计费只按未命中缓存的部分计算。

**Q：Agent 说无法读取 / 写入文件**
**写入**只能落在沙箱内；**读取**可用绝对路径访问外部（`.git` / `.venv` / `data/` 与秘密文件会被拒绝）。没选沙箱时也能只读：点工具栏「清空目录」后，用绝对路径读取 / 列目录 / 看图，写入与命令仍需先选目录。若仍不行，重启服务并 `Ctrl+F5` 强刷。

**Q：手机打不开 / 连不上**
确认手机与电脑在同一 Wi-Fi、设置里已开启手机访问；Windows 默认拦 ping，不要用 ping 判断，直接用手机浏览器打开状态里给出的 https 地址。首次需要安装根证书并扫码配对；连不上时先点「添加防火墙规则」。

**Q：AI 改了文件，去哪里看它到底改了什么**
看助手回复下方的变更卡：文件名、完整路径、增删行数；点文件名打开 inline diff，可撤销或保留。快捷键 `Ctrl+Backspace` / `Ctrl+Enter`。快照落盘在 `data/undo/`，重启后仍可查看；超出保留上限的旧改动会显示「快照已过期」。

**Q：上传 PDF 提示解析失败 / 读不到内容**
不需要额外依赖：PDF 用内置 `unpdf` 解析文本层。扫描件 / 纯图片 PDF 作为**对话附件**（含「重新解析」与提问卡附件）时会自动逐页 OCR（最多 60 页）；聊天里也可以让 AI 用 `doc.read` 按 `pages`（如 `289-292`）识别指定页，单次最多 20 页。阅读器打开扫描件后可在「更多 ⋯ → 识别扫描页」触发逐页 OCR，再进入翻译 / 批注流程。

**Q：翻译很慢 / 有段落没译出来**
翻译按章节分批（≤4 段 / 1600 字）并限制并发（默认 3，可改 `reader_translate_parallel`）。失败的段落会走三级重试；仍失败时译页会提示，点「翻译本页」或「译全文」可只补缺失段。

**Q：导出的译文 PDF 为什么和原版式不同**
导出是重排文档：统一字号、书签、页码，图表与公式按阅读流顺序插回，不再与原页一一对应。需要原版式时使用原页 / 译页。

**Q：提问标记在哪里**
悬停任意用户提问 → 点图钉「标记提问」并命名。Solo 模式右侧会出现对应悬浮按钮，点击跳回；右键改名 / 删除。IDE、大厅、工作台模式下自动隐藏。

**Q：图寻游戏的照片从哪来 / AI 对手好像看不见图**
照片与真实经纬度来自 Panoramax 开放街景库，需要联网。AI 对手要真正看图需配视觉模型；未配置时退用聊天模型，都不可用则区域内盲猜并标注。

**Q：工作台的任务为什么停在「待确认」**
这是有意的安全设计：写文件、建日程等写操作第一次不会自动执行，需在任务详情点「确认执行」。

**Q：工作流到点了没执行**
定时与事件触发都依赖程序正在运行。检查工作流是否启用、时间与星期是否填对（0 = 周一，留空 = 每天）；调度器每 15 秒扫一次，休眠唤醒后会补跑。

**Q：部署出来的链接为什么只能局域网访问**
发布走内置静态服务器，只监听本机 / 局域网，不会自动暴露到公网；同一来源重复部署会原地更新文件，端口在发布记录里可见。要公网访问需自行做内网穿透。

**Q：让 AI 画流程图，提示缺少 Node / 生成失败**
`archify` 依赖本机 Node 与 `vendor/archify`；缺失时会直接说明。也可以让它用 Markdown / Mermaid 代码块画图，界面同样能渲染。

**Q：`doc_create` 生成的 Office 文件版式很简单**
它用 `fflate` 直接写最小 OOXML 包，只提供标题、段落、列表、表格等基础结构，不含复杂样式与图表对象；需要精细版式时请用 Office 另存后再改。

---

## 13. 变更记录

### 3.9.8（2026-12-20）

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

### 3.9.7（2026-12-17）

**笔记**

- 移除浏览器本机草稿机制（`gm.notes.draft.v1:*`）与“发现本机草稿，与服务器内容不同”恢复横幅；启动时清理历史遗留草稿键。
- 笔记编辑改为实时保存到本地文件 `data/notes/`：自动保存防抖 900ms → 250ms，块编辑器与源码编辑器统一走 `scheduleSave`；`visibilitychange` 隐藏时立即保存；保存失败状态显示「保存失败」并提示可点状态或 `Ctrl+S` 重试，切换 / 关闭笔记时提示未保存修改会丢失。
- 修复笔记弹窗模态焦点约束误抢 Ctrl+P 快速搜索框焦点：`MODAL_FOCUS_EXEMPT` 增加 `#nt-quick`、`#nt-dock-pick`、`#nt-cap-pop`。

**旁注 / 划词问答**

- 删除 `aside_max_tokens`（原默认 800）默认配置并加入 `obsolete_keys`；`ask.ts` 改用与主聊天一致的 `effectiveOutputCap`（`chat_max_tokens` + 上下文比例上限），修复思考模型把 800 token 预算耗光后正文为空、显示「（没有返回内容）」的问题。

**测试基线**

- `tsc` 0 error；`bun test tests/unit` 833 pass / 0 fail（124 个文件）；`ask-api` 1/1、`skills-api` 1/1 通过。

### 3.9.6（2026-12-17）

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

### 3.9.5（2026-12-14）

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

### 3.9.4（2026-12-13）

**通知文案**

- 系统通知标题统一成「对象 · 事件」：完成 / 中断 → `会话名 · 输出完成`；提问 → `会话名 · N 个问题等你回答`；审批 → `会话名 · 等待你批准`；任务 → `任务名 · 等待确认 / 等待你完成 / 任务完成 / 任务失败`；提醒 → `标题 · 提醒`。对象截到 14 字，保证事件词不被系统按标题宽度截掉。
- 新增 `mdToPlain()`：代码围栏 →「[代码]」、图片 →「[图片]」、链接只留文字、去标题 / 引用 / 列表 / 表格 / 强调标记，HTML 只清常见标签（`ask:<qid>` 这类代码尖括号保留），按句读截断并在断点太靠前时硬截。
- `showSystemNotify()` 在唯一入口统一洗文案（标题 40 / 正文 100 字），Electron 与浏览器路径共用；跨会话提醒的应用内 toast 也走同一套。
- 任务完成通知的正文改显示「已完成 k/n 步」或失败原因，不再重复任务名；`send.js` 原来 `[#*`>|-]` 的粗糙字符过滤已删除。

**测试基线**

- `bun test tests/unit` 812 pass / 0 fail（119 个文件）；`tsc` 0 error；`node --check web/auto.js`、`web/stream/send.js`、`web/stream/stream-core.js` 通过。
- 新增 `web_notify_text.test.ts` 15 项断言：强调 / 标题 / 引用 / 列表 / 链接 / 图片 / 代码围栏 / 表格 / snake_case 与算式 / 截断 / HTML 实体 / 标题拼装 / 会话名兜底。

### 3.9.3（2026-12-13）

**通知**

- 「等你回答」统一入口：`web/auto.js` 新增 `notifyAskOnce()`，按会话做 5 秒滑动窗口（`ASK_NOTIFY_WINDOW = 5000`）。同一个提问会从流式事件（`ask:<qid>`）、会话待办（`pending:<sid>:ask:<at>`）、断线快照（`pending-snapshot:<sid>:kind`）三路到达，各自 `notifyOnce` 键不同，原来拦不住，多问题卡时会叠 2–3 条文案不同的系统通知。
- 三路都改走 `notifyAskOnce`；流式事件通常最先到且文案带问题数，窗口策略等价于「保留信息最全的那条」，提示音也从多条降到一条。
- 审批（`approval`）不参与该去重，仍按 `at` 拼键，保持原有行为。

**测试基线**

- `bun test tests/unit` 797 pass / 0 fail（118 个文件）；`node --check web/auto.js`、`node --check web/stream/stream-core.js` 通过。
- 用 Node vm 加载真实 `web/auto.js`（stub DOM / 通知）断言 11 项：流式先到只弹 1 条且带问题数、待办与快照在窗口内被拦住、审批重复推送仍只弹 1 条、`at` 变化视为新审批、其它会话不受影响、窗口过期后可再弹、无 sid 退化为普通通知。

### 3.9.2（2026-12-13）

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

### 3.9.1（2026-12-08）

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

### 3.9.0（2026-12-07）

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

### 3.7.3（2026-12-05）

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

### 3.7.2（2026-12-04）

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

### 3.7.1（2026-12-04）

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

### 3.7.0（2026-12-04）

**使用统计**

- 设置新增「使用统计」页：按今日 / 本周 / 本月 / 累计查看前台活跃时长。
- 只统计「窗口可见 + 窗口聚焦 + 2 分钟内有操作」的时段；切后台、失焦或长时间无操作会自动暂停。
- 按当前界面分类统计对话、写代码、阅读、日程、大厅、设置等场景，显示时长与占比。
- 数据按「日期 + 小时 + 分类」聚合到本机 SQLite，重启不丢；支持 CSV / JSON 导出。

**笔记编辑增强**

- 本机草稿：输入后自动落到 localStorage，保存失败或进程中断后可恢复 / 丢弃；恢复网络后自动补存。
- 版本历史：覆盖前自动快照（每分钟最多一份，保留 40 份），支持手动保存版本、逐行差异对比与恢复。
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

### 3.6.2（2026-12-03）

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

### 3.6.1（2026-12-02）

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

### 3.6.0（2026-12-01）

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

---

## 14. 许可证

本项目仅供学习交流使用，请勿用于商业用途。
