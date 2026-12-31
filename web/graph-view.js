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
  return 'rgba(' + ((num >> 16) & 255) + ',' + ((num >> 8) & 255) + ',' + (num & 255) + ',' + a + ')';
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
    dark: dark, graphBg: pick('--kb-graph-bg', dark ? '#17181b' : '#eef0f4'),
    dot: pick('--kb-graph-dot', dark ? '#2c2f35' : '#d5d9e0'), nodeBg: pick('--kb-node-bg', dark ? '#3a3f48' : '#ffffff'),
    nodeBorder: pick('--kb-node-border', dark ? '#5e6673' : '#aab2bf'),
    nodeShadow: pick('--kb-node-shadow', 'rgba(0,0,0,.35)'), edge: pick('--kb-edge', dark ? '#8f95a1' : '#8b8f99'),
    labelBg: pick('--kb-label-bg', dark ? '#17181b' : '#eef0f4'), font: pick('--text', dark ? '#e8eaed' : '#16181d'),
    accent: accent, accentSoft: pick('--accent-soft', hexAlpha(accent, .16)), warn: warn, warnSoft: hexAlpha(warn, .15),
  };
}
// 单个节点的 vis 配色：hex 为空＝默认节点（跟随主题），否则用自定义填充色
function graphNodeColor(hex, th) {
  const t = th || graphTheme();
  if (!hex) {
    return {
      background: t.nodeBg, border: t.nodeBorder, highlight: { background: t.nodeBg, border: t.accent },
      hover: { background: shadeColor(t.nodeBg, t.dark ? .08 : -.04), border: t.accent },
    };
  }
  const border = shadeColor(hex, -0.28);
  return {
    background: hex, border: border, highlight: { background: hex, border: t.accent },
    hover: { background: shadeColor(hex, .08), border: border },
  };
}
// vis-network 的语言表（知识库图谱 / 笔记图谱共用）。
// 注意：locales 是「整体替换」内置表，且 vis 内部会回退读取 locales["en"]["close"]，
// 所以 en 与 cn 都必须给全，否则初始化时抛 "Cannot read properties of undefined (reading 'close')"。
/* ============================================================
   UX-17 / UX-19 图谱可访问性与大图降级（知识库 / 笔记图谱共用）
   - 文字摘要 + 数据表：画布内容对读屏 / 键盘用户有等价文本
   - 降级：节点 / 关系超过上限时只绘制连接最多的子图，并关闭物理动画
   ============================================================ */
