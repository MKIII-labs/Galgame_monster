// assets/charts.js — 图表与流程图初始化（颜色全部取自页面 CSS 变量）
(function () {
  var style = getComputedStyle(document.documentElement);
  function v(name) { return style.getPropertyValue(name).trim(); }
  var accent = v('--accent');
  var accent2 = v('--accent2');
  var ink = v('--ink');
  var muted = v('--muted');
  var rule = v('--rule');
  var bg2 = v('--bg2');
  var ok = v('--ok');

  var baseText = { fontSize: 13, color: ink, fontFamily: v('--font') || 'sans-serif' };
  var axisLabel = { color: muted, fontSize: 12, fontFamily: v('--font') || 'sans-serif' };
  var splitLine = { lineStyle: { color: rule, type: 'dashed' } };

  function init(id, option) {
    var el = document.getElementById(id);
    if (!el || !window.echarts) return null;
    var chart = window.echarts.init(el, null, { renderer: 'svg' });
    chart.setOption(option);
    window.addEventListener('resize', function () { chart.resize(); });
    return chart;
  }

  // --- Chart 1: 代码量构成 ---
  init('chart-loc', {
    animation: false,
    textStyle: baseText,
    tooltip: {
      appendToBody: true,
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      valueFormatter: function (val) { return Number(val).toLocaleString() + ' 行'; }
    },
    grid: { left: 150, right: 46, top: 12, bottom: 26 },
    xAxis: {
      type: 'value',
      axisLabel: { color: muted, fontSize: 11, formatter: function (x) { return x >= 1000 ? (x / 1000) + 'k' : x; } },
      splitLine: splitLine
    },
    yAxis: {
      type: 'category',
      inverse: true,
      data: [
        'TS 服务端（117.5k）',
        'Web JS（83.6k）',
        'TS 测试（37.1k）',
        'Web CSS（22.4k）',
        '测试夹具 JSON（19.9k）',
        '脚本/桌面/其它（17.6k）',
        '预设技能 MD（9.5k）',
        'Web HTML（3.7k）'
      ],
      axisLine: { lineStyle: { color: rule } },
      axisTick: { show: false },
      axisLabel: axisLabel
    },
    series: [{
      type: 'bar',
      barWidth: 18,
      data: [
        { value: 117461, itemStyle: { color: accent, borderRadius: [0, 5, 5, 0] } },
        { value: 83583, itemStyle: { color: accent, borderRadius: [0, 5, 5, 0] } },
        { value: 37139, itemStyle: { color: accent2 + 'cc', borderRadius: [0, 5, 5, 0] } },
        { value: 22359, itemStyle: { color: accent, borderRadius: [0, 5, 5, 0] } },
        { value: 19890, itemStyle: { color: accent2 + 'cc', borderRadius: [0, 5, 5, 0] } },
        { value: 17644, itemStyle: { color: muted + '99', borderRadius: [0, 5, 5, 0] } },
        { value: 9546, itemStyle: { color: muted + '99', borderRadius: [0, 5, 5, 0] } },
        { value: 3681, itemStyle: { color: accent, borderRadius: [0, 5, 5, 0] } }
      ],
      label: {
        show: true,
        position: 'right',
        color: muted,
        fontSize: 11,
        formatter: function (p) { return (p.value / 1000).toFixed(1) + 'k'; }
      }
    }]
  });

  // --- Chart 2: 首屏资源分类 ---
  init('chart-eager', {
    animation: false,
    textStyle: baseText,
    tooltip: {
      appendToBody: true,
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      valueFormatter: function (val) { return val + ' KB'; }
    },
    grid: { left: 190, right: 50, top: 12, bottom: 26 },
    xAxis: {
      type: 'value',
      axisLabel: { color: muted, fontSize: 11, formatter: '{value} KB' },
      splitLine: splitLine
    },
    yAxis: {
      type: 'category',
      inverse: true,
      data: [
        '对话核心（27 个）',
        '其它壳层/工具（49 个）',
        'IDE（4 个）',
        '设置子页（19 个）',
        '笔记（4 个）',
        '大厅/工作台/首页（7 个）',
        '知识/轨迹/日志（3 个）',
        '阅读器样式（1 个）'
      ],
      axisLine: { lineStyle: { color: rule } },
      axisTick: { show: false },
      axisLabel: axisLabel
    },
    series: [{
      type: 'bar',
      barWidth: 18,
      data: [
        { value: 1117, itemStyle: { color: accent, borderRadius: [0, 5, 5, 0] } },
        { value: 858, itemStyle: { color: accent + '99', borderRadius: [0, 5, 5, 0] } },
        { value: 410, itemStyle: { color: accent2 + 'cc', borderRadius: [0, 5, 5, 0] } },
        { value: 314, itemStyle: { color: accent2 + 'cc', borderRadius: [0, 5, 5, 0] } },
        { value: 261, itemStyle: { color: accent2 + 'cc', borderRadius: [0, 5, 5, 0] } },
        { value: 210, itemStyle: { color: accent2 + 'cc', borderRadius: [0, 5, 5, 0] } },
        { value: 210, itemStyle: { color: accent2 + 'cc', borderRadius: [0, 5, 5, 0] } },
        { value: 50, itemStyle: { color: accent2 + 'cc', borderRadius: [0, 5, 5, 0] } }
      ],
      label: {
        show: true,
        position: 'right',
        color: muted,
        fontSize: 11,
        formatter: '{c} KB'
      }
    }]
  });

  // --- Chart 3: 性能基线 vs 目标 ---
  init('chart-perf', {
    animation: false,
    textStyle: baseText,
    tooltip: {
      appendToBody: true,
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      valueFormatter: function (val) { return val + ' ms'; }
    },
    legend: {
      top: 2,
      right: 8,
      itemWidth: 12,
      itemHeight: 10,
      textStyle: { color: muted, fontSize: 12 },
      data: ['当前基线', '2× 门禁目标']
    },
    grid: { left: 56, right: 30, top: 44, bottom: 34 },
    xAxis: {
      type: 'category',
      data: ['FCP', 'DCL', 'TBT', '31MB 序列化', '31MB 冷读解析'],
      axisLine: { lineStyle: { color: rule } },
      axisTick: { show: false },
      axisLabel: { color: muted, fontSize: 12, interval: 0 }
    },
    yAxis: {
      type: 'value',
      name: 'ms',
      nameTextStyle: { color: muted, fontSize: 11 },
      axisLabel: { color: muted, fontSize: 11 },
      splitLine: splitLine
    },
    series: [
      {
        name: '当前基线',
        type: 'bar',
        barWidth: 20,
        itemStyle: { color: muted + '99', borderRadius: [4, 4, 0, 0] },
        label: { show: true, position: 'top', color: muted, fontSize: 11 },
        data: [288, 340, 91, 65, 94]
      },
      {
        name: '2× 门禁目标',
        type: 'bar',
        barWidth: 20,
        itemStyle: { color: accent, borderRadius: [4, 4, 0, 0] },
        label: { show: true, position: 'top', color: accent, fontSize: 11, fontWeight: 700 },
        data: [144, 170, 45, 15, 20]
      }
    ]
  });

  // --- Chart 4: 代码量分层当前 / 方案 A / 严格 −50% ---
  init('chart-code', {
    animation: false,
    textStyle: baseText,
    tooltip: {
      appendToBody: true,
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      valueFormatter: function (val) { return val + 'k 行'; }
    },
    legend: {
      top: 2,
      right: 8,
      itemWidth: 12,
      itemHeight: 10,
      textStyle: { color: muted, fontSize: 12 },
      data: ['当前', '方案 A（结构收敛）', '严格 −50% 目标']
    },
    grid: { left: 56, right: 24, top: 44, bottom: 34 },
    xAxis: {
      type: 'category',
      data: ['TS 服务端', 'Web JS', 'Web CSS', 'Web HTML'],
      axisLine: { lineStyle: { color: rule } },
      axisTick: { show: false },
      axisLabel: { color: muted, fontSize: 12, interval: 0 }
    },
    yAxis: {
      type: 'value',
      name: '千行',
      nameTextStyle: { color: muted, fontSize: 11 },
      axisLabel: { color: muted, fontSize: 11, formatter: '{value}k' },
      splitLine: splitLine
    },
    series: [
      {
        name: '当前',
        type: 'bar',
        barWidth: 18,
        itemStyle: { color: muted + '99', borderRadius: [4, 4, 0, 0] },
        label: { show: true, position: 'top', color: muted, fontSize: 10 },
        data: [117.5, 83.6, 22.4, 3.7]
      },
      {
        name: '方案 A（结构收敛）',
        type: 'bar',
        barWidth: 18,
        itemStyle: { color: accent, borderRadius: [4, 4, 0, 0] },
        label: { show: true, position: 'top', color: accent, fontSize: 10, fontWeight: 700 },
        data: [85, 60, 14, 3.7]
      },
      {
        name: '严格 −50% 目标',
        type: 'bar',
        barWidth: 18,
        itemStyle: { color: accent2 + 'cc', borderRadius: [4, 4, 0, 0] },
        label: { show: true, position: 'top', color: accent2, fontSize: 10 },
        data: [58.8, 41.8, 11.2, 1.9]
      }
    ]
  });

  // --- Mermaid：执行路线图 ---
  if (window.mermaid) {
    window.mermaid.initialize({
      startOnLoad: true,
      securityLevel: 'loose',
      theme: 'base',
      fontFamily: v('--font') || 'sans-serif',
      themeVariables: {
        primaryColor: accent + '14',
        primaryTextColor: ink,
        primaryBorderColor: accent,
        lineColor: accent,
        secondaryColor: accent2 + '18',
        tertiaryColor: bg2,
        clusterBkg: bg2,
        edgeLabelBackground: bg2,
        fontSize: '13px'
      },
      flowchart: { htmlLabels: true, curve: 'linear', useMaxWidth: true }
    });
  }
})();
