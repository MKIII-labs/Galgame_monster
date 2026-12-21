/* IDE 体验优化方案 · 图表脚本（所有颜色取自页面 CSS 变量） */
(function () {
  var root = getComputedStyle(document.documentElement);
  var css = function (name) { return root.getPropertyValue(name).trim(); };
  var accent = css('--accent');
  var accent2 = css('--accent2');
  var ink = css('--ink');
  var muted = css('--muted');
  var rule = css('--rule');
  var bg2 = css('--bg2');
  var fontFamily = getComputedStyle(document.body).fontFamily;
  var charts = [];

  function mount(id, option) {
    var el = document.getElementById(id);
    if (!el || !window.echarts) return;
    var chart = window.echarts.init(el, null, { renderer: 'svg' });
    option.textStyle = Object.assign({ fontFamily: fontFamily, color: muted }, option.textStyle || {});
    option.animation = false;
    chart.setOption(option);
    charts.push(chart);
  }

  var axisCommon = {
    axisLine: { lineStyle: { color: rule } },
    axisTick: { show: false },
    axisLabel: { color: muted, fontSize: 11 },
    splitLine: { lineStyle: { color: rule, type: 'dashed' } }
  };
  var tooltipCommon = {
    appendToBody: true,
    backgroundColor: bg2,
    borderColor: rule,
    textStyle: { color: ink, fontSize: 12 },
    confine: true
  };

  /* 图 1 · IDE-CI 摩擦成本构成（堆叠横向柱） */
  (function () {
    var dims = [
      { name: 'R 反馈响应 25%', base: 0.2500, target: 0.0625, color: accent },
      { name: 'E 任务效率 20%', base: 0.2000, target: 0.0700, color: accent2 },
      { name: 'C 认知负荷 15%', base: 0.1500, target: 0.0525, color: accent + 'cc' },
      { name: 'K 一致可预期 15%', base: 0.1500, target: 0.0375, color: accent2 + 'cc' },
      { name: 'S 稳定可恢复 10%', base: 0.1000, target: 0.0050, color: accent + '88' },
      { name: 'A 无障碍包容 15%', base: 0.1500, target: 0.0270, color: accent2 + '88' }
    ];
    var series = dims.map(function (d) {
      return {
        name: d.name,
        type: 'bar',
        stack: 'friction',
        barWidth: 46,
        itemStyle: { color: d.color },
        emphasis: { focus: 'series' },
        data: [d.target, d.base]
      };
    });
    mount('chart-friction', {
      color: dims.map(function (d) { return d.color; }),
      legend: {
        top: 0,
        left: 0,
        right: 0,
        itemWidth: 10,
        itemHeight: 10,
        itemGap: 8,
        textStyle: { color: muted, fontSize: 10.5 }
      },
      grid: { left: 16, right: 30, top: 62, bottom: 46, containLabel: true },
      tooltip: Object.assign({}, tooltipCommon, {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: function (params) {
          var total = 0;
          var rows = params.map(function (p) {
            total += Number(p.value) || 0;
            return p.marker + p.seriesName + '：' + (Number(p.value) || 0).toFixed(4);
          });
          return '<b>' + params[0].axisValue + '</b><br>' + rows.join('<br>') + '<br><b>合计：' + total.toFixed(4) + '</b>';
        }
      }),
      xAxis: Object.assign({}, axisCommon, {
        type: 'value',
        max: 1.0,
        interval: 0.25,
        name: '加权摩擦成本（基线 = 1.00）',
        nameLocation: 'middle',
        nameGap: 26,
        nameTextStyle: { color: muted, fontSize: 11 },
        axisLabel: { color: muted, fontSize: 11, formatter: function (v) { return Number(v).toFixed(2); } }
      }),
      yAxis: Object.assign({}, axisCommon, {
        type: 'category',
        data: ['目标 ≤ 0.25', '基线 1.00'],
        splitLine: { show: false },
        axisLabel: { color: ink, fontSize: 12, fontWeight: 700 }
      }),
      graphic: [
        {
          type: 'text',
          right: 18,
          top: 34,
          style: {
            text: '×4 = IDE-CI 400（+300%）',
            fill: accent,
            font: '700 12px ' + fontFamily
          }
        }
      ],
      series: series
    });
  })();

  /* 图 2 · 8 个标准任务摩擦指数（分组横向柱） */
  (function () {
    var tasks = ['打开-定位-编辑-保存', '全仓搜索-替换-撤销', '诊断-跳转-修复', 'AI 补全触发-接受/拒绝', 'AI 变更审阅-决策', 'Git 暂存-diff-提交', '分屏预览-导出', '终端新建-切换-恢复'];
    var targets = [36, 38, 34, 28, 36, 38, 34, 31];
    mount('chart-journeys', {
      color: [muted, accent2],
      legend: {
        top: 0,
        left: 0,
        itemWidth: 12,
        itemHeight: 10,
        textStyle: { color: muted, fontSize: 11 },
        data: ['基线（指数 100）', '目标（指数）']
      },
      grid: { left: 16, right: 46, top: 38, bottom: 46, containLabel: true },
      tooltip: Object.assign({}, tooltipCommon, {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: function (params) {
          var i = params[0].dataIndex;
          return '<b>#' + (i + 1) + ' ' + tasks[i] + '</b><br>' + params[0].marker + '基线：100<br>' + params[1].marker + '目标：' + targets[i] + '（摩擦比 ' + (targets[i] / 100).toFixed(2) + '）';
        }
      }),
      xAxis: Object.assign({}, axisCommon, {
        type: 'value',
        max: 105,
        name: '摩擦指数（基线 = 100）',
        nameLocation: 'middle',
        nameGap: 26,
        nameTextStyle: { color: muted, fontSize: 11 }
      }),
      yAxis: Object.assign({}, axisCommon, {
        type: 'category',
        inverse: true,
        data: tasks,
        splitLine: { show: false },
        axisLabel: { color: ink, fontSize: 11.5 }
      }),
      series: [
        {
          name: '基线（指数 100）',
          type: 'bar',
          barWidth: 12,
          itemStyle: { color: muted, opacity: 0.35 },
          data: tasks.map(function () { return 100; })
        },
        {
          name: '目标（指数）',
          type: 'bar',
          barWidth: 12,
          itemStyle: { color: accent2 },
          label: { show: true, position: 'right', color: accent2, fontSize: 11, fontWeight: 700, formatter: function (p) { return p.value + '（' + (p.value / 100).toFixed(2) + '）'; } },
          data: targets,
          markLine: {
            symbol: ['none', 'none'],
            silent: true,
            lineStyle: { color: accent, type: 'dashed', width: 1.5 },
            label: { show: false },
            data: [{ xAxis: 35 }]
          }
        }
      ]
    });
  })();

  /* 图 3 · 代码量瀑布：9,643 → 4,780 */
  (function () {
    var categories = ['基线', 'DOM/组件化去重', '命令/入口统一', '审阅/Diff 统一', '平台能力复用', 'CSS 收敛', '旧适配清理', '目标'];
    var bases = [0, 7693, 6913, 6013, 5493, 4996, 4780, 0];
    var visible = [9643, 1950, 780, 900, 520, 497, 216, 4780];
    var colors = [accent + 'b3', accent2, accent2, accent2, accent2, accent2, accent2, accent];
    var labels = ['9,643', '−1,950', '−780', '−900', '−520', '−497', '−216', '4,780'];
    mount('chart-code', {
      grid: { left: 16, right: 22, top: 34, bottom: 74, containLabel: true },
      tooltip: Object.assign({}, tooltipCommon, {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: function (params) {
          var p = params[params.length - 1];
          var i = p.dataIndex;
          if (i === 0) return '<b>基线</b>：9,643 行（453.7 KB）';
          if (i === categories.length - 1) return '<b>目标</b>：4,780 行（−50.4%）';
          var before = i === 1 ? 9643 : bases[i];
          var after = before - visible[i];
          return '<b>' + categories[i] + '</b><br>削减：−' + visible[i].toLocaleString() + ' 行<br>' + before.toLocaleString() + ' → ' + after.toLocaleString();
        }
      }),
      xAxis: Object.assign({}, axisCommon, {
        type: 'category',
        data: categories,
        axisLabel: { color: muted, fontSize: 10.5, interval: 0, rotate: 26 },
        splitLine: { show: false }
      }),
      yAxis: Object.assign({}, axisCommon, {
        type: 'value',
        max: 11000,
        name: '代码行数',
        nameTextStyle: { color: muted, fontSize: 11 },
        axisLabel: { color: muted, fontSize: 11 }
      }),
      series: [
        {
          name: '占位',
          type: 'bar',
          stack: 'water',
          silent: true,
          itemStyle: { color: 'transparent' },
          emphasis: { disabled: true },
          tooltip: { show: false },
          data: bases
        },
        {
          name: '代码行数',
          type: 'bar',
          stack: 'water',
          barWidth: '52%',
          data: visible.map(function (v, i) {
            return {
              value: v,
              itemStyle: {
                color: colors[i],
                borderRadius: i === 0 || i === visible.length - 1 ? [6, 6, 0, 0] : 0
              }
            };
          }),
          label: {
            show: true,
            position: 'top',
            color: ink,
            fontSize: 11,
            fontWeight: 700,
            formatter: function (p) { return labels[p.dataIndex]; }
          }
        }
      ]
    });
  })();

  /* 图 4 · 阶段目标轨迹：LOC 与 IDE-CI */
  (function () {
    var phases = ['M0 基线', 'M1 内核', 'M2 组件化', 'M3 审阅统一', 'M4 体验打磨', 'M5 收尾'];
    var loc = [9643, 10400, 8300, 6700, 5200, 4780];
    var ci = [100, 105, 180, 290, 360, 400];
    mount('chart-phases', {
      color: [accent, accent2],
      legend: {
        top: 0,
        left: 0,
        itemWidth: 12,
        itemHeight: 10,
        textStyle: { color: muted, fontSize: 11 },
        data: ['IDE 产品代码行数', 'IDE-CI（舒适度）']
      },
      grid: { left: 16, right: 20, top: 52, bottom: 32, containLabel: true },
      tooltip: Object.assign({}, tooltipCommon, {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: function (params) {
          var i = params[0].dataIndex;
          return '<b>' + phases[i] + '</b><br>' + params[0].marker + '代码行数：' + loc[i].toLocaleString() + '<br>' + params[1].marker + 'IDE-CI：' + ci[i] + (i === 5 ? '（+300%）' : '');
        }
      }),
      xAxis: Object.assign({}, axisCommon, {
        type: 'category',
        data: phases,
        splitLine: { show: false },
        axisLabel: { color: muted, fontSize: 11 }
      }),
      yAxis: [
        Object.assign({}, axisCommon, {
          type: 'value',
          name: '行数',
          max: 12000,
          nameTextStyle: { color: muted, fontSize: 11 },
          axisLabel: { color: muted, fontSize: 11, formatter: function (v) { return v >= 1000 ? (v / 1000) + 'k' : v; } }
        }),
        Object.assign({}, axisCommon, {
          type: 'value',
          name: 'IDE-CI',
          min: 0,
          max: 450,
          nameTextStyle: { color: muted, fontSize: 11 },
          splitLine: { show: false }
        })
      ],
      series: [
        {
          name: 'IDE 产品代码行数',
          type: 'bar',
          barWidth: '42%',
          yAxisIndex: 0,
          itemStyle: { color: accent, borderRadius: [6, 6, 0, 0], opacity: 0.82 },
          data: loc,
          label: { show: true, position: 'top', color: ink, fontSize: 10.5, fontWeight: 700, formatter: function (p) { return Number(p.value).toLocaleString(); } }
        },
        {
          name: 'IDE-CI（舒适度）',
          type: 'line',
          yAxisIndex: 1,
          smooth: false,
          symbol: 'circle',
          symbolSize: 7,
          lineStyle: { width: 2.5, color: accent2 },
          itemStyle: { color: accent2 },
          data: ci,
          label: { show: true, position: 'top', color: accent2, fontSize: 10.5, fontWeight: 700, formatter: function (p) { return p.value + (p.dataIndex === 5 ? ' (+300%)' : ''); } }
        }
      ]
    });
  })();

  window.addEventListener('resize', function () {
    charts.forEach(function (chart) { chart.resize(); });
  });
})();