function gmGraphReduceMotion() {
  try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; }
}
function gmGraphLowPower() {
  const nav = typeof navigator !== 'undefined' ? navigator : {};
  const mem = Number(nav.deviceMemory) || 0;
  const cores = Number(nav.hardwareConcurrency) || 0;
  return (mem > 0 && mem <= 2) || (cores > 0 && cores <= 2);
}
function gmGraphDegradeLimit(nodes, edges, opts) {
  const list = Array.isArray(nodes) ? nodes : [];
  const es = Array.isArray(edges) ? edges : [];
  const o = opts || {};
  const cap = Math.max(40, Number(o.maxNodes) || 240);
  const maxEdges = cap * 3;
  if (list.length <= cap && es.length <= maxEdges) {
    return { nodes: list, edges: es, hiddenNodes: 0, hiddenEdges: 0, degraded: false, limit: cap };
  }
  const keepSet = new Set(Array.isArray(o.keep) ? o.keep : []);
  const deg = new Map();
  es.forEach((e) => { deg.set(e.from, (deg.get(e.from) || 0) + 1); deg.set(e.to, (deg.get(e.to) || 0) + 1); });
  const sorted = list.slice().sort((a, b) => (deg.get(b.id) || 0) - (deg.get(a.id) || 0));
  const keptKeep = sorted.filter((n) => keepSet.has(n.id));
  const rest = sorted.filter((n) => !keepSet.has(n.id));
  const kept = keptKeep.concat(rest.slice(0, Math.max(0, cap - keptKeep.length)));
  const idSet = new Set(kept.map((n) => n.id));
  let keptEdges = es.filter((e) => idSet.has(e.from) && idSet.has(e.to));
  if (keptEdges.length > maxEdges) keptEdges = keptEdges.slice(0, maxEdges);
  return {
    nodes: kept, edges: keptEdges, hiddenNodes: list.length - kept.length,
    hiddenEdges: es.length - keptEdges.length, degraded: true, limit: cap,
  };
}
function gmGraphSummaryHtml(nodes, edges, opts) {
  const o = opts || {};
  const list = Array.isArray(nodes) ? nodes : [];
  const es = Array.isArray(edges) ? edges : [];
  const esc = (s) => (typeof escapeHtml === 'function' ? escapeHtml(String(s))
    : String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const labelOf = (n) => String((n && (n.label || n.title || n.id)) || '未命名');
  const deg = new Map();
  es.forEach((e) => { deg.set(e.from, (deg.get(e.from) || 0) + 1); deg.set(e.to, (deg.get(e.to) || 0) + 1); });
  const ranked = list.slice().sort((a, b) => (deg.get(b.id) || 0) - (deg.get(a.id) || 0));
  const topText = ranked.slice(0, 6).map((n) => labelOf(n) + '（' + (deg.get(n.id) || 0) + '）').join('、');
  const nameById = new Map(list.map((n) => [n.id, labelOf(n)]));
  const nodeRows = ranked.slice(0, 40).map((n) =>
    '<tr><td>' + esc(labelOf(n)) + '</td><td>' + (deg.get(n.id) || 0) + '</td></tr>').join('');
  const edgeRows = es.slice(0, 60).map((e) =>
    '<tr><td>' + esc(nameById.get(e.from) || e.from) + '</td><td>'
    + esc(e.label || e.relation || '关联') + '</td><td>' + esc(nameById.get(e.to) || e.to) + '</td></tr>').join('');
  const title = o.title || '图谱';
  const sr = title + '文字摘要：共 ' + list.length + ' 个节点、' + es.length + ' 条关系'
    + (topText ? '；连接最多的是 ' + topText : '') + '。';
  return '<p class="gm-graph-sum-sr">' + esc(sr) + '</p>'
    + '<details class="gm-graph-details"><summary>' + esc(title + '数据表（' + list.length + ' 节点 / ' + es.length + ' 关系）') + '</summary>'
    + (o.note ? '<p class="gm-graph-note">' + esc(o.note) + '</p>' : '')
    + '<p class="gm-graph-note">连接最多的节点：' + esc(topText || '无') + '</p>'
    + '<table class="gm-data-table"><caption>节点（按连接数排序，最多 40 条）</caption>'
    + '<thead><tr><th>节点</th><th>连接数</th></tr></thead><tbody>'
    + (nodeRows || '<tr><td>无</td><td>0</td></tr>') + '</tbody></table>'
    + '<table class="gm-data-table"><caption>关系（最多 60 条）</caption>'
    + '<thead><tr><th>起点</th><th>关系</th><th>终点</th></tr></thead><tbody>'
    + (edgeRows || '<tr><td>—</td><td>无</td><td>—</td></tr>') + '</tbody></table></details>';
}
function gmGraphMountSummary(host, nodes, edges, opts) {
  if (!host) return;
  const o = opts || {};
  let box = null;
  for (const child of Array.from(host.children || [])) {
    if (child && child.classList && child.classList.contains('gm-graph-a11y')) { box = child; break; }
  }
  if (!box) {
    box = document.createElement('div');
    box.className = 'gm-graph-a11y';
    host.appendChild(box);
  }
  box.innerHTML = gmGraphSummaryHtml(nodes, edges, o);
  try {
    host.setAttribute('role', 'group');
    host.setAttribute('aria-label', (o.title || '图谱') + '：' + ((nodes || []).length) + ' 个节点、' + ((edges || []).length) + ' 条关系（数据表见下方）');
  } catch (e) { /* 忽略 */ }
}
const VIS_LOCALES = {
  en: {
    edit: 'Edit', del: 'Delete selected', back: 'Back',
    addNode: 'Add Node', addEdge: 'Add Edge', editNode: 'Edit Node', editEdge: 'Edit Edge',
    addDescription: 'Click in an empty space to place a new node.',
    edgeDescription: 'Click on a node and drag the edge to another node to connect them.',
    editEdgeDescription: 'Click on the control points and drag them to a node to connect to it.',
    createEdgeError: 'Cannot link edges to a cluster.', deleteClusterError: 'Clusters cannot be deleted.',
    editClusterError: 'Clusters cannot be edited.', close: 'Close',
  }, cn: {
    edit: '编辑', del: '删除所选', back: '返回', addNode: '添加节点', addEdge: '添加连线', editNode: '编辑节点', editEdge: '编辑连线',
    addDescription: '单击空白处放置新节点。', edgeDescription: '按住鼠标从一个节点拖到另一个节点即可连线。', editEdgeDescription: '拖动控制点到另一个节点以改接连线。',
    createEdgeError: '无法把连线连接到边。', deleteClusterError: '无法删除群组。', editClusterError: '无法编辑群组。', close: '关闭',
  },
};
