# 设计系统规范

## 1. 硬性约束

- 颜色全部走 CSS 变量：`--bg`、`--bg2`、`--ink`、`--muted`、`--rule`、`--accent`、`--accent2`。规则里不写死 hex，图表也从这些变量取色。
- 层级靠字号、字重、留白与颜色，不要堆多套字体族。
- 正文 ≥ 14px，图注 / 注释 ≥ 12px；可点击元素点击区 ≥ 24×24px（手机 44×44px）。
- 正文文字与背景对比度 ≥ 4.5:1；大号标题 / 次要文字 ≥ 3:1。
- 版心居中 `margin:0 auto`，配 `max-width`；多列在 ≤600px 全部折叠为单列。
- 所有 `<table>` 包 `.table-wrap { overflow-x:auto; overflow-y:auto; max-height:600px; }`；表格不放进双栏 / 多列网格；长 URL 使用 `word-break:break-all`。
- `@media print`：隐藏交互控件，章节处避免截断。

## 2. 字体（canvas-fonts/ 可用）

用 `skill_asset` 把需要的字体从 `canvas-fonts/` 复制到交付目录 `_shared/fonts/`，再写 `@font-face`：

```css
@font-face {
  font-family: 'Outfit';
  src: url('./_shared/fonts/Outfit-Regular.ttf') format('truetype');
  font-weight: 400;
  font-display: swap;
}
@font-face {
  font-family: 'Outfit';
  src: url('./_shared/fonts/Outfit-Bold.ttf') format('truetype');
  font-weight: 700;
  font-display: swap;
}
```

可用字体族（目录内为 TTF，许可文件为 `*-OFL.txt`）：

| 类别 | 可选字体 | 适合气质 |
|---|---|---|
| 现代无衬线 | Outfit、InstrumentSans、WorkSans、BricolageGrotesque、GeistMono(等宽)、DMMono(等宽)、RedHatMono(等宽)、IBMPlexMono(等宽)、JetBrainsMono(等宽) | 产品 / 技术 / 报告 / 仪表盘 |
| 衬线 / 编辑风 | InstrumentSerif、CrimsonPro、Lora、LibreBaskerville、IBMPlexSerif、YoungSerif、Italiana、Gloock | 研究 / 白皮书 / 品牌 / 人文 |
| 展示 / 标题 | BigShoulders、Boldonse、Jura、Tektur、NationalPark、PoiretOne、Silkscreen、PixelifySans、EricaOne、ArsenalSC、NothingYouCouldDo、SmoochSans | 封面大字 / 科技感 / 个性标题 |

正文字体优先选可读性高、带 Regular + Bold 的家族；等宽用于数字、代码、指标标签。每份报告最多 2 个族（标题 + 正文）+ 1 个等宽。

## 3. 设计风格模式

### Solid（默认）
- 实色背景、实线边框、克制的阴影。
- 适合企业 / 正式 / 金融 / 政府 / 学术白皮书。

### Fresh Gradient（轻量现代）
- 页面底层叠 2–3 个低饱和 `radial-gradient`，透明度 0.06–0.10。
- 卡片用 `rgba(255,255,255,0.7)` + `backdrop-filter: blur(10px)`。
- 标题下划线 / 激活态 / 主按钮用 `linear-gradient(135deg, accent, accent2)`。
- 边框 / 阴影用主色低透明度 `rgba(accent, 0.10–0.15)`。
- 正文保持深色可读；除统计数字外不用渐变文字。

当用户提到「清新 / 渐变 / 毛玻璃 / 玻璃拟态 / glassmorphism」，或领域是通用软件 / 教育 / 娱乐且没有更正式的偏好时，用 Fresh Gradient；否则用 Solid。

## 4. 起始 CSS（可按计划改造）

```css
:root {
  --bg: #ffffff;
  --bg2: #f5f5f5;
  --ink: #1a1a1a;
  --muted: #6b7280;
  --rule: #e5e7eb;
  --accent: #2563eb;
  --accent2: #7c3aed;
  --font: 'Outfit', system-ui, sans-serif;
  --font-mono: 'JetBrainsMono', ui-monospace, monospace;
  --max: 920px;
  --radius: 10px;
}

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
html { font-size: 16px; scroll-behavior: smooth; }
body {
  font-family: var(--font);
  color: var(--ink);
  background: var(--bg);
  line-height: 1.7;
  padding: 2.5rem 1rem;
}
article.page { max-width: var(--max); margin: 0 auto; }
h1 { font-size: clamp(2rem, 4vw, 3rem); line-height: 1.15; letter-spacing: -0.02em; }
h2 { font-size: clamp(1.4rem, 2.5vw, 1.9rem); margin: 3rem 0 1rem; }
h3 { font-size: 1.15rem; margin: 1.6rem 0 0.6rem; }
p { margin: 0.8rem 0; }
a { color: var(--accent); }
mark.key { background: none; color: var(--accent); font-weight: 600; }
code, .mono { font-family: var(--font-mono); }
```

## 5. 图表 / 图片 / 引用样式

```css
.diagram { margin: 2rem 0; text-align: center; }
.diagram img { max-width: 100%; height: auto; border: 1px solid var(--rule); border-radius: 4px; }
.diagram figcaption { font-size: 0.8rem; color: var(--muted); margin-top: 0.5rem; }
.chart-figure { margin: 2rem 0; }
.chart-figure figcaption { font-size: 0.95rem; font-weight: 600; color: var(--ink); margin-bottom: 0.75rem; }
.figure-row { display: flex; gap: 1.5rem; margin: 2rem 0; }
.figure-row .diagram { flex: 1; margin: 0; }
.figure-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 1.5rem; margin: 2rem 0; }
.table-wrap { overflow-x: auto; overflow-y: auto; max-height: 600px; margin: 1.5rem 0; }
.table-wrap table { width: 100%; border-collapse: collapse; }
@media (max-width: 600px) {
  .figure-row { flex-direction: column; }
  .figure-grid { grid-template-columns: 1fr; }
  .table-wrap table { min-width: 560px; }
}
@media print {
  nav, .interactive { display: none !important; }
  h2 { break-before: page; }
}
```

## 6. 交互与可访问性

- 可点击元素不加 `cursor:pointer` 之外的假按钮；确保不被吸顶栏 / 遮罩覆盖。
- 焦点态可见（`:focus-visible` 用 `outline: 2px solid var(--accent)`）。
- 图片必须有 `alt`；装饰图给空 `alt=""`。
