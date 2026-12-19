'use strict';

/* 图谱视图共享层（知识库图谱 / 笔记图谱共用）：
   主题配色、节点颜色、vis-network 中英文语言表。
   依赖 core.js 的 isDarkTheme()；本文件需在 knowledge.js / notes.js 之前加载。 */

// 把 hex 按比例加深/变浅（amt 为负＝加深）
function shadeColor(hex, amt) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return hex;
  const num = parseInt(m[1], 16);
  const f = (v) => Math.max(0, Math.min(255, Math.round(v + v * amt)));
  const r = f((num >> 16) & 255), g = f((num >> 8) & 255), b = f(num & 255);
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

// hex → rgba(...)，用于从主题色派生出半透明底 / 光晕
function hexAlpha(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return hex;
  const num = parseInt(m[1], 16);
  return 'rgba(' + ((num >> 16) & 255) + ',' + ((num >> 8) & 255) + ',' +
    (num & 255) + ',' + a + ')';
}

/* 图谱通用配色：统一从 CSS token 读取，避免 JS 里再维护一份明暗两套颜色。
   知识库、笔记图谱都用这一份；主题切换后重绘即可生效。 */
function graphTheme() {
  const cs = getComputedStyle(document.documentElement);
  const pick = (name, fallback) => {
    const v = String(cs.getPropertyValue(name) || '').trim();
    return v || fallback;
  };
  const dark = isDarkTheme();
  const accent = pick('--accent', '#4d6bfe');
  const warn = pick('--warn', '#c98a12');
  return {
    dark: dark,
    graphBg: pick('--kb-graph-bg', dark ? '#17181b' : '#eef0f4'),
    dot: pick('--kb-graph-dot', dark ? '#2c2f35' : '#d5d9e0'),
    nodeBg: pick('--kb-node-bg', dark ? '#3a3f48' : '#ffffff'),
    nodeBorder: pick('--kb-node-border', dark ? '#5e6673' : '#aab2bf'),
    nodeShadow: pick('--kb-node-shadow', 'rgba(0,0,0,.35)'),
    edge: pick('--kb-edge', dark ? '#8f95a1' : '#8b8f99'),
    labelBg: pick('--kb-label-bg', dark ? '#17181b' : '#eef0f4'),
    font: pick('--text', dark ? '#e8eaed' : '#16181d'),
    accent: accent,
    accentSoft: pick('--accent-soft', hexAlpha(accent, .16)),
    warn: warn,
    warnSoft: hexAlpha(warn, .15),
  };
}

// 单个节点的 vis 配色：hex 为空＝默认节点（跟随主题），否则用自定义填充色
function graphNodeColor(hex, th) {
  const t = th || graphTheme();
  if (!hex) {
    return {
      background: t.nodeBg,
      border: t.nodeBorder,
      highlight: { background: t.nodeBg, border: t.accent },
      hover: { background: shadeColor(t.nodeBg, t.dark ? .08 : -.04), border: t.accent },
    };
  }
  const border = shadeColor(hex, -0.28);
  return {
    background: hex,
    border: border,
    highlight: { background: hex, border: t.accent },
    hover: { background: shadeColor(hex, .08), border: border },
  };
}

// vis-network 的语言表（知识库图谱 / 笔记图谱共用）。
// 注意：locales 是「整体替换」内置表，且 vis 内部会回退读取 locales["en"]["close"]，
// 所以 en 与 cn 都必须给全，否则初始化时抛 "Cannot read properties of undefined (reading 'close')"。
const VIS_LOCALES = {
  en: {
    edit: 'Edit', del: 'Delete selected', back: 'Back',
    addNode: 'Add Node', addEdge: 'Add Edge', editNode: 'Edit Node', editEdge: 'Edit Edge',
    addDescription: 'Click in an empty space to place a new node.',
    edgeDescription: 'Click on a node and drag the edge to another node to connect them.',
    editEdgeDescription: 'Click on the control points and drag them to a node to connect to it.',
    createEdgeError: 'Cannot link edges to a cluster.',
    deleteClusterError: 'Clusters cannot be deleted.',
    editClusterError: 'Clusters cannot be edited.',
    close: 'Close',
  },
  cn: {
    edit: '编辑', del: '删除所选', back: '返回',
    addNode: '添加节点', addEdge: '添加连线', editNode: '编辑节点', editEdge: '编辑连线',
    addDescription: '单击空白处放置新节点。',
    edgeDescription: '按住鼠标从一个节点拖到另一个节点即可连线。',
    editEdgeDescription: '拖动控制点到另一个节点以改接连线。',
    createEdgeError: '无法把连线连接到边。',
    deleteClusterError: '无法删除群组。',
    editClusterError: '无法编辑群组。',
    close: '关闭',
  },
};
