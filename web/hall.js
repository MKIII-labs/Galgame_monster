/* ============================================================
   功能大厅（Hall）—— AI 互动玩法的统一入口
   ------------------------------------------------------------
   新增一个功能只要三步（不需要改这个文件）：
     1) 新建 web/hall-<功能id>.js，在里面 hallRegister({ id, name, mount, unmount? })
     2) 在 index.html 里加一行 <script src="/static/hall-<功能id>.js"></script>
     3) 后端在 app/api/hall.py 加处理器，并在 app/httpd.py 挂 /api/hall/<功能id>/…
   卡片清单直接由注册表生成（单一来源），不存在「卡片上写了但功能没接」的漂移。
   ============================================================ */
'use strict';
const HALL_FEATURES = [];
function hallRegister(feature) {
  if (!feature || !feature.id || typeof feature.mount !== 'function') return;
  if (HALL_FEATURES.some((f) => f.id === feature.id)) return;   // 脚本重复加载时兜底
  feature.name = feature.name || feature.id;
  HALL_FEATURES.push(feature);
  // 已经停在大厅首页：把新注册的卡片补进网格（不重放整页淡入，避免闪）
  if (hallInited && !hallCurrent) hallRefreshCards();
}
/* ---------- 大厅首页：筛选 Chips · 继续上次特色卡 · 三列卡片墙 ----------
   卡片清单仍由 HALL_FEATURES 单一来源生成；分类直接复用模块 tag（对局 / 训练 / 求职…），
   不要求现有模块改注册结构，未来新增带 tag 的模块会自动出现对应筛选。 */
