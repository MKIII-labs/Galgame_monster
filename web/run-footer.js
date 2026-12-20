/* ============================================================
   Run Footer：答案末尾统一收尾区（2026-12-20 方案）
   ------------------------------------------------------------
   A 结果 + 主操作 | B 待确认（按需）| C 产物与证据（折叠）| D 运行信息。
   现有复核卡 / 文件改动卡 / 记忆胶囊 / 来源继续复用，只被收进 C 的展开体；
   旧的 .run-evidence 作为内层堆栈保留，兼容已有写入方。
   ============================================================ */
const _RF_ICON_FILE = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" aria-hidden="true"><path d="M4 2.5h5.2L12.5 5.8V13.5H4z"/><path d="M9 2.5v3.5h3.5"/></svg>';
const _RF_ICON_BRAIN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" aria-hidden="true">'
  + '<circle cx="8" cy="8" r="2.2"/><path d="M8 2v2.2M8 11.8V14M2 8h2.2M11.8 8H14M3.8 3.8l1.6 1.6M10.6 10.6l1.6 1.6M12.2 3.8l-1.6 1.6M5.4 10.6l-1.6 1.6"/></svg>';
const _RF_ICON_LINK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" aria-hidden="true">'
  + '<path d="M6.6 9.4a2.6 2.6 0 0 0 3.7 0l1.6-1.6a2.6 2.6 0 0 0-3.7-3.7l-.8.8"/><path d="M9.4 6.6a2.6 2.6 0 0 0-3.7 0L4.1 8.2a2.6 2.6 0 0 0 3.7 3.7l.8-.8"/></svg>';
const _RF_ICON_CHECK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="m3.5 8.4 2.9 2.9 6.1-6.6"/></svg>';
const _RF_ICON_WARN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">'
  + '<path d="M8 2.2 14 13H2L8 2.2Z"/><path d="M8 6.2v3.2"/><circle cx="8" cy="11.2" r=".7" fill="currentColor" stroke="none"/></svg>';
