---
name: html-report
description: 当用户要求制作 HTML 报告、白皮书、PRD、仪表盘、作品集、数据可视化页面或其它需要专业视觉设计的网页交付物时使用
keywords: html报告, 报告, 白皮书, PRD, 仪表盘, 数据可视化, 网页设计, 设计稿, report, dashboard, 视觉设计
when_not: 只需要在聊天里口头回答, 单文件小演示或局部改动, 已有项目页面的小修改, 用户明确只要 Markdown 或纯文本
---

# HTML Report：自包含、有设计系统的网页交付物

## 何时用

- 用户要一份**成品网页**：研究报告、白皮书、方案对比、PRD、仪表盘、作品集、简历、数据可视化页面等。
- 用户对视觉有期待：排版、配色、图表、真实截图、响应式、可交付目录。
- 只是改已有项目页面的一小块、或只回答问题：不要用本 Skill。

## 不适用

- 只回答分析 / 对比，用户没要求生成文件：直接在正文里给出结论，不要为了「有个产物」新建 HTML。
- 只需要一张图：用图表围栏 / archify / SVG，不必建整站。
- 只做交互原型、不含报告内容：先看 `references/interactive-prd.md` 再决定。

## 核心步骤

### 1. 先做 Report Plan（不写 HTML 之前必须想完）

逐项定下：Meta（类型 / 主题 / 读者 / 语言）、Palette（7 个 CSS 变量）、Typography（标题 / 正文 / 等宽字体与字号行高）、Layout（版心 / 栅格 / 章节节奏 / 页头）、Components（章节标题 / 引用块 / 卡片 / 指标 / 表格 / 分隔线）、Visual personality（一句话风格）、Structure（章节清单）、Visuals（每个图表的类型与工具）、Key Arguments。完整模板见 `references/report-plan.md`。

- 设计系统必须**为内容定做**：不要套「白底 + 蓝色强调 + 圆角卡片」的默认模板。
- 5 章以上或涉及多个视觉元素时，把计划写进临时 `plan.md`；短报告可以只在推理中完成。
- 配色对比度：正文文字与背景 ≥ 4.5:1；辅助文字 ≥ 3:1。

### 2. 写内容

- 全文语言与用户提问一致。
- 每个结论要有数据、样例或逻辑支撑；不确定的事实不要编造。
- 用 H2 分章、H3 分节；段落推进论点，不堆填充。
- 重点强调全篇只用一种方式，不要混用：`<strong>` 加粗，或 `mark.key` 用强调色。

### 3. 引用与来源

- 使用检索或用户提供材料时，正文用上标编号链接：`<sup><a href="#cite-1">[1]</a></sup>`。
- 页脚用 `<footer><div class="sources"><h2>Sources</h2><ol>`；每个 `<li id="cite-N">` 含来源标题与可点击 URL。
- 每个正文编号都必须对应页脚条目；禁止把 `[cite:N]` 原样留在成品里。
- 不要编造来源、链接或不存在的编号。没有可核实来源的推断要明说是推断。

### 4. 搭建交付目录（零外链、离线可打开）

在用户输出目录创建 `<report-name>/`，包含 `<report-name>.html`、`assets/`、`_shared/js/`、`_shared/fonts/`。用 `skill_asset` 从本 Skill 复制所需文件，**不要用 CDN / 外链 / 绝对本地路径 / 大段 base64**：

```
skill_asset(skill="html-report", file="assets/template/report.html", dest="<report>/<name>.html")
skill_asset(skill="html-report", file="assets/js/echarts.min.js", dest="<report>/_shared/js/echarts.min.js")
skill_asset(skill="html-report", file="assets/js/mermaid.min.js", dest="<report>/_shared/js/mermaid.min.js")
skill_asset(skill="html-report", file="canvas-fonts/Outfit-Regular.ttf", dest="<report>/_shared/fonts/Outfit-Regular.ttf")
```

- 字体从本 Skill 的 `canvas-fonts/` 选择（清单与风格见 `references/design-system.md`），在 `<style>` 中用 `@font-face` 引用 `./_shared/fonts/...ttf`。
- 所有颜色用 `:root` 的 CSS 变量（`--bg/--bg2/--ink/--muted/--rule/--accent/--accent2`），规则里不写死十六进制颜色。
- 正文 ≥ 14px，注释 / 图注 ≥ 12px；可点击元素点击区 ≥ 24px（手机优先 44px）；交互元素不能被遮挡。
- 所有 `<table>` 包在 `.table-wrap`（`overflow-x:auto; overflow-y:auto; max-height:600px`）；表格不放进多列网格；长 URL `word-break:break-all`；≤600px 时多列全部塌成单列。

### 5. 图表、图示与真实素材

