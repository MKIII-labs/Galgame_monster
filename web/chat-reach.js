'use strict';
/* Agent 回答触达体验指标（仅内存，无网络上报）：
   - clicksToAnswer：首个正文可见前用户点击数（默认自动出现应为 0）
   - scrollDistanceToAnswer：首个正文可见时距聊天视口还需滚动的像素（已可见为 0）
   - expandCount：过程折叠手动展开次数
   供回放脚本通过 window.__chatReach.summary() 导出，长期跟踪。 */
(function () {
  const stats = {
    turns: 0,
    answerVisibleTurns: 0,
    clicksToAnswerTotal: 0,
    clicksToAnswerMax: 0,
    scrollDistanceTotal: 0,
    scrollDistanceMax: 0,
    expandCount: 0,
    samples: [],
  };
  let active = null;
  function now() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }
  document.addEventListener('pointerdown', () => {
    if (active && !active.answerSeen) active.clicks += 1;
  }, true);
  function begin(sid, row) {
    active = { sid: String(sid || ''), row: row || null, clicks: 0, expands: 0, answerSeen: false, t0: now() };
  }
  function markAnswerVisible(el) {
    if (!active || active.answerSeen || !el) return;
    const cur = active;
    cur.answerSeen = true;
    cur.ms = Math.round(now() - cur.t0);
    stats.turns += 1;
    stats.answerVisibleTurns += 1;
    stats.clicksToAnswerTotal += cur.clicks;
    stats.clicksToAnswerMax = Math.max(stats.clicksToAnswerMax, cur.clicks);
    const sample = { sid: cur.sid, clicks: cur.clicks, scrollDistance: null, expands: cur.expands, ms: cur.ms };
    cur.sample = sample;
    const measure = () => {
      let dist = 0;
      try {
        const box = (typeof chatBox === 'function') ? chatBox() : document.getElementById('chat');
        const br = box ? box.getBoundingClientRect() : null;
        const er = el.getBoundingClientRect();
        if (br && er.height > 0) {
          if (er.top > br.bottom) dist = Math.round(er.top - br.bottom);
          else if (er.bottom < br.top) dist = Math.round(br.top - er.bottom);
        }
      } catch (e) { dist = 0; }
      dist = Math.max(0, Number(dist) || 0);
      stats.scrollDistanceTotal += dist;
      stats.scrollDistanceMax = Math.max(stats.scrollDistanceMax, dist);
      sample.scrollDistance = dist;
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(measure));
    else measure();
  }
  function markExpand(fold) {
    stats.expandCount += 1;
    if (!active) return;
    const body = fold && fold.querySelector ? fold.querySelector('.process-fold-body') : null;
    // 只统计当前流所在消息的过程折叠展开；历史消息不计入当前轮。
    if (active.row && body && active.row.contains && !active.row.contains(fold)) return;
    active.expands += 1;
  }
  function finish() {
    if (!active) return;
    if (active.answerSeen) {
      if (active.sample) active.sample.expands = active.expands;
      stats.samples.push(active.sample);
    } else {
      stats.turns += 1;
      stats.samples.push({ sid: active.sid, clicks: active.clicks, answerSeen: false, scrollDistance: null, expands: active.expands });
    }
    if (stats.samples.length > 200) stats.samples.splice(0, stats.samples.length - 200);
    active = null;
  }
  function avg(total, n) { return n > 0 ? Number((total / n).toFixed(2)) : null; }
  function summary() {
    return {
      turns: stats.turns,
      answerVisibleTurns: stats.answerVisibleTurns,
      clicksToAnswer: { total: stats.clicksToAnswerTotal, average: avg(stats.clicksToAnswerTotal, stats.answerVisibleTurns), max: stats.clicksToAnswerMax },
      scrollDistanceToAnswer: { total: stats.scrollDistanceTotal, average: avg(stats.scrollDistanceTotal, stats.answerVisibleTurns), max: stats.scrollDistanceMax },
      expandCount: stats.expandCount,
      samples: stats.samples.slice(),
    };
  }
  function reset() {
    stats.turns = 0; stats.answerVisibleTurns = 0;
    stats.clicksToAnswerTotal = 0; stats.clicksToAnswerMax = 0;
    stats.scrollDistanceTotal = 0; stats.scrollDistanceMax = 0;
    stats.expandCount = 0; stats.samples.length = 0;
    active = null;
  }
  const K = window.__chatReach = window.__chatReach || {};
  K.begin = begin;
  K.markAnswerVisible = markAnswerVisible;
  K.markExpand = markExpand;
  K.finish = finish;
  K.summary = summary;
  K.reset = reset;
})();