function _rfWrap(rowOrWrap) {
  if (!rowOrWrap) return null;
  if (rowOrWrap._wrap) return rowOrWrap._wrap;
  if (rowOrWrap.classList && rowOrWrap.classList.contains('content-wrap')) return rowOrWrap;
  return null;
}
function _rfRow(rowOrWrap) {
  if (!rowOrWrap) return null;
  if (rowOrWrap._wrap) return rowOrWrap;
  if (rowOrWrap._row) return rowOrWrap._row;
  const wrap = _rfWrap(rowOrWrap);
  if (!wrap) return null;
  if (!wrap._row) wrap._row = { _wrap: wrap };
  return wrap._row;
}
function _rfEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}
function _rfDuration(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '';
  if (typeof workDuration === 'function') return workDuration(n);
  return (n / 1000).toFixed(1) + ' 秒';
}
function _rfClockShort(ts) {
  const n = Number(ts) || 0;
  if (n <= 0) return '';
  const d = new Date(n * 1000);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (v) => String(v).padStart(2, '0');
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const t = p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  return sameDay ? t : (d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + t);
}
function _rfReportList(reports) {
  if (typeof reviewReportList === 'function') return reviewReportList(reports);
  return (Array.isArray(reports) ? reports : (reports ? [reports] : [])).filter((r) => r && typeof r === 'object');
}
function _rfUsageInfo(row) {
  const el = row && row._usageEl;
  if (el && el._usageInfo) return el._usageInfo;
  return null;
}
/* 是否具备 Agent 运行痕迹 / 收尾数据：有则走完整 A–D 分区，没有则走轻量纯聊天尾行。 */
function _rfHasAgentData(row) {
  if (!row) return false;
  if (row._endReason || row._finishData) return true;
  if (row._memory) return true;
  if (Array.isArray(row._refs) && row._refs.length) return true;
  if (Array.isArray(row._acceptanceReports) && row._acceptanceReports.length) return true;
  if (Array.isArray(row._tools) && row._tools.some((t) => t && !isFinishTool(t.tool))) return true;
  const meta = row._runMeta;
  if (meta && (Number(meta.steps) > 0 || (Array.isArray(meta.phases) && meta.phases.length)
      || (meta.reviews && (Number(meta.reviews.count) > 0 || meta.reviews.passed !== null))
      || (Array.isArray(meta.artifacts) && meta.artifacts.length))) return true;
  const wrap = row._wrap;
  if (!wrap) return false;
  const stack = wrap.querySelector(':scope > .run-footer [data-rf-ev-stack]');
  if (stack && stack.children.length) return true;
  if (wrap.querySelector(':scope > .sources, :scope > .search-box, :scope > .files-changed, '
      + ':scope > .review-card, :scope > .mem-chip, :scope > .end-note')) return true;
  return false;
}
/* 所有 AI 回复都有收尾容器：纯聊天由 CSS 隐藏状态/证据区，只留轻量操作与用量行。 */
function _rfNeeded(row) {
  return !!(row && row._wrap);
}
function _rfExtractFinish(reason, msg, row) {
  if (!reason || reason.kind !== 'done') return null;
  const structured = reason.title || reason.summary || (Array.isArray(reason.left) && reason.left.length) || reason.review;
  const timing = (msg && msg.timing) || (row && row._timing) || {};
  const toolCount = Number(reason.tool_calls) || ((msg && Array.isArray(msg.tools)) ? msg.tools.length : 0)
    || ((row && Array.isArray(row._tools)) ? row._tools.length : 0);
  if (structured) {
    return {
      title: (reason.title && reason.title !== '本轮完成') ? reason.title : '任务完成', summary: reason.summary || '',
      left: Array.isArray(reason.left) ? reason.left.filter(Boolean) : [], review: reason.review || null,
      details: String(reason.details || '').trim(), duration: Number(reason.duration_ms) || Number(timing.total_ms) || 0,
      tools: toolCount,
    };
  }
  if (typeof splitLegacyDone === 'function' && reason.text) {
    const legacy = splitLegacyDone(reason.text);
    return {
      title: '任务完成', summary: legacy.summary || '', left: legacy.left || [], review: legacy.review || null, details: '',
      duration: Number(timing.total_ms) || 0, tools: toolCount,
    };
  }
  return null;
}
/* 由聊天主链路调用：把结束原因并入 Run Footer（不再追加独立 .end-note 完成卡）。 */
function applyRunEndReason(rowOrWrap, reason, index, msg) {
  const row = _rfRow(rowOrWrap);
  if (!row) return null;
  row._endReason = reason || null;
  if (typeof index === 'number') row._index = index;
  if (reason && reason.kind === 'done') {
    row._finishData = _rfExtractFinish(reason, msg, row);
  } else {
    row._finishData = null;
  }
  // 旧路径（无 blocks 的历史消息 / 续写）折叠头可能没有结束原因：
  // 失败 / 停止时把头部状态同步成与收尾区一致，避免「已完成」和「未完成」同屏打架。
  const kind = String((reason && reason.kind) || '');
  const hardFailed = typeof END_FAIL_KINDS !== 'undefined'
    ? END_FAIL_KINDS.includes(kind)
    : ['network', 'server', 'error', 'billing', 'length', 'max_rounds', 'empty'].includes(kind);
  const stoppedKind = (typeof END_STOP_KINDS !== 'undefined'
    ? END_STOP_KINDS : ['stopped', 'paused', 'budget']).includes(kind);
  if ((hardFailed || stoppedKind) && row._wrap) {
    const fold = (row._flowWrap && row._flowWrap.isConnected)
      ? row._flowWrap
      : (Array.from(row._wrap.querySelectorAll(':scope > .process-fold:not(.plan-only)')).pop()
        || row._wrap.querySelector('.process-fold'));
    if (fold) {
      const flow = fold.querySelector('.chat-flow');
      const st = (typeof processStats === 'function' && flow) ? processStats(flow) : { failed: 0, steps: 0 };
      const recovered = !hardFailed && st.failed > 0 && kind === 'done';
      const failed = hardFailed || (st.failed > 0 && !recovered);
      fold.classList.toggle('has-fail', failed);
      fold.classList.toggle('has-recovered', recovered);
      const status = fold.querySelector('.process-fold-status');
      if (status && typeof foldStatusText === 'function') {
        status.textContent = foldStatusText(kind, failed, false, recovered);
      } else if (status) {
        status.textContent = stoppedKind ? '已停止'
          : (kind === 'billing' ? '余额不足'
            : (['length', 'max_rounds', 'empty'].includes(kind) ? '未完成' : '已中断'));
      }
      row._flowWrap = fold;
    }
  }
  refreshRunFooter(row);
  return null;
}
function ensureRunFooter(rowOrWrap) {
  const row = _rfRow(rowOrWrap);
  const wrap = _rfWrap(rowOrWrap);
  if (!row || !wrap) return null;
  let footer = wrap.querySelector(':scope > .run-footer');
  if (footer) return footer;
  footer = document.createElement('footer');
  footer.className = 'run-footer';
  footer.dataset.runFooter = '1';
  footer.innerHTML =
    '<div class="rf-outcome"><div class="rf-state is-ok" data-rf-state role="status" aria-live="polite"><span class="rf-state-dot" data-rf-dot aria-hidden="true">✓</span>'
    + '<span class="rf-state-text" data-rf-state-text>已完成</span><span class="rf-state-sub" data-rf-state-sub></span></div><div class="rf-actions" data-rf-actions role="group" aria-label="回复操作"></div>'
    + '<div class="rf-meta-row" data-rf-meta></div></div><section class="rf-attention" data-rf-attention hidden aria-label="需要确认的事项"><div class="rf-attn-head"><span class="rf-attn-title" data-rf-attn-title></span>'
    + '<span class="rf-attn-meta" data-rf-attn-meta></span><button type="button" class="rf-attn-link" data-rf-review-toggle aria-expanded="false"></button></div><ul class="rf-gaps" data-rf-gaps></ul>'
    + '<div class="rf-left" data-rf-left hidden></div><div class="rf-review-detail" data-rf-review-detail hidden></div><div class="rf-attn-actions" data-rf-attn-actions hidden></div></section>'
    + '<details class="rf-evidence" data-rf-evidence hidden><summary class="rf-ev-summary"><span class="rf-ev-label">产物与证据</span><span class="rf-chips" data-rf-chips></span>'
    + '<span class="rf-caret" aria-hidden="true">▾</span></summary><div class="rf-ev-body"><div class="run-evidence" data-rf-ev-stack></div></div></details><div class="rf-ops" data-rf-ops hidden>'
    + '<span class="rf-ops-main" data-rf-ops-main></span><span class="rf-ops-right"><button type="button" class="rf-ops-link" data-rf-usage-toggle aria-expanded="false">用量明细</button>'
    + '<span class="rf-ops-done" data-rf-done-at></span></span></div><div class="rf-usage-pop" data-rf-usage-pop hidden></div>';
  const toggleReview = footer.querySelector('[data-rf-review-toggle]');
  if (toggleReview) {
    toggleReview.onclick = (e) => {
      e.stopPropagation();
      row._rfBOpen = !row._rfBOpen;
      refreshRunFooter(row);
    };
  }
  const toggleUsage = footer.querySelector('[data-rf-usage-toggle]');
  if (toggleUsage) {
    toggleUsage.onclick = (e) => {
      e.stopPropagation();
      row._rfUsageOpen = !row._rfUsageOpen;
      refreshRunFooter(row);
    };
  }
  wrap.appendChild(footer);
  return footer;
}
/* 兼容旧调用：返回 C 区展开体里的证据堆栈。 */
function ensureRunEvidence(rowOrWrap) {
  const row = _rfRow(rowOrWrap);
  if (!row) return null;
  const footer = ensureRunFooter(row);
  if (!footer) return null;
  return footer.querySelector('[data-rf-ev-stack]');
}
function ensureUsageEl(rowOrWrap) {
  const row = _rfRow(rowOrWrap);
  if (!row) return null;
  if (!row._usageEl) {
    row._usageEl = document.createElement('div');
    row._usageEl.className = 'usage-line';
  }
  row._usageEl._ownerRow = row;
  const wrap = row._wrap;
  const footer = wrap && wrap.querySelector(':scope > .run-footer');
  if (footer && _rfNeeded(row)) {
    const pop = footer.querySelector('[data-rf-usage-pop]');
    if (pop && row._usageEl.parentNode !== pop) pop.appendChild(row._usageEl);
  } else if (wrap && row._usageEl.parentNode !== wrap) {
    wrap.appendChild(row._usageEl);
  }
  return row._usageEl;
}
function _rfOutcomeInfo(row) {
  const list = _rfReportList(row._acceptanceReports);
  const latest = list.length ? list[list.length - 1] : null;
  const crit = latest && Array.isArray(latest.criteria)
    ? latest.criteria.filter((c) => c && typeof c === 'object') : [];
  const total = crit.length;
  const ok = crit.filter((c) => !!c.passed).length;
  const gapsRaw = latest && Array.isArray(latest.gaps) ? latest.gaps.filter(Boolean) : [];
  const failedCrit = crit.filter((c) => !c.passed);
  const gaps = gapsRaw.length ? gapsRaw : failedCrit.map((c) => String(c.criterion || '未通过检查'));
  const reviewPassed = !!(latest && latest.passed === true);
  const metaReviews = row._runMeta && row._runMeta.reviews && typeof row._runMeta.reviews === 'object'
    ? row._runMeta.reviews : null;
  const reviewFailed = !!(latest && latest.passed === false) || (!latest && metaReviews && metaReviews.passed === false);
  const gapCount = latest
    ? (latest.passed === false ? Math.max(gaps.length, failedCrit.length, 1) : 0)
    : (reviewFailed ? 1 : 0);
  const finish = row._finishData || null;
  const left = finish && Array.isArray(finish.left) ? finish.left.filter(Boolean) : [];
  const reason = row._endReason || null;
  const kind = String((reason && reason.kind) || '');
  const stopKinds = typeof END_STOP_KINDS !== 'undefined'
    ? END_STOP_KINDS : ['stopped', 'paused', 'budget'];
  const failKinds = typeof END_FAIL_KINDS !== 'undefined'
    ? END_FAIL_KINDS : ['network', 'server', 'error', 'billing', 'length', 'max_rounds', 'empty'];
  const stopped = stopKinds.includes(kind);
  const failed = !stopped && !!kind && !['done'].includes(kind) && failKinds.includes(kind);
  // 复核未通过时以待确认差距为主计数；遗留项仅在 B 区补充，不重复放大总数
  const attentionCount = reviewFailed ? gapCount : left.length;
  let tone = 'ok';
  let icon = '✓';
  let text = '已完成';
  let sub = '';
  if (failed) {
    tone = 'fail'; icon = '✕'; text = '未完成';
  } else if (stopped) {
    tone = 'stopped'; icon = '■'; text = '已停止';
  } else if (reviewFailed || left.length) {
    tone = 'warn'; icon = '!'; text = '已完成';
    sub = '有 ' + (attentionCount || 1) + ' 项待确认';
  }
  const ui = _rfUsageInfo(row);
  const timing = (ui && ui.timing) || row._timing || null;
  const duration = Number(finish && finish.duration) || Number(reason && reason.duration_ms)
    || Number(timing && timing.total_ms) || Number(row._runMeta && row._runMeta.duration_ms)
    || 0;
  const calls = Number(ui && ui.calls) || Number((timing && timing.rounds_detail && timing.rounds_detail.length)
      || (timing && timing.rounds) || 0);
  return {
    list, latest, crit, total, ok, gaps, gapCount, reviewPassed, reviewFailed,
    left, reason, kind, failed, stopped, attentionCount, tone, icon, text, sub, duration, calls, timing,
  };
}
function _rfEnsureReviewCard(footer, row, info) {
  const wrap = row._wrap;
  const stack = footer.querySelector('[data-rf-ev-stack]');
  const detail = footer.querySelector('[data-rf-review-detail]');
  const existing = row._rfReviewCard && row._rfReviewCard.isConnected ? row._rfReviewCard : null;
  let card = existing;
  if (!info.list.length) {
    if (row._rfReviewCard && row._rfReviewCard.parentNode) row._rfReviewCard.remove();
    row._rfReviewCard = null;
    if (detail) detail.innerHTML = '';
    return null;
  }
  // 报告指纹：只有复核结果变化才重建，避免用户展开状态被反复刷新打断
  let sig = '';
  try { sig = JSON.stringify(info.list); } catch (e) { sig = String(info.list.length); }
  if (!card || row._rfReviewSig !== sig || !card.isConnected) {
    wrap.querySelectorAll('.review-card[data-row-review]').forEach((n) => n.remove());
    card = (typeof buildReviewCard === 'function') ? buildReviewCard(info.list) : null;
    if (!card) return null;
    card.dataset.rowReview = '1';
    row._rfReviewCard = card;
    row._rfReviewSig = sig;
  }
  // 复核未通过：整卡收进 B 详情，默认不展示；通过：放进 C 展开体
  if (info.latest && info.latest.passed === false) {
    card.classList.add('rf-inline-card');
    card.classList.remove('collapsed');
    const head = card.querySelector('.review-head');
    if (head) head.setAttribute('aria-expanded', 'true');
    if (detail && card.parentNode !== detail) {
      detail.innerHTML = '';
      detail.appendChild(card);
    }
  } else {
    card.classList.remove('rf-inline-card');
    if (stack && card.parentNode !== stack) stack.insertBefore(card, stack.firstChild);
    if (detail && detail.contains(card)) detail.innerHTML = '';
  }
  return card;
}
function _rfChip(iconHtml, parts) {
  const chip = document.createElement('span');
  chip.className = 'rf-chip';
  if (iconHtml) chip.insertAdjacentHTML('beforeend', iconHtml);
  (parts || []).forEach((p) => {
    if (!p) return;
    const el = document.createElement(p[0] || 'span');
    if (p[1]) el.className = p[1];
    el.textContent = String(p[2] !== undefined ? p[2] : '');
    chip.appendChild(el);
  });
  return chip;
}
function _rfRenderAttention(footer, row, info) {
  const attn = footer.querySelector('[data-rf-attention]');
  const titleEl = footer.querySelector('[data-rf-attn-title]');
  const metaEl = footer.querySelector('[data-rf-attn-meta]');
  const toggle = footer.querySelector('[data-rf-review-toggle]');
  const gapsEl = footer.querySelector('[data-rf-gaps]');
  const leftEl = footer.querySelector('[data-rf-left]');
  const detailEl = footer.querySelector('[data-rf-review-detail]');
  const actionsEl = footer.querySelector('[data-rf-attn-actions]');
  if (!attn || !titleEl || !metaEl || !toggle || !gapsEl || !leftEl || !detailEl || !actionsEl) return;
  const hasReview = info.reviewFailed;
  const hasLeft = info.left.length > 0;
  const endNotice = !hasReview && !hasLeft && (info.failed || info.stopped) && info.reason;
  if (!hasReview && !hasLeft && !endNotice) {
    attn.hidden = true;
    return;
  }
  attn.hidden = false;
  attn.classList.toggle('rf-attn-end', !!endNotice);
  attn.dataset.kind = endNotice ? (info.failed ? 'fail' : 'stopped') : 'review';
  // 标题
  titleEl.textContent = '';
  if (hasReview) {
    titleEl.insertAdjacentHTML('beforeend', _RF_ICON_WARN);
    titleEl.appendChild(document.createTextNode('复核未通过'));
  } else if (hasLeft) {
    titleEl.appendChild(document.createTextNode('有 ' + info.left.length + ' 项遗留'));
  } else if (endNotice) {
    titleEl.insertAdjacentHTML('beforeend', _RF_ICON_WARN);
    titleEl.appendChild(document.createTextNode(info.failed ? '本轮未完成' : '本轮已停止'));
  }
  // 元信息
  const metaBits = [];
  if (hasReview) {
    if (info.total > 0) metaBits.push(info.ok + '/' + info.total + ' 项通过');
    metaBits.push((info.gapCount || info.gaps.length || 1) + ' 条差距');
    if (hasLeft) metaBits.push('另有 ' + info.left.length + ' 项遗留');
  } else if (endNotice) {
    metaBits.push(String(info.reason.text || ''));
  } else if (hasLeft && info.finish && info.finish.title) {
    metaBits.push(info.finish.title);
  }
  metaEl.textContent = metaBits.join(' · ');
  // 差距列表（前 3 条；没有 gaps 但复核未通过时给一句兜底）
  gapsEl.textContent = '';
  gapsEl.hidden = !hasReview;
  if (hasReview) {
    const show = info.gaps.slice(0, 3);
    if (!show.length) show.push('复核未通过，查看完整记录了解未通过项与证据');
    show.forEach((g) => {
      const li = document.createElement('li');
      li.textContent = String(g).slice(0, 180);
      gapsEl.appendChild(li);
    });
    if (info.gaps.length > 3) {
      const li = document.createElement('li');
      li.className = 'rf-gap-more';
      li.textContent = '还有 ' + (info.gaps.length - 3) + ' 条差距，查看全部';
      gapsEl.appendChild(li);
    }
  }
  // 遗留项
  leftEl.textContent = '';
  leftEl.hidden = !hasLeft;
  if (hasLeft) {
    const head = document.createElement('div');
    head.className = 'rf-left-head';
    head.textContent = hasReview ? '另有 ' + info.left.length + ' 项遗留' : '遗留事项';
    leftEl.appendChild(head);
    const ul = document.createElement('ul');
    info.left.slice(0, 4).forEach((x) => {
      const li = document.createElement('li');
      li.textContent = String(x).slice(0, 180);
      ul.appendChild(li);
    });
    if (info.left.length > 4) {
      const li = document.createElement('li');
      li.textContent = '还有 ' + (info.left.length - 4) + ' 项';
      ul.appendChild(li);
    }
    leftEl.appendChild(ul);
  }
  // 复核详情开关 & 展开
  const canToggle = hasReview && Boolean(row._rfReviewCard || info.list.length);
  toggle.hidden = !canToggle;
  const open = Boolean(row._rfBOpen) && canToggle;
  if (canToggle) {
    const label = info.gapCount > 3
      ? '查看全部 ' + info.gapCount + ' 条'
      : '查看复核详情';
    toggle.textContent = label + (open ? ' ▴' : ' ▾');
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    detailEl.hidden = !open;
  } else {
    toggle.textContent = '';
    toggle.setAttribute('aria-expanded', 'false');
    detailEl.hidden = true;
  }
  // 非复核结束态的恢复动作
  actionsEl.textContent = '';
  actionsEl.hidden = true;
  if (endNotice && info.reason) {
    const act = String(info.reason.action || '');
    const idx = typeof row._index === 'number' ? row._index : undefined;
    if (act === 'continue' && typeof idx === 'number' && typeof continueReply === 'function') {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'rf-act-btn primary';
      b.textContent = '继续任务';
      b.onclick = () => continueReply(idx, true);
      actionsEl.appendChild(b);
      actionsEl.hidden = false;
    } else if (act === 'retry' && typeof idx === 'number' && typeof regenerateReply === 'function') {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'rf-act-btn';
      b.textContent = '重试';
      b.onclick = () => regenerateReply(idx);
      actionsEl.appendChild(b);
      actionsEl.hidden = false;
    }
  }
}
function _rfRenderEvidence(footer, row, info) {
  const details = footer.querySelector('[data-rf-evidence]');
  const stack = footer.querySelector('[data-rf-ev-stack]');
  const chipsHost = footer.querySelector('[data-rf-chips]');
  if (!details || !stack || !chipsHost) return;
  _rfEnsureReviewCard(footer, row, info);
  const chips = [];
  // 文件改动
  const fc = stack.querySelector('.files-changed');
  if (fc) {
    const title = ((fc.querySelector('.fc-title') || {}).textContent || '').trim();
    const m = /(\d+)\s*个文件/.exec(title);
    const n = m ? m[1] : '';
    const add = ((fc.querySelector('.fc-stat .add') || {}).textContent || '').trim();
    const del = ((fc.querySelector('.fc-stat .del') || {}).textContent || '').trim();
    if (n) {
      const parts = [[null, '', n + ' 个文件']];
      if (add) parts.push(['span', 'add', add]);
      if (del) parts.push(['span', 'del', del]);
      const status = ((fc.querySelector('.fc-status') || {}).textContent || '').trim();
      if (status) parts.push(['span', 'rf-chip-note', status]);
      chips.push(_rfChip(_RF_ICON_FILE, parts));
    }
  }
  // 记忆写入
  const mem = stack.querySelector('.mem-chip');
  if (mem) {
    const md = mem._memData || null;
    let label = '记忆已更新';
    if (md) {
      if (md.undone) label = '记忆已撤销';
      else if (!md.applied && Array.isArray(md.problems) && md.problems.length) label = '记忆未生效';
      else if (md.summary) {
        const s = String(md.summary).trim();
        label = '记忆 ' + (/^新增\s*/.test(s) ? s.replace(/^新增\s*/, '+') : s);
      }
    }
    chips.push(_rfChip(_RF_ICON_BRAIN, [[null, '', label]]));
  }
  // 引用来源
  const src = stack.querySelector('.sources, .search-box');
  if (src) {
    const n = src.querySelectorAll('.src-item').length;
    if (n > 0) chips.push(_rfChip(_RF_ICON_LINK, [[null, '', '来源 ' + n]]));
  }
  // 自动检索 / 上下文引用
  const refs = stack.querySelector('.refs');
  if (refs) {
    const n = refs.querySelectorAll('.ref-item').length;
    if (n > 0) chips.push(_rfChip(_RF_ICON_LINK, [[null, '', '引用 ' + n]]));
  }
  // 通过的复核：绿色 chip；未通过已经进 B 区
  if (info.reviewPassed) {
    const chip = _rfChip(_RF_ICON_CHECK, [[null, '', info.total > 0
      ? '复核 ' + info.ok + '/' + info.total + ' 通过' : '复核通过']]);
    chip.classList.add('rf-chip-ok');
    chips.push(chip);
  }
  chipsHost.textContent = '';
  chips.forEach((c) => chipsHost.appendChild(c));
  const hasStack = stack.children.length > 0;
  if (!chips.length && hasStack) chipsHost.appendChild(_rfChip(null, [[null, '', '查看详情']]));
  const visible = chipsHost.children.length > 0 || hasStack;
  details.hidden = !visible;
}
function _rfRenderOps(footer, row, info) {
  const ops = footer.querySelector('[data-rf-ops]');
  const mainEl = footer.querySelector('[data-rf-ops-main]');
  const doneEl = footer.querySelector('[data-rf-done-at]');
  const pop = footer.querySelector('[data-rf-usage-pop]');
  const toggle = footer.querySelector('[data-rf-usage-toggle]');
  if (!ops || !mainEl || !doneEl || !pop || !toggle) return;
  const uEl = row._usageEl || null;
  const ui = _rfUsageInfo(row);
  const u = ui && ui.u ? ui.u : null;
  const timing = (ui && ui.timing) || row._timing || null;
  const doneAt = (ui && ui.doneAt) || row._doneAt || 0;
  const endKind = (ui && ui.endKind) || (row._endReason && row._endReason.kind) || '';
  const hasUsage = Boolean(uEl && (uEl.childNodes.length || uEl.textContent));
  if (uEl) {
    if (uEl.parentNode !== pop) pop.appendChild(uEl);
  }
  const parts = [];
  if (u && u.model) parts.push(String(u.model));
  if (u && u.cached && u.prompt) {
    const pct = Math.round(Math.max(0, Math.min(100, (Number(u.cached) / Number(u.prompt)) * 100)) * 10) / 10;
    parts.push('缓存命中 ' + pct + '%');
  }
  if (!parts.length && hasUsage && row._runMeta && row._runMeta.title) {
    // 没有结构化字段但有用量文本：保留入口，摘要用弱化占位
    parts.push('运行信息');
  }
  mainEl.textContent = parts.join(' · ');
  const t = _rfClockShort(doneAt);
  doneEl.textContent = t ? (typeof endLabel === 'function' ? endLabel(endKind) : '完成') + ' ' + t : '';
  const visible = Boolean(parts.length || t || hasUsage);
  ops.hidden = !visible;
  toggle.hidden = !hasUsage;
  const open = Boolean(row._rfUsageOpen) && hasUsage;
  pop.hidden = !open;
  toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}
