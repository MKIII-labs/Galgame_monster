'use strict';
/* 设置弹窗 · data.js
   系统维护：版本 / 数据目录 / 备份
   原 web/settings.js 拆分而来：按 index.html 中的顺序加载，共享全局作用域。 */
/* ---- 数据与高级 ---- */
async function loadAppInfo() {
  const el = $('#appinfo-body');
  if (!el) return;
  el.textContent = '加载中…';
  try {
    const r = await api('/api/app/info');
    if (!r || !r.ok) throw new Error((r && r.error) || '读取失败');
    el.innerHTML =
      '<div class="appinfo-row"><span>版本</span><b>' + escapeHtml(r.version || '') + '</b></div>' +
      '<div class="appinfo-row"><span>数据目录</span><code>' + escapeHtml(r.data_dir || '') + '</code></div>' +
      '<div class="appinfo-row"><span>运行时</span><code>' + escapeHtml(r.python || '') + '</code></div>' +
      '<div class="appinfo-row"><span>系统</span><code>' + escapeHtml(r.platform || '') + '</code></div>';
  } catch (e) {
    el.textContent = '读取失败：' + (e.message || e);
  }
}
/* 运行状态：/api/health 的只读视图（存储体积 / 孤儿目录 / 内存缓存 / 分段耗时） */
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}
async function loadHealth() {
  const box = $('#health-body');
  if (!box) return;
  box.textContent = '读取中…';
  const row = (label, val, warn) => '<div class="health-row' + (warn ? ' warn' : '') + '">'
    + '<span>' + escapeHtml(label) + '</span><b>' + escapeHtml(String(val)) + '</b></div>';
  const msRow = (label, key, timing) => {
    const t = timing[key] || {};
    if (!t.n) return '<div class="health-sub">' + escapeHtml(label) + '：暂无数据</div>';
    return '<div class="health-sub">' + escapeHtml(label) + '：p50 ' + t.p50
      + ' ms · p90 ' + t.p90 + ' ms · p99 ' + t.p99 + ' ms（n=' + t.n + '）</div>';
  };
  try {
    const r = await api('/api/health', null, { method: 'GET' });
    if (!r || !r.ok) throw new Error((r && r.error) || '读取失败');
    const st = r.storage || {};
    const rt = r.runtime || {};
    const tm = r.timing || {};
    let html = '';
    if (st.error) {
      html += row('存储指标', '读取失败：' + st.error, true);
    } else {
      html += row('会话数', st.sessions || 0);
      html += row('事件流体积', fmtBytes(st.event_bytes));
      html += row('最大单会话事件', fmtBytes(st.largest_event_bytes), !!st.event_warn);
      html += row('物化缓存体积', fmtBytes(st.cache_bytes));
      html += row('孤儿事件目录', st.orphan_dirs || 0, Number(st.orphan_dirs) > 0);
      html += row('已删除会话墓碑', st.tombstones || 0);
    }
    html += row('活跃流', rt.active_streams || 0);
    html += row('SSE 任务', rt.sse_jobs || 0);
    html += row('事件内存缓存', rt.events_last || 0);
    html += row('JSON 缓存', rt.json_cache || 0);
    html += msRow('最近 200 轮 · 装配', 'assemble_ms', tm);
    html += msRow('最近 200 轮 · 首 token', 'first_token_ms', tm);
    html += msRow('最近 200 轮 · 总耗时', 'total_ms', tm);
    if (st.event_warn) {
      html += '<p class="hint">有会话的事件日志超过 64MB：事件流只追加、不自动删除，可在本页「事件日志与孤儿目录」里检查并备份清理。</p>';
    }
    if (Number(st.orphan_dirs) > 0) {
      html += '<p class="hint">孤儿目录是索引里已不存在的会话事件目录；用本页「事件日志与孤儿目录」检查并归档到 event_prune_backup，不要直接删除。</p>';
    }
    box.innerHTML = html;
    const at = $('#health-at');
    if (at) at.textContent = '更新于 ' + new Date().toLocaleTimeString();
  } catch (e) {
    box.textContent = '读取失败：' + (e.message || e);
  }
}
async function openDataDir() {
  try {
    const r = await api('/api/app/open-data-dir');
    if (!r || !r.ok) throw new Error((r && r.error) || '打开失败');
  } catch (e) {
    toastErr('打开数据目录', e);
  }
}
/* 诊断包：后端生成 zip（已脱敏），这里直接下载，不走 JSON 解析。 */
async function exportDiagnostics() {
  const btn = $('#app-diagnostics');
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '正在打包…'; }
  try {
    const res = await fetch('/api/diagnostics/export', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      // 流式观测只存在浏览器内存：导出时一起交给服务端打包，排障时能看到空转 / 重试 / 回滚
      body: JSON.stringify({ stream_obs: (window.__gmStreamObs || []).slice(-400) }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/.exec(cd);
    const name = m ? m[1] : 'Galgame_monster_diagnostics.zip';
    downloadBlob(blob, name);
    toast('诊断包已导出', 'success');
  } catch (e) {
    toastErr('导出诊断包失败', e);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label || '导出诊断包'; }
  }
}
/* 代码库语义索引：状态 / 重建（后台增量，轮询到就绪） */
function codeindexStateText(r) {
  r = r || {};
  const st = r.state || 'idle';
  if (st === 'running') {
    return '索引中：' + (r.done || 0) + '/' + (r.total || '?') + ' 文件 · '
      + (r.chunks || 0) + ' 块';
  }
  if (st === 'error') return '索引失败：' + (r.error || '未知错误');
  if (st === 'ready') {
    let t = '就绪：' + (r.files || 0) + ' 文件 / ' + (r.chunks || 0) + ' 块';
    if (r.model_ready === false) t += '（语义检索未开启或向量模型不可用，当前仅关键词检索）';
    return t;
  }
  return '尚未建立索引';
}
async function codeindexRefresh() {
  const box = $('#codeindex-status');
  if (!box) return;
  const sid = (state.sessions && state.sessions.current) || '';
  if (!sid) { box.textContent = '先打开一个会话'; return; }
  try {
    const r = await api('/api/codeindex/status', { session_id: sid });
    box.textContent = codeindexStateText(r);
    if (r && r.state === 'running') setTimeout(codeindexRefresh, 1200);
  } catch (e) {
    box.textContent = '读取索引状态失败：' + e;
  }
}
async function codeindexRebuild() {
  const sid = (state.sessions && state.sessions.current) || '';
  if (!sid) return toast('先打开一个会话');
  const btn = $('#codeindex-rebuild');
  if (btn) btn.disabled = true;
  try {
    await api('/api/codeindex/reindex', { session_id: sid });
    toast('已开始重建索引');
    codeindexRefresh();
  } catch (e) {
    toastErr('重建索引', e);
  } finally {
    if (btn) btn.disabled = false;
  }
}
/* 资源管理器右键菜单：按钮是开关，注册状态存在 dataset.installed 上 */
async function toggleContextMenu() {
  const btn = $('#app-context-menu');
  const installed = !!(btn && btn.dataset.installed === '1');
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/app/context-menu', { action: installed ? 'remove' : 'install' });
    const st = (r && r.status) || {};
    if (btn) {
      btn.dataset.installed = st.installed ? '1' : '0';
      btn.textContent = st.installed ? '移除右键菜单' : '注册右键菜单';
    }
    if (!r || !r.ok) throw new Error((r && (r.message || r.error)) || '操作失败');
    toast(r.message || (st.installed ? '已注册右键菜单' : '已移除右键菜单'), 'success');
  } catch (e) {
    toastErr('资源管理器右键菜单', e);
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function closeModal(force) {
  if (!force && settingsChangedNow()) {
    if (!(await appConfirm('有未保存的改动，关闭后将丢弃。确定关闭？', { okText: '丢弃并关闭', danger: true }))) return false;
    // 主题卡是即时预览：取消关闭时回到已保存的主题，避免「取消了但界面已经变了」
    const saved = normalizeTheme((state.config && state.config.theme) || 'light');
    applyTheme(saved);
  }
  settingsDirty = false;
  if (typeof clearSettingsDraft === 'function') clearSettingsDraft();
  if (typeof settingsPreviewReset === 'function') settingsPreviewReset();
  saveSettingsScroll(settingsCurrentTab);
  hideWithAnim($('#modal'));
  return true;
}
async function saveModal() {
  if (!settingsChangedNow()) { toast('没有需要保存的改动'); return; }
  // 字段级校验：非法数值 / URL 会就地标出并汇总，自动定位到第一处，不静默钳成边界值
  if (typeof validateSettingsInputs === 'function' && !validateSettingsInputs(true)) {
    const n = (validateSettingsInputs.lastBad || []).length;
    toast(n ? ('有 ' + n + ' 项设置需要修正，已定位到第一项') : '有设置项需要修正，已定位到第一项', 'error');
    return;
  }
  settingsDirty = true;
  // 保存是最高频操作之一：先给出「进行中」反馈，失败也要说清楚（原实现没有 try/catch，失败时界面毫无反应）
  const saveBtn = $('#btn-save');
  const saveTxt = saveBtn ? saveBtn.textContent : '';
  const restoreSaveBtn = () => { if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = saveTxt; } };
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '保存中…'; }
  const dirtyTip = $('#settings-dirty');
  if (dirtyTip && typeof gmStatusSet === 'function') gmStatusSet(dirtyTip, 'saving');
  const collected = collectSettings();
  const cfg = collected.config;
  const profile = collected.profile;
  try {
    // 一次请求写 config + profile：服务端失败时会回滚配置，避免半保存
    await api('/api/settings', { op: 'save_all', config: cfg, profile: profile });
  } catch (e) {
    restoreSaveBtn();
    if (dirtyTip && typeof gmStatusSet === 'function') {
      gmStatusSet(dirtyTip, 'error', { text: '保存失败 · 点击重试', retry: () => { saveModal(); } });
    }
    toastErr('保存', e);
    return;
  }
  restoreSaveBtn();
  state.config = cfg;
  state.profile = profile;
  // 形象动效档位保存后立即生效（focus / lively / off 不需要刷新页面）
  if (typeof window.gmAvatarMotionSync === 'function') window.gmAvatarMotionSync();
  draftCfg = deepCopy(cfg);
  draftProfile = deepCopy(profile);
  settingsLastSavedAt = Date.now();
  settingsSnapshot = JSON.stringify(collectSettings());
  if (typeof renderSettingsErrorSummary === 'function') renderSettingsErrorSummary([]);
  if (typeof clearSettingsDraft === 'function') clearSettingsDraft();
  if (typeof settingsClearPreview === 'function') settingsClearPreview();
  // 密钥被清空时，顺带关掉「联网搜索」开关
  if (state.searchEnabled && !hasSearchKey()) {
    state.searchEnabled = false;
    api('/api/config', { search_enabled: false }).then(() => { state.config.search_enabled = false; });
  }
  // 设置页改的是同一份全局配置：保存后让工具条 / 能力浮层立即跟上
  state.searchEnabled = !!cfg.search_enabled && hasSearchKey();
  syncSearchPill();
  if (typeof syncAgentUI === 'function') syncAgentUI();
  if (typeof window.syncThinkFromConfig === 'function') window.syncThinkFromConfig();
  applyTheme(cfg.theme);
  applyVisualPrefs(cfg);
  if (typeof avaMotionSync === 'function') avaMotionSync();
  if (typeof ideApplyWhitespace === 'function') ideApplyWhitespace();
  updateStatusLine();
  if (typeof syncNotifyCenterChrome === 'function') syncNotifyCenterChrome();
  updateSettingsDirty();
  closeModal(true);
  toast('已保存');
}
