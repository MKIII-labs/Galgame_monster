'use strict';
/* 设置弹窗 · history.js
   配置历史：列出最近的保存前快照，行内展开差异、回滚到任意版本。
   快照由后端在每次保存前生成（最近 50 个，密钥已脱敏）；回滚时密钥保持当前值。 */
let _settingsHistory = [];
let _settingsHistoryDiffId = '';
let _settingsHistoryDiffSeq = 0;
let _settingsHistoryExpanded = false;
const SETTINGS_HISTORY_VISIBLE = 5;
const _settingsHistoryDiffCache = new Map();
function settingsHistoryTime(ts) {
  const d = new Date((Number(ts) || 0) * 1000);
  if (!Number(ts)) return '—';
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function settingsHistoryValue(value) {
  if (value === undefined) return '（无）';
  if (value === null) return 'null';
  if (typeof value === 'string') {
    return value.length > 80 ? value.slice(0, 80) + '…' : value;
  }
  if (typeof value === 'object') {
    let text = '';
    try { text = JSON.stringify(value); } catch (e) { text = String(value); }
    return text.length > 80 ? text.slice(0, 80) + '…' : text;
  }
  return String(value);
}
function settingsHistoryValueFull(value) {
  if (value === undefined) return '（无）';
  if (value === null) return 'null';
  if (typeof value === 'object') {
    try { return JSON.stringify(value, null, 2); } catch (e) { return String(value); }
  }
  return String(value);
}
function settingsHistoryKeyList(changed) {
  const keys = Array.isArray(changed) ? changed.map(String) : [];
  if (!keys.length) return '<span class="settings-history-none">（无键名记录）</span>';
  const shown = keys.slice(0, 3).map((k) => '<span class="settings-history-key">' + escapeHtml(k) + '</span>').join('');
  const rest = keys.length > 3 ? '<span class="settings-history-key">+' + (keys.length - 3) + '</span>' : '';
  return '<span class="settings-history-keys-label">改动</span>' + shown + rest;
}
function settingsHistoryDiffHtml(diff) {
  const rows = (diff && Array.isArray(diff.changed) ? diff.changed : [])
    .filter((row) => row && settingsHistoryValueFull(row.before) !== settingsHistoryValueFull(row.after));
  if (!rows.length) {
    return '<div class="settings-history-diff-empty">当前配置与该快照一致，没有差异。</div>';
  }
  const head = '<div class="settings-history-diff-head">' +
    '<span class="settings-history-diff-title">与当前配置的差异</span>' +
    '<span class="settings-history-diff-meta">快照 → 当前 · ' + rows.length + ' 项</span>' +
    '</div>';
  const list = rows.map((row) => {
    const before = settingsHistoryValue(row.before);
    const after = settingsHistoryValue(row.after);
    const beforeFull = settingsHistoryValueFull(row.before);
    const afterFull = settingsHistoryValueFull(row.after);
    return '<div class="settings-history-diff-row">' +
      '<code class="shd-key">' + escapeHtml(row.key) + '</code>' +
      '<span class="shd-before" title="' + escapeHtml(beforeFull) + '">' + escapeHtml(before) + '</span>' +
      '<span class="shd-arrow" aria-hidden="true">→</span>' +
      '<span class="shd-after" title="' + escapeHtml(afterFull) + '">' + escapeHtml(after) + '</span>' +
      '</div>';
  }).join('');
  return head + list;
}
function renderSettingsHistory() {
  const box = $('#settings-history-list');
  const count = $('#settings-history-count');
  if (!box) return;
  const total = _settingsHistory.length;
  if (count) count.textContent = total ? ('共 ' + total + ' 个快照') : '';
  if (!total) {
    box.innerHTML = '<div class="settings-history-empty">还没有历史版本。保存过一次配置后就会出现。</div>';
    return;
  }
  const visible = _settingsHistoryExpanded ? _settingsHistory : _settingsHistory.slice(0, SETTINGS_HISTORY_VISIBLE);
  const rows = visible.map((it) => {
    const open = _settingsHistoryDiffId === it.id;
    const id = String(it.id || '');
    const diffId = 'settings-history-diff-' + id.replace(/[^a-zA-Z0-9_-]/g, '');
    return '<div class="settings-history-item' + (open ? ' open' : '') + '" data-id="' + escapeHtml(id) + '">' +
      '<div class="settings-history-row" role="button" tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '" aria-controls="' + escapeHtml(diffId) + '">' +
        '<span class="settings-history-chev" aria-hidden="true"><svg class="ic"><use href="#i-chevron"/></svg></span>' +
        '<div class="settings-history-main">' +
          '<div class="settings-history-time">' + escapeHtml(settingsHistoryTime(it.ts)) + '</div>' +
          '<div class="settings-history-keys">' + settingsHistoryKeyList(it.changed) + '</div>' +
        '</div>' +
        '<div class="settings-history-acts">' +
          '<button type="button" class="link-btn" data-act="diff">' + (open ? '收起' : '差异') + '</button>' +
          '<button type="button" class="link-btn danger" data-act="rollback">还原</button>' +
        '</div>' +
      '</div>' +
      '<div class="settings-history-diff' + (open ? '' : ' hidden') + '" id="' + escapeHtml(diffId) + '"></div>' +
      '</div>';
  }).join('');
  const rest = total - SETTINGS_HISTORY_VISIBLE;
  const more = rest > 0
    ? '<button type="button" class="ghost settings-history-more" data-act="history-more" aria-expanded="' + (_settingsHistoryExpanded ? 'true' : 'false') + '">' +
      '<span>' + (_settingsHistoryExpanded ? '收起，只看最近 ' + SETTINGS_HISTORY_VISIBLE + ' 个' : '展开其余 ' + rest + ' 个快照') + '</span>' +
      '<svg class="ic" aria-hidden="true"><use href="#i-chevron"/></svg>' +
      '</button>'
    : '';
  box.innerHTML = rows + more;
  // 如果当前有展开项（通常是重新渲染后），从缓存恢复差异内容
  if (_settingsHistoryDiffId) {
    const item = Array.from(box.querySelectorAll('.settings-history-item'))
      .find((el) => el.dataset.id === _settingsHistoryDiffId);
    const panel = item && item.querySelector('.settings-history-diff');
    if (panel) {
      const cached = _settingsHistoryDiffCache.get(_settingsHistoryDiffId);
      panel.innerHTML = cached || '<div class="settings-history-diff-loading">' + gmLoadingHtml('正在读取差异…') + '</div>';
    }
  }
}
async function loadSettingsHistory() {
  const box = $('#settings-history-list');
  if (!box) return;
  box.innerHTML = '<div class="settings-history-loading">' + gmLoadingHtml('正在读取配置历史…') + '</div>';
  try {
    const r = await api('/api/settings', { op: 'history' });
    _settingsHistory = r.items || [];
    _settingsHistoryDiffId = '';
    _settingsHistoryDiffCache.clear();
    renderSettingsHistory();
  } catch (e) {
    box.innerHTML = '<div class="settings-history-empty">读取失败：' + escapeHtml(e.message) + '</div>';
  }
}
function hideSettingsHistoryDiff() {
  _settingsHistoryDiffId = '';
  const box = $('#settings-history-list');
  if (!box) return;
  box.querySelectorAll('.settings-history-item.open').forEach((item) => {
    item.classList.remove('open');
    const row = item.querySelector('.settings-history-row');
    if (row) row.setAttribute('aria-expanded', 'false');
    const btn = item.querySelector('[data-act="diff"]');
    if (btn) btn.textContent = '差异';
    const panel = item.querySelector('.settings-history-diff');
    if (panel) {
      panel.classList.add('hidden');
      panel.innerHTML = '';
    }
  });
}
async function showSettingsHistoryDiff(id) {
  const box = $('#settings-history-list');
  if (!box || !id) return;
  if (_settingsHistoryDiffId === id) { hideSettingsHistoryDiff(); return; }
  // 关掉上一条，避免多条差异同时展开把页面撑长
  hideSettingsHistoryDiff();
  const item = Array.from(box.querySelectorAll('.settings-history-item'))
    .find((el) => el.dataset.id === id);
  if (!item) return;
  const row = item.querySelector('.settings-history-row');
  const panel = item.querySelector('.settings-history-diff');
  const btn = item.querySelector('[data-act="diff"]');
  if (!row || !panel) return;
  _settingsHistoryDiffId = id;
  item.classList.add('open');
  row.setAttribute('aria-expanded', 'true');
  if (btn) btn.textContent = '收起';
  panel.classList.remove('hidden');
  const cached = _settingsHistoryDiffCache.get(id);
  if (cached) {
    panel.innerHTML = cached;
    try { panel.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { /* 忽略 */ }
    return;
  }
  const mySeq = ++_settingsHistoryDiffSeq;
  panel.innerHTML = '<div class="settings-history-diff-loading">' + gmLoadingHtml('正在读取差异…') + '</div>';
  try { panel.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { /* 忽略 */ }
  try {
    const r = await api('/api/settings', { op: 'diff', id: id });
    if (mySeq !== _settingsHistoryDiffSeq || _settingsHistoryDiffId !== id) return;
    const html = settingsHistoryDiffHtml(r.diff || {});
    _settingsHistoryDiffCache.set(id, html);
    panel.innerHTML = html;
    try { panel.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { /* 忽略 */ }
  } catch (e) {
    if (mySeq !== _settingsHistoryDiffSeq || _settingsHistoryDiffId !== id) return;
    panel.innerHTML = '<div class="settings-history-diff-empty">读取差异失败：' + escapeHtml(e.message || String(e)) + '</div>';
    toastErr('读取差异', e);
  }
}
async function rollbackSettingsHistory(id) {
  if (!id) return;
  let msg = '回滚到这个历史版本？\n当前配置会先留一份快照，API 密钥不会被覆盖。';
  if (typeof settingsChangedNow === 'function' && settingsChangedNow()) {
    msg += '\n当前未保存的改动会丢失。';
  }
  if (!(await appConfirm(msg, { okText: '回滚到此版本' }))) return;
  try {
    const r = await api('/api/settings', { op: 'rollback', id: id });
    state.config = r.config || state.config;
    draftCfg = deepCopy(state.config);
    draftProfile = deepCopy(state.profile || {});
    settingsSnapshot = JSON.stringify(collectSettings());
    hideSettingsHistoryDiff();
    if (typeof rebuildSettingsFromDraft === 'function') rebuildSettingsFromDraft();
    settingsSnapshot = JSON.stringify(collectSettings());
    settingsDirty = false;
    updateSettingsDirty();
    applyTheme(state.config.theme);
    if (typeof applyVisualPrefs === 'function') applyVisualPrefs(state.config);
    if (typeof ideApplyWhitespace === 'function') { try { ideApplyWhitespace(); } catch (e) { /* 忽略 */ } }
    // 回滚后同步工具条 / 能力浮层，避免显示旧开关
    state.searchEnabled = !!state.config.search_enabled && hasSearchKey();
    if (typeof syncSearchPill === 'function') syncSearchPill();
    if (typeof syncAgentUI === 'function') syncAgentUI();
    if (typeof window.syncThinkFromConfig === 'function') window.syncThinkFromConfig();
    if (typeof loadSettingsHistory === 'function') loadSettingsHistory();
    toast('已回滚到所选版本（密钥保持当前值）');
  } catch (e) {
    toastErr('回滚', e);
  }
}
function initSettingsHistory() {
  const btn = $('#settings-history-refresh');
  if (btn) btn.addEventListener('click', loadSettingsHistory);
  const list = $('#settings-history-list');
  if (!list) return;
  list.addEventListener('click', (e) => {
    const more = e.target.closest ? e.target.closest('[data-act="history-more"]') : null;
    if (more) {
      hideSettingsHistoryDiff();
      _settingsHistoryExpanded = !_settingsHistoryExpanded;
      renderSettingsHistory();
      return;
    }
    const row = e.target.closest ? e.target.closest('.settings-history-row') : null;
    if (!row) return;
    const act = e.target.closest ? e.target.closest('[data-act]') : null;
    const itemEl = row.closest ? row.closest('.settings-history-item') : null;
    const id = (itemEl && itemEl.dataset.id) || '';
    if (act && act.dataset.act === 'rollback') {
      e.stopPropagation();
      rollbackSettingsHistory(id);
      return;
    }
    if (act && act.dataset.act === 'diff') {
      e.stopPropagation();
      showSettingsHistoryDiff(id);
      return;
    }
    // 点击整行也能展开 / 收起差异，避免只有右侧小字入口
    showSettingsHistoryDiff(id);
  });
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest ? e.target.closest('.settings-history-row') : null;
    if (!row || (e.target.closest && e.target.closest('button'))) return;
    e.preventDefault();
    const item = row.closest('.settings-history-item');
    if (item) showSettingsHistoryDiff(item.dataset.id);
  });
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initSettingsHistory);
} else {
  initSettingsHistory();
}