const HALL_FILTER_ALL = '全部';
const HALL_LAST_KEY = 'gm.hall.last';
let hallHomeFilter = HALL_FILTER_ALL;
function hallCategoryOf(f) {
  const tag = f && f.tag ? String(f.tag).trim() : '';
  return tag || '其他';
}
function hallCategoryList() {
  const out = [];
  HALL_FEATURES.forEach((f) => {
    if (f.ready === false) return;
    const c = hallCategoryOf(f);
    if (out.indexOf(c) < 0) out.push(c);
  });
  return out;
}
function hallRememberFeature(id) {
  try { localStorage.setItem(HALL_LAST_KEY, id); } catch (e) { /* 隐私模式忽略 */ }
}
function hallLastFeatureId() {
  try { return localStorage.getItem(HALL_LAST_KEY) || ''; } catch (e) { return ''; }
}
function hallHomeShell(body) {
  if (typeof gmSkeletonClear === 'function') gmSkeletonClear(body);
  body.innerHTML = '';
  const home = document.createElement('div');
  home.className = 'hall-home';
  const toolbar = document.createElement('div');
  toolbar.className = 'hall-toolbar';
  const filters = document.createElement('div');
  filters.className = 'hall-filters';
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', '筛选大厅模块');
  const count = document.createElement('span');
  count.className = 'hall-count';
  toolbar.appendChild(filters);
  toolbar.appendChild(count);
  const feature = document.createElement('div');
  feature.className = 'hall-home-feature';
  const grid = document.createElement('div');
  grid.className = 'hall-grid';
  home.appendChild(toolbar);
  home.appendChild(feature);
  home.appendChild(grid);
  body.appendChild(home);
  return { home: home, filters: filters, count: count, feature: feature, grid: grid };
}
function hallFeatureForHome() {
  const ready = HALL_FEATURES.filter((f) => f.ready !== false);
  const pool = ready.length ? ready : HALL_FEATURES;
  if (!pool.length) return null;
  const lastId = hallLastFeatureId();
  const last = lastId ? pool.find((f) => f.id === lastId) : null;
  return { f: last || pool[0], isLast: !!last };
}
function hallRenderHomeFeature(shell) {
  const feat = shell.feature;
  if (!feat) return;
  feat.innerHTML = '';
  const pick = hallFeatureForHome();
  if (!pick) { feat.style.display = 'none'; return; }
  feat.style.display = hallHomeFilter === HALL_FILTER_ALL ? '' : 'none';
  const f = pick.f;
  const main = document.createElement('div');
  main.className = 'hall-home-feature-main';
  const eyebrow = document.createElement('div');
  eyebrow.className = 'hall-home-eyebrow';
  eyebrow.textContent = pick.isLast ? '继续上次' : '推荐开始';
  const title = document.createElement('h3');
  title.className = 'hall-home-feature-title';
  title.textContent = f.name;
  const desc = document.createElement('p');
  desc.className = 'hall-home-feature-desc';
  desc.textContent = f.desc || '';
  main.appendChild(eyebrow);
  main.appendChild(title);
  main.appendChild(desc);
  const metaRow = document.createElement('div');
  metaRow.className = 'hall-home-feature-meta';
  try {
    const m = typeof f.meta === 'function' ? f.meta() : f.meta;
    if (m) {
      const ms = document.createElement('span');
      ms.textContent = m;
      metaRow.appendChild(ms);
    }
  } catch (e) { /* meta 失败不影响特色卡 */ }
  if (f.tag) {
    const tag = document.createElement('span');
    tag.className = 'hall-home-feature-tag';
    tag.textContent = f.tag;
    metaRow.appendChild(tag);
  }
  if (metaRow.childNodes.length) main.appendChild(metaRow);
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'hall-home-feature-go';
  let label;
  try {
    label = typeof f.cta === 'function' ? (f.cta() || '') : '';
  } catch (e) { label = ''; }
  go.textContent = label || (pick.isLast ? '继续' : '进入');
  const arrow = document.createElement('span');
  arrow.setAttribute('aria-hidden', 'true');
  arrow.textContent = '›';
  go.appendChild(arrow);
  go.onclick = () => hallOpenFeature(f.id);
  feat.appendChild(main);
  feat.appendChild(go);
}
function hallApplyHomeFilter(home) {
  const cards = home ? Array.prototype.slice.call(home.querySelectorAll('.hall-card')) : [];
  let visible = 0;
  cards.forEach((card) => {
    const show = hallHomeFilter === HALL_FILTER_ALL || card.dataset.hallCat === hallHomeFilter;
    card.style.display = show ? '' : 'none';
    if (show) visible += 1;
  });
  return visible;
}
function hallUpdateHomeChrome() {
  const body = hallEl('hall-body');
  if (!body) return;
  const home = body.querySelector('.hall-home');
  if (!home) return;
  const filters = home.querySelector('.hall-filters');
  const count = home.querySelector('.hall-count');
  const feature = home.querySelector('.hall-home-feature');
  const cats = hallCategoryList();
  if (hallHomeFilter !== HALL_FILTER_ALL && cats.indexOf(hallHomeFilter) < 0) hallHomeFilter = HALL_FILTER_ALL;
  if (filters) {
    const sig = cats.join('\u0001');
    if (filters.dataset.sig !== sig) {
      filters.dataset.sig = sig;
      filters.innerHTML = '';
      const labels = [HALL_FILTER_ALL].concat(cats);
      labels.forEach((label) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'hall-chip';
        b.dataset.cat = label;
        b.textContent = label;
        b.onclick = () => { hallHomeFilter = label; hallUpdateHomeChrome(); };
        filters.appendChild(b);
      });
    }
    Array.prototype.forEach.call(filters.querySelectorAll('.hall-chip'), (b) => {
      const on = b.dataset.cat === hallHomeFilter;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  const visible = hallApplyHomeFilter(home);
  if (count) count.textContent = visible + ' 个模块';
  if (feature) hallRenderHomeFeature({ feature: feature });
}
function hallRefreshCards() {
  if (_hallCardsRaf) return;
  const raf = window.requestAnimationFrame || ((fn) => setTimeout(fn, 16));
  _hallCardsRaf = raf(() => {
    _hallCardsRaf = 0;
    if (!hallInited || hallCurrent) return;
    if (typeof state !== 'undefined' && state.uiMode && state.uiMode !== 'hall') return;
    const body = hallEl('hall-body');
    if (!body) return;
    let grid = body.querySelector('.hall-grid');
    if (!grid) {
      const shell = hallHomeShell(body);
      grid = shell.grid;
    }
    const shown = new Set(Array.prototype.map.call(grid.children, (c) => c.dataset && c.dataset.hallId));
    HALL_FEATURES.forEach((f) => {
      if (!shown.has(f.id)) grid.appendChild(hallCardEl(f));
    });
    hallUpdateHomeChrome();
  });
}
let hallCurrent = null;      // 当前打开的功能
let hallInited = false;
// 首次进大厅时模块是逐个执行注册的：卡片跟着一个个出现，不再等整组脚本加载完
let _hallCardsRaf = 0;
const HALL_AI_KEY = 'gm.hall.ai_enabled.v1';
/* 大厅模块内部的「AI 对手」开关：默认开启，状态写 config.json。
   这是给模块里的 AI 用的，不是禁用整个功能模块。 */
function hallAiEnabledMap() {
  try {
    const cfg = (typeof state !== 'undefined' && state.config && state.config.hall_ai_enabled);
    if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) return Object.assign({}, cfg);
  } catch (e) { /* state 尚未加载时走 localStorage */ }
  try {
    const raw = localStorage.getItem(HALL_AI_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch (e) {
    return {};
  }
}
function hallSaveAiEnabled(map) {
  try { localStorage.setItem(HALL_AI_KEY, JSON.stringify(map)); } catch (e) { /* 隐私模式 / 配额满 */ }
  try {
    if (typeof state !== 'undefined' && state.config) {
      state.config.hall_ai_enabled = Object.assign({}, map);
      // 只提交这一个键，服务端 /api/config 是增量合并。
      if (typeof api === 'function') {
        api('/api/config', { hall_ai_enabled: map }).catch(() => {});
      }
    }
  } catch (e) { /* 配置写入失败时 localStorage 仍然有效 */ }
}
function hallAiEnabled(id) {
  return hallAiEnabledMap()[id] !== false;
}
function hallSetAiEnabled(id, enabled) {
  const map = hallAiEnabledMap();
  map[id] = !!enabled;
  hallSaveAiEnabled(map);
}
/* 模块内统一的 AI 开关控件。onChange(enabled) 由模块自己更新人数选择 / 重开一局。 */
function hallAiSwitch(id, label, onChange) {
  const on = hallAiEnabled(id);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'hall-ai-switch' + (on ? ' on' : '');
  btn.setAttribute('role', 'switch');
  btn.setAttribute('aria-checked', on ? 'true' : 'false');
  btn.setAttribute('aria-label', (on ? '关闭 ' : '开启 ') + (label || 'AI 对手'));
  btn.title = on ? ('关闭 ' + (label || 'AI 对手')) : ('开启 ' + (label || 'AI 对手'));
  const track = document.createElement('span');
  track.className = 'hall-ai-switch-track';
  const knob = document.createElement('span');
  knob.className = 'hall-ai-switch-knob';
  track.appendChild(knob);
  const text = document.createElement('span');
  text.className = 'hall-ai-switch-label';
  text.textContent = label || 'AI 对手';
  btn.appendChild(track);
  btn.appendChild(text);
  btn.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const next = !hallAiEnabled(id);
    hallSetAiEnabled(id, next);
    btn.classList.toggle('on', next);
    btn.setAttribute('aria-checked', next ? 'true' : 'false');
    btn.setAttribute('aria-label', (next ? '关闭 ' : '开启 ') + (label || 'AI 对手'));
    btn.title = next ? ('关闭 ' + (label || 'AI 对手')) : ('开启 ' + (label || 'AI 对手'));
    if (typeof onChange === 'function') onChange(next);
  };
  return btn;
}
function hallEl(id) { return document.getElementById(id); }
function hallSetChrome(title, sub) {
  const t = hallEl('hall-title');
  const s = hallEl('hall-sub');
  if (t) t.textContent = title;
  if (s) s.textContent = sub || '';
}
function hallSetBadge(text) {
  const b = hallEl('hall-badge');
  if (b) b.textContent = text || '';
}
function hallCardEl(f) {
  const soon = f.ready === false;
  const card = document.createElement('div');
  card.className = 'hall-card' + (soon ? ' soon' : '');
  card.title = soon ? (f.name + '（开发中）') : (f.desc || f.name);
  const ico = document.createElement('span');
  ico.className = 'hall-card-ico';
  ico.innerHTML = '<svg class="ic"><use href="#' + (f.icon || 'i-sparkle') + '"/></svg>';
  const name = document.createElement('span');
  name.className = 'hall-card-name';
  name.textContent = f.name;
  const desc = document.createElement('span');
  desc.className = 'hall-card-desc';
  desc.textContent = f.desc || '';
  const foot = document.createElement('span');
  foot.className = 'hall-card-foot';
  const meta = document.createElement('span');
  // meta / cta 允许是函数：卡片可以在不改动大厅渲染的前提下显示“继续上次”这类实时状态
  try {
    meta.textContent = typeof f.meta === 'function' ? (f.meta() || '') : (f.meta || '');
  } catch (e) {
    meta.textContent = '';
  }
  if (meta.textContent) meta.title = meta.textContent;
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'hall-card-go';
  try {
    go.textContent = soon ? '开发中' : (typeof f.cta === 'function' ? (f.cta() || '进入 ›') : '进入 ›');
  } catch (e) {
    go.textContent = soon ? '开发中' : '进入 ›';
  }
  foot.appendChild(meta);
  foot.appendChild(go);
  card.appendChild(ico);
  card.appendChild(name);
  card.appendChild(desc);
  card.appendChild(foot);
  if (f.tag) {
    const tag = document.createElement('span');
    tag.className = 'hall-card-tag';
    tag.textContent = f.tag;
    card.appendChild(tag);
  }
  const openThis = () => {
    if (soon) { toast(f.name + ' 还在开发中'); return; }
    hallOpenFeature(f.id);
  };
  card.onclick = openThis;
  go.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    openThis();
  };
  card.dataset.hallId = f.id;      // 增量补卡片时用来去重
  card.dataset.hallCat = hallCategoryOf(f);
  card.setAttribute('role', 'button');
  card.tabIndex = 0;
  card.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openThis(); }
  };
  return card;
}
/* 卸掉当前功能：功能自己的定时器 / 地图实例 / 请求都应在 unmount 里收干净 */
function hallTeardown() {
  if (!hallCurrent) return;
  const f = hallCurrent;
  hallCurrent = null;
  try {
    if (typeof f.unmount === 'function') f.unmount();
  } catch (e) {
    console.warn('[大厅] 卸载功能失败', f.id, e);
  }
}
function hallRenderHome() {
  hallTeardown();
  const body = hallEl('hall-body');
  if (!body) return;
  hallSetChrome('功能大厅', '学习、工具与创作，都在一个入口里');
  hallSetBadge('');
  const back = hallEl('hall-back');
  if (back) back.classList.add('hidden');
  if (!HALL_FEATURES.length) {
    if (typeof gmSkeletonClear === 'function') gmSkeletonClear(body);
    body.innerHTML = '';
    const em = document.createElement('div');
    em.className = 'hall-empty';
    em.textContent = '还没有可用的功能。';
    body.appendChild(em);
    return;
  }
  const shell = hallHomeShell(body);
  HALL_FEATURES.forEach((f) => shell.grid.appendChild(hallCardEl(f)));
  hallUpdateHomeChrome();
  if (typeof gmPageIn === 'function') gmPageIn(body);
}
function hallOpenFeature(id) {
  const f = HALL_FEATURES.find((x) => x.id === id);
  if (!f) { toast('没有这个功能：' + id); return; }
  hallRememberFeature(id);
  const body = hallEl('hall-body');
  const run = () => {
    hallTeardown();
    if (!body) return;
    body.innerHTML = '';
    hallSetChrome(f.name, f.desc || '');
    hallSetBadge(f.tag || '');
    const back = hallEl('hall-back');
    if (back) back.classList.remove('hidden');
    const root = document.createElement('div');
    root.className = 'hall-feature';
    body.appendChild(root);
    hallCurrent = f;
    try {
      f.mount(root);
    } catch (e) {
      root.textContent = '功能加载失败：' + ((e && e.message) || e);
      console.error('[大厅] 挂载功能失败', id, e);
    }
  };
  // 模块切换做个交叉淡化；没有 View Transitions 时退回新块的淡入
  if (typeof gmPageTransition === 'function') {
    gmPageTransition(run, null, () => {
      const feature = body && body.querySelector('.hall-feature');
      if (typeof gmPageIn === 'function') gmPageIn(feature || body);
    });
  } else {
    run();
  }
}
/* 进入大厅模式：首次进入渲染卡片墙；再次进入时让当前功能重新量一次尺寸
   （地图类组件在 display:none 的容器里量出来是 0×0，回到可见必须 invalidateSize） */