- **数据图表只用 ECharts**：`<script src="./_shared/js/echarts.min.js">` 必须在 `</body>` 前；初始化代码写在外部 `assets/charts.js` 的 IIFE 里，不要内联 `<script>`。颜色从 CSS 变量读取；`renderer:'svg'`、`animation:false`、`tooltip.appendToBody:true`、每个图监听 resize；每张图必须有标题（`<figure><figcaption>`）。禁止 matplotlib / Plotly 生成 PNG 冒充图表。细节见 `references/charts-echarts.md`。
- **结构图用 Mermaid**：复制 `_shared/js/mermaid.min.js`，在 `<pre class="mermaid">` 写图并配 `figcaption`；语法见 `references/diagram-mermaid-*.md`。PlantUML / Graphviz 脚本在 `diagrams/`，需要时用 `skill_asset` 复制后运行。
- **内联 SVG** 只用于极简图形（进度条、迷你趋势、简单示意），颜色用 CSS 变量。
- **真实视觉素材优先**：复用沙箱里已有的真实截图 / 样张 / 项目图片，或使用 `render_check` / `visual_check` / 截图工具产出的真实截图，放到 `assets/` 并用相对路径或 data URI 嵌入。**没有 GenerateImage 工具**；不要伪造「示例截图」、占位图或假数据图。缺少真实素材时用图表 / Mermaid / SVG 诚实表达，并在交付说明里写清局限。
- 每个视觉元素都要有编号与说明（Figure N / 图 N），并与正文论点对应。

### 6. 视觉闭环验证（交付前必须做，不能跳过）

1. **真渲染**：对成品 HTML 调 `render_check`（桌面 `viewport="1440x900"` 与手机 `viewport="390x844"`）以及 `visual_check`（`viewports=["1440x900","390x844"]`）。截图默认开启，**不要传 `screenshot:false`**。
2. **真的看图**：工具会把截图自动附到本轮上下文；下一轮直接看截图，核对首屏层次、文字可读性、留白、对齐、遮挡、图表是否真的渲染。若没有附图，调 `see_image(path=截图路径)` 或 `visual_check(..., describe=true)`；仍不可用时如实说明「未能视觉验证」，不要假装看过。
3. **修到干净**：`render_check` 报告的字号过小、点击区过小、对比度不足、遮挡、零尺寸容器、运行时错误、**横向溢出**必须修复后重测；长页面的纵向「溢出首屏」属正常，不算缺陷。截图中发现的问题（大片空白、图表空白、文字被截断、层次混乱）同样要修。
4. **两个视口都要有最终干净结果**，且不能只看结构项就声称通过。
5. 用 `acceptance(action="set")` 登记至少两条机检项：桌面与手机各一条，`check.tool="render_check"`、`args={path, viewport, screenshot:true}`、`expect={no_render_issues:true}`；再 `acceptance(action="run")`。未处理的问题要如实记录。

## 输出格式

- 交付路径：`<report-name>/<report-name>.html`（附 `assets/`、`_shared/` 说明）。
- 简明交付说明：设计定位（Palette / 字体 / 布局一句话）、章节与视觉元素数量、来源数量、两个视口的验证结果与仍存在的限制。
- 不要粘贴整份 HTML 源码；让用户直接打开文件。

## 失败处理

- `skill_asset` 复制失败：检查 `skill` / `file` 路径，改用同类可用字体或纯 CSS / 内联 SVG 方案，并在交付说明写明降级。
- 浏览器自检不可用：明确写「未做浏览器渲染验证」，不要声称已通过。
- 视觉通道不可用：改用 `describe=true` 或降低依赖截图，并如实说明。
- 依赖的检索 / 数据来源不足：缩小结论范围或标注「未核实」，不要编造数据与引用。

## 常见错误

- 用 CDN 引 ECharts / Mermaid / 字体；颜色写死在 CSS 规则里。
- 图表脚本内联在 HTML、图表没有标题、没有 resize、动画未关。
- 只有桌面视口检查，或 `screenshot:false`，或只看 `render_check` 文字却从不看图。
- 把 `render_check` 警告留到交付；手机端表格横向溢出。
- 来源编号与页脚不对应，或编造 `[N]` / URL。
- 第七章只写「示例参考图」却没有真实图片；用占位图冒充真实截图。
- 页面样式千篇一律：没有为内容选择字体、色板、版式与视觉风格。

## 参考文件

- `references/report-plan.md`：Report Plan 模板与逐项决策清单。
- `references/design-system.md`：字体目录、色板、版式、组件与响应式规范。
- `references/charts-echarts.md`：ECharts 规则、配色与示例。
- `references/diagrams-mermaid.md`：图示选型与 Mermaid 用法；细类见 `diagram-mermaid-*.md`、`diagram-svg-*.md`。
- `references/images-and-sources.md`：引用、Sources、图片与真实素材规范。
- `references/interactive-prd.md`：交互式 PRD 的版式与交互规范。