function _rfPositionFooter(wrap, footer) {
  if (!wrap || !footer) return;
  let anchor = null;
  for (let i = 0; i < wrap.children.length; i += 1) {
    const n = wrap.children[i];
    if (n === footer) continue;
    if (n.classList && (n.classList.contains('live-bar') || n.classList.contains('typing')
        || n.classList.contains('msg-run-chip') || n.classList.contains('retry-note')
        || n.classList.contains('end-note'))) {
      anchor = n;
      break;
    }
  }
  if (anchor) {
    if (footer.nextElementSibling !== anchor) wrap.insertBefore(footer, anchor);
  } else if (footer.parentNode !== wrap || footer !== wrap.lastElementChild) {
    wrap.appendChild(footer);
  }
}
function refreshRunFooter(rowOrWrap) {
  const row = _rfRow(rowOrWrap);
  if (!row) return;
  const wrap = row._wrap;
  if (!wrap) return;
  const needed = _rfNeeded(row);
  let footer = wrap.querySelector(':scope > .run-footer');
  if (!needed) {
    if (footer) footer.remove();
    return;
  }
  footer = ensureRunFooter(row);
  if (!footer) return;
  footer.classList.toggle('rf-chat', !_rfHasAgentData(row));
  const info = _rfOutcomeInfo(row);
  // A：结果状态 + 元信息
  const stateEl = footer.querySelector('[data-rf-state]');
  if (stateEl) stateEl.className = 'rf-state is-' + info.tone;
  const dot = footer.querySelector('[data-rf-dot]');
  if (dot) dot.textContent = info.icon;
  const textEl = footer.querySelector('[data-rf-state-text]');
  if (textEl) textEl.textContent = info.text;
  const subEl = footer.querySelector('[data-rf-state-sub]');
  if (subEl) subEl.textContent = info.sub ? '· ' + info.sub : '';
  const metaBits = [];
  if (info.duration > 0) metaBits.push('耗时 ' + _rfDuration(info.duration));
  if (info.calls > 0) metaBits.push(info.calls + ' 次模型调用');
  const metaEl = footer.querySelector('[data-rf-meta]');
  if (metaEl) metaEl.textContent = metaBits.join(' · ');
  // 操作条移进 A 区（如果还在外层）
  const actsHost = footer.querySelector('[data-rf-actions]');
  const acts = wrap.querySelector(':scope > .msg-actions');
  if (acts && actsHost && acts.parentNode !== actsHost) actsHost.appendChild(acts);
  // B / C / D
  _rfRenderAttention(footer, row, info);
  _rfRenderEvidence(footer, row, info);
  _rfRenderOps(footer, row, info);
  // 如果 `_rfRenderEvidence` 重建了卡片，B 的开关状态要再按新卡刷新一次
  _rfRenderAttention(footer, row, info);
  _rfPositionFooter(wrap, footer);
}
function placeRunEvidence(rowOrWrap) {
  const row = _rfRow(rowOrWrap);
  if (!row) return null;
  const footer = ensureRunFooter(row);
  refreshRunFooter(row);
  return (row._wrap && row._wrap.querySelector(':scope > .run-footer')) || footer;
}
/* 用量明细是轻量弹层：点外部或按 Esc 关闭，避免只能再点一次按钮才能收起 */
function _rfCloseUsagePops() {
  document.querySelectorAll('.run-footer .rf-usage-pop:not([hidden])').forEach((pop) => {
    const wrap = pop.closest('.content-wrap');
    const row = wrap && wrap._row;
    if (!row) return;
    row._rfUsageOpen = false;
    refreshRunFooter(row);
  });
}
document.addEventListener('click', (e) => {
  if (e.target && e.target.closest && e.target.closest('.rf-usage-pop, [data-rf-usage-toggle]')) return;
  _rfCloseUsagePops();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') _rfCloseUsagePops();
});
