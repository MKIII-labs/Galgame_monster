# Report Plan 模板

写任何 HTML 之前，先把下面每一项想清楚、定下来。短报告可以只在推理里完成；5 章以上或含多个视觉元素时，把这份计划写进临时 `plan.md`。

```markdown
# Report Plan

## Meta
- **Type**: [Research Report / Whitepaper / PRD / Proposal / Dashboard ...]
- **Topic**: [一句话主题]
- **Audience**: [读者是谁、他们关心什么]
- **Language**: [与用户提问一致]

## Design System

### Palette
- **Design constraints**:
  - 层级用字号 + 字重 + 留白，不要靠堆不同字体族。
  - 移动端栅格必须折叠成单列。
  - 正文 ink on bg 对比度 ≥ 4.5:1（WCAG AA）。
- 所有样式只引用这些 CSS 变量，不写死 hex：
  - `--bg`（背景）: `#xxxxxx`
  - `--bg2`（次级表面）: `#xxxxxx`
  - `--ink`（正文）: `#xxxxxx`
  - `--muted`（次要文字）: `#xxxxxx`
  - `--rule`（边框 / 分隔线）: `#xxxxxx`
  - `--accent`（主强调色）: `#xxxxxx`
  - `--accent2`（次强调色）: `#xxxxxx`

### Typography
- **Heading font**: [从 canvas-fonts 选择] — [为什么适合主题与读者]
- **Body font**: [可同标题或另一款] — [理由]
- **Mono font**: [数字 / 代码 / 标签用]
- **Heading style**: [如 "大写 + 0.08em 字距" / "斜体衬线" / "粗黑左对齐" / "细体超大字"]
- **Body size**: [如 16px / 15px / 17px]
- **Line height**: [如 1.6 / 1.7 / 1.8]

### Layout
- **Max width**: [如 860px / 960px / 1080px / 全宽背景 + 内容列]
- **Page structure**: [如 "居中单列" / "左侧宽版心 + 右侧边注" / "全宽 hero + 窄正文" / "左侧粘性目录双栏"]
- **Section spacing**: [如 "章节间 3rem" / "翻页式大留白" / "紧凑 1.5rem 节奏"]
- **Header style**: [如 "居中封面" / "左对齐报头" / "全宽主图 + 叠加标题" / "极简左上标题"]

### Components
- **Section headings (h2)**: [如 "无装饰" / "2px 强调色下边框" / "左侧大号章节号" / "小号大写 + 细线"]
- **Subsection headings (h3)**: [如 "强调色" / "同正文色加粗" / "左边框缩进"]
- **Callouts/quotes**: [如 "4px accent2 左边框" / "整行 bg2 色带" / "斜体缩进块" / "轻阴影卡片"]
- **Cards/surfaces**: [如 "bg2 填充无边框" / "白底 + 1px rule 边框" / "不用卡片，只靠留白"]
- **Metric/stat display**: [如 "大号强调色数字 + 小标签" / "bg2 指标卡网格" / "正文内加粗数字"]
- **Tables**: [如 "仅行分隔线" / "斑马纹" / "表头强调色底" / "无边框 + 表头粗下划线"]
- **Dividers/rules**: [如 "不要分隔线，用留白" / "仅章节之间 1px" / "居中 40px 短线" / "全宽细线"]

### Visual personality (一句话)
[如 "温暖杂志编辑风：大留白 + 衬线优雅" / "冷峻技术文档：等宽点缀 + 高密度" / "大胆发布会风：强对比 + 超大数字" / "学术论文风：脚注 + 极简装饰"]

## Structure
1. [第 1 章标题] — [这一章回答什么]
2. [第 2 章标题] — [这一章回答什么]
3. ...

## Visuals
| Visual | Type | Tool | Purpose |
|--------|------|------|---------|
| Chart 1 | [Bar/Line/Pie/Heatmap/Sankey...] | ECharts | [展示什么结论] |
| Diagram 1 | [Flowchart/Sequence/State/ER...] | Mermaid | [展示什么结构] |
| Figure 1 | [真实截图 / 样张] | 现有素材或 render 截图 | [证明什么] |
| Inline 1 | [Sparkline / 进度条] | SVG | [展示什么] |

## Key Arguments / Thesis
- [核心论点 1]
- [核心论点 2]
- [核心论点 3]
```

## 决策检查

- 每个视觉元素都能在「Visuals」表里找到，并写明工具与用途；没有为装饰而画的图。
- 图表类型跟着数据关系走：趋势 → 折线 / 面积；分类对比 → 柱状 / 条形；占比 → 饼 / 环；多维 → 雷达；矩阵 → 热力图；流转 → 桑基 / 漏斗；结构流程 → Mermaid。
- 计划里写明「真实截图 / 样张」的地方必须真的有对应素材；没有就改计划，不要交付占位图。