function hallEnterMode() {
  if (!hallInited) {
    hallInited = true;
    try { localStorage.setItem('gm.hall.visited', '1'); } catch (e) { /* 隐私模式 */ }
    const body = hallEl('hall-body');
    if (body) {
      // 首次进大厅要下载 8 个模块脚本：先铺骨架，别留一句「正在加载」白屏
      if (typeof gmSkeleton === 'function') gmSkeleton(body, 6);
      else body.innerHTML = '<div class="hall-empty">正在加载功能…</div>';
    }
    // 不等整组加载完：模块注册一个就补一张卡片（hallRegister → hallRefreshCards）
    const ready = typeof window.gmLoadGroup === 'function'
      ? window.gmLoadGroup('hall')
      : Promise.resolve();
    ready.then(() => {
      if (typeof window.gmAsyncClearError === 'function') window.gmAsyncClearError('hall');
      if (!HALL_FEATURES.length) hallRenderHome();
      else hallRefreshCards();
    }).catch((e) => {
      if (body && typeof window.gmErrorPanel === 'function') {
        window.gmErrorPanel(body, {
          label: '功能大厅', key: 'hall', error: e,
          onRetry: () => {
            if (typeof window.gmAsyncClearError === 'function') window.gmAsyncClearError('hall');
            hallInited = false;
            hallEnterMode();
          },
        });
      } else if (body) {
        body.innerHTML = '';
        const err = document.createElement('div');
        err.className = 'hall-empty';
        err.textContent = '功能加载失败：' + ((e && e.message) || e);
        body.appendChild(err);
      }
    });
    return;
  }
  hallRefreshCards();          // 之后每次回来：补齐可能漏注册的卡片
  if (hallCurrent && typeof hallCurrent.onShow === 'function') {
    try { hallCurrent.onShow(); } catch (e) { /* 重新量尺寸失败不该影响切模式 */ }
  }
}
/* 离开大厅模式：让功能收起自己挂在 <body> 上的浮层
   （否则切到 Solo / IDE 之后，全屏大图这类浮层会继续盖在别的模式上） */
