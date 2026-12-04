'use strict';

/* 笔记版本对比：逐行差异（LCS）。纯函数，不依赖 DOM，便于单独测试。
   大文件（超过 maxLines）退化为逐行配对，避免 DP 占用过多内存。 */

(function () {
  if (window.NoteDiff) return;

  function splitLines(text) {
    return String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  }

  function naiveDiff(a, b) {
    const rows = [];
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i += 1) {
      if (i < a.length && i < b.length && a[i] === b[i]) {
        rows.push({ type: 'same', text: a[i] });
      } else {
        if (i < a.length) rows.push({ type: 'del', text: a[i] });
        if (i < b.length) rows.push({ type: 'add', text: b[i] });
      }
    }
    return rows;
  }

  /**
   * @param {string} oldText 旧版本
   * @param {string} newText 当前版本
   * @param {number} maxLines 超过后不再做 LCS
   * @returns {{rows: Array<{type:'same'|'add'|'del', text:string}>, truncated:boolean}}
   */
  function diffLines(oldText, newText, maxLines) {
    const limit = Number(maxLines) > 0 ? Number(maxLines) : 1200;
    const a = splitLines(oldText);
    const b = splitLines(newText);
    if (a.length > limit || b.length > limit) {
      return { rows: naiveDiff(a, b), truncated: true };
    }
    const n = a.length;
    const m = b.length;
    const dp = new Array(n + 1);
    for (let i = 0; i <= n; i += 1) dp[i] = new Uint32Array(m + 1);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const rows = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        rows.push({ type: 'same', text: a[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rows.push({ type: 'del', text: a[i] });
        i += 1;
      } else {
        rows.push({ type: 'add', text: b[j] });
        j += 1;
      }
    }
    while (i < n) { rows.push({ type: 'del', text: a[i] }); i += 1; }
    while (j < m) { rows.push({ type: 'add', text: b[j] }); j += 1; }
    return { rows, truncated: false };
  }

  window.NoteDiff = { diffLines };
})();
