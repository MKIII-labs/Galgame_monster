# 结构图与 Mermaid

## 1. Mermaid（结构图默认选择）

1. 用 `skill_asset` 复制 `assets/js/mermaid.min.js` 到 `<report>/_shared/js/mermaid.min.js`。
2. 在 HTML `</body>` 前引用：
   ```html
   <script src="./_shared/js/mermaid.min.js"></script>
   ```
3. 初始化（可放在同页外部脚本或短内联脚本）：
   ```html
   <script>
     if (window.mermaid) mermaid.initialize({ startOnLoad: true, theme: 'neutral', securityLevel: 'loose' });
   </script>
   ```
4. 图写在 `<pre class="mermaid">` 中，并配 `<figcaption>`：
   ```html
   <figure class="diagram">
     <pre class="mermaid">
flowchart LR
  A[输入] --> B{判断}
  B -->|是| C[执行]
  B -->|否| D[跳过]
     </pre>
     <figcaption>图 2：处理流程</figcaption>
   </figure>
   ```

### 类型速查

| 文件 | 类型 |
|---|---|
| `diagram-mermaid-guide.md` | 选型决策树与总览 |
| `diagram-mermaid-flowchart.md` | 流程图 |
| `diagram-mermaid-sequence.md` | 时序图 |
| `diagram-mermaid-class.md` | 类图 |
| `diagram-mermaid-state.md` | 状态图 |
| `diagram-mermaid-er.md` | ER 图 |
| `diagram-mermaid-gantt.md` | 甘特图 |
| `diagram-mermaid-mindmap.md` | 思维导图 |
| `diagram-mermaid-timeline.md` | 时间线 |
| `diagram-mermaid-gitgraph.md` | Git 分支图 |
| `diagram-mermaid-quadrant.md` | 象限图 |
| `diagram-mermaid-journey.md` | 用户旅程 |
| `diagram-mermaid-c4.md` | C4 架构图 |

写图前用 `skill_read(name="html-report", file="references/diagram-mermaid-<类型>.md")` 读对应语法。

### 质量要求

- 一张图只讲一个概念；复杂系统拆成多张。
- 节点文字 2–5 个词；单图 ≤ 20 个节点。
- 连线写清含义；用 `classDef` 给语义分类上色（颜色用主题色）。
- 有标题、有编号；图前后正文不要重复念图里每个字。

## 2. PlantUML / Graphviz（可选）

本 Skill 的 `diagrams/` 带 `render_plantuml.py` 与 `render_graphviz.py`。需要时用 `skill_asset` 复制到沙箱，按脚本说明生成图片后放入 `assets/`；环境不满足就改用 Mermaid，不要卡住。

## 3. 内联 SVG（仅极简图形）

- 只用于 ≤3 个数据点的迷你趋势、进度条、小仪表、简单示意。
- 放在 HTML 内联 `<svg>`，颜色用 `var(--accent)` / `var(--rule)` 等 CSS 变量。
- 涉及坐标轴、图例、多系列或交互时改用 ECharts。

细类模板见 `references/diagram-svg-mini_charts.md`、`diagram-svg-sparkline.md`、`diagram-svg-world_map.md`。