function hallLeaveMode() {
  if (hallCurrent && typeof hallCurrent.onHide === 'function') {
    try { hallCurrent.onHide(); } catch (e) { /* 收浮层失败不该挡住切模式 */ }
  }
}
function initHall() {
  const back = hallEl('hall-back');
  if (back) back.onclick = () => hallRenderHome();
  if (typeof window.hallRegister !== 'function') window.hallRegister = hallRegister;
  // 预取：鼠标移到「大厅」入口就开下载；老用户（来过大厅的）在空闲时提前加载，
  // 这样点进去时卡片已经在手上，不再出现「先白一下再出卡片」。
  const warm = () => {
    try {
      if (typeof window.gmLoadGroup === 'function') {
        window.gmLoadGroup('hall').catch(() => { /* 预热失败可忽略：进入大厅时会重试并给出失败态 */ });
      }
    } catch (e) { /* 预热失败可忽略：进入大厅时会重试并给出失败态 */ }
  };
  document.querySelectorAll('[data-mode="hall"]').forEach((b) => {
    b.addEventListener('pointerenter', warm, { passive: true });
  });
  let visited = false;
  try { visited = localStorage.getItem('gm.hall.visited') === '1'; } catch (e) { /* 隐私模式 */ }
  if (visited) {
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 2500));
    const kick = () => idle(() => warm(), { timeout: 4000 });
    if (document.readyState === 'complete') kick();
    else window.addEventListener('load', kick, { once: true });
  }
}
