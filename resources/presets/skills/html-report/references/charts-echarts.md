# ECharts 图表规范

## 1. 必做清单

1. 用 `skill_asset` 复制 `assets/js/echarts.min.js` 到 `<report>/_shared/js/echarts.min.js`。
2. HTML 在 `</body>` 前引用（`src` 放在第一个属性）：
   ```html
   <script src="./_shared/js/echarts.min.js"></script>
   <script src="assets/charts.js"></script>
   ```
3. **所有图表初始化逻辑写在外部 `assets/charts.js`**，不写内联 `<script>`，不用 CDN。
4. 每个图包在 `<figure class="chart-figure">` 里，并给 `<figcaption>` 标题：
   ```html
   <figure class="chart-figure">
     <figcaption>图 1：各方案耗时对比</figcaption>
     <div id="chart-latency" style="width:100%;min-height:400px"></div>
   </figure>
   ```
5. 用 `echarts.init(el, null, { renderer: 'svg' })`；`animation: false`；`tooltip.appendToBody: true`；每个图加 `resize` 监听。
6. 所有定量数据图（柱 / 折线 / 饼 / 雷达 / 热力 / 桑基 / 散点 / 漏斗 / 仪表盘等）只用 ECharts；禁止 matplotlib / seaborn / plotly 生成 PNG 充当图表。

## 2. 颜色必须来自主题变量

在 `charts.js` 顶部读一次：

```javascript
(function () {
  var style = getComputedStyle(document.documentElement);
  var accent = style.getPropertyValue('--accent').trim();
  var accent2 = style.getPropertyValue('--accent2').trim();
  var ink = style.getPropertyValue('--ink').trim();
  var muted = style.getPropertyValue('--muted').trim();
  var rule = style.getPropertyValue('--rule').trim();
  var bg2 = style.getPropertyValue('--bg2').trim();

  var el = document.getElementById('chart-latency');
  if (!el || !window.echarts) return;
  var chart = echarts.init(el, null, { renderer: 'svg' });
  chart.setOption({
    color: [accent, accent2],
    tooltip: { trigger: 'axis', appendToBody: true },
    xAxis: {
      type: 'category',
      data: ['A', 'B', 'C'],
      axisLine: { lineStyle: { color: rule } },
      axisLabel: { color: muted }
    },
    yAxis: {
      type: 'value',
      axisLine: { lineStyle: { color: rule } },
      axisLabel: { color: muted },
      splitLine: { lineStyle: { color: rule, opacity: 0.3 } }
    },
    series: [{ type: 'bar', data: [120, 200, 150], barMaxWidth: 42 }],
    animation: false
  });
  window.addEventListener('resize', function () { chart.resize(); });
})();
```

配色规则：

- 单系列：主色 `accent`。
- 多系列：`[accent, accent2, muted, accent + '99', accent2 + '99']` 这类从变量派生的组合，不用默认色板。
- 热力图 / 连续映射：`visualMap.inRange.color: [bg2, accent2, accent]`。
- 正负 / 对比：`accent` 对 `accent2`。
- 轴标签 / 图例用 `muted` / `ink`，网格线用 `rule`。

禁止：彩虹 / viridis 等 matplotlib 色板、写死 hex、ECharts 默认配色。

## 3. 类型选择

| 数据关系 | 推荐类型 |
|---|---|
| 分类对比 / 排名 | 柱状、条形、分组柱、发散条形 |
| 时间趋势 / 变化 | 折线、面积、堆叠面积 |
| 占比构成 | 饼、环、树图 |
| 多维评分 | 雷达 |
| 矩阵密度 | 热力图 |
| 流转 / 转化 | 桑基、漏斗 |
| 分布 / 相关性 | 散点、箱线 |
| 单指标进度 | 仪表盘 / 进度条 |
| 层级结构 | 树图、矩形树图 |
| 关系网络 | 关系图 |

## 4. 热力图注意

- y 轴分类 ≥ 6 时容器 `min-height: 560px` 或按 `分类数 × 50 + 120` 计算；`grid.top ≥ 30` 防止顶部裁切。
- 轴上的分类必须至少有一个数据点；无数据格子显式填 `'-'`，在 `visualMap.outOfRange.color` 设 `'transparent'`，label formatter 显示 `N/A`（`muted` 色）；`splitArea: { show: false }`。

## 5. 图表质量

- 标题必填：`figcaption` 或紧邻的 `<h3>`。
- 坐标轴有单位；图例只在多系列时出现；不堆 3D / 花哨动效。
- 窄屏下用 `min-height` 与 `resize` 保持可读；不需要的图不要为了凑数加。
