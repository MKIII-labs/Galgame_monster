'use strict';
/* ============================================================
   对话渲染辅助（消息行构建仍在 chat.js）
   - messageSig：单条消息的轻量签名，用于按 idx 判断哪一条真的变了
   - messagesSignature：整窗签名，用于判断「窗口与内容都没变」时跳过整块重排
   ============================================================ */
(function () {
  function messageSig(m) {
    const it = m || {};
    const c = String(it.content == null ? '' : it.content);
    return (it.role || '') + ':' + c.length
      + ':' + c.slice(0, 12) + c.slice(-12)
      + ':' + (it.done_at ? 1 : 0)
      + ':' + ((it.blocks || []).length)
      + ':' + String(it.reasoning || '').length
      + ':' + ((it.tools || []).length)
      + ':' + ((it.references || []).length)
      + ':' + (((it.plan || {}).steps || []).length)
      + ':' + (it.end_reason ? 1 : 0);
  }
  window.GM_RENDER = {
    messageSig: messageSig, messagesSignature(msgs, start, total) {
      let h = total + '#' + start;
      for (let i = start; i < total; i++) h += '|' + i + ':' + messageSig(msgs[i]);
      return h;
    },
    /* 渲染窗口的上界（不含）。跳转到很早的消息时先只画目标附近一页，
       避免从目标一路画到最新；同一会话的后续重绘沿用已展开到的 end。
       但上次已经画到当时最新（prevEnd >= prevTotal）时，新增消息必须纳入窗口：
       否则断流恢复 / 后台回填后新落库的消息会被旧 end 卡在窗口外（表现为消息消失）。 */
    windowEnd(opts) {
      const o = opts || {};
      const total = Math.max(0, Number(o.total) || 0);
      const start = Math.max(0, Math.min(Number(o.start) || 0, total));
      const page = Math.max(1, Number(o.page) || 30);
      const prevEnd = Number(o.prevEnd);
      const prevTotal = Number(o.prevTotal);
      if (o.expanding && o.forceWindow && total - start > page * 2) return Math.min(total, start + page);
      if (!o.expanding && o.sameSid && Number.isFinite(prevEnd) && prevEnd > 0) {
        if (Number.isFinite(prevTotal) && prevEnd >= prevTotal) return total;
        return Math.max(start + 1, Math.min(prevEnd, total));
      }
      return total;
    },
  };
})();
