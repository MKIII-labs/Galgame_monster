'use strict';

/* ============================================================
   笔记块编辑器（无构建链、Markdown 仍是唯一存储格式）
   ------------------------------------------------------------
   · parse(md) → blocks；serialize(blocks) → md，保证「打开再保存」不丢内容
   · 不支持的语法（表格 / HTML / 嵌套列表 / 缩进代码）整段进 raw 块，原样保留
   · 行内支持：**粗** *斜* `代码` ~~删除~~ [链接](url) [[双链]]
   · 交互：Enter 拆块、Backspace 合并、方向键跨块、/ 菜单、拖动手柄排序
   ============================================================ */
(function () {
  if (window.NoteBlocks) return;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  /** 支持在编辑视图就地预览的代码块语言（阅读视图由 markdown.js / rich-media.js 渲染）。 */
  const RICH_KINDS = { mermaid: 'mermaid', svg: 'svg', chart: 'chart', echarts: 'chart' };

  /* ---------- 行内 Markdown → HTML ---------- */
  function inlineToHtml(text) {
    let s = esc(text);
    const codes = [];
    // 行内代码先摘出来，避免里面的 ** / [[ 被当成格式
    s = s.replace(/`([^`\n]+)`/g, (m, c) => {
      codes.push(c);
      return '\u0000C' + (codes.length - 1) + '\u0000';
    });
    s = s.replace(/\[\[([^\[\]\n]+?)\]\]/g, (m, raw) => {
      const seg = String(raw).split('|');
      const target = seg[0].trim();
      const label = (seg[1] || target).trim();
      if (!target) return m;
      return '<a class="wikilink" data-note="' + esc(target) + '" contenteditable="false">'
        + esc(label) + '</a>';
    });
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) =>
      (/^(https?:|mailto:|#|\/|\.)/i.test(url)
        ? '<a href="' + url + '" target="_blank" rel="noreferrer">' + label + '</a>'
        : m));
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
    s = s.replace(/\u0000C(\d+)\u0000/g, (m, i) => '<code>' + esc(codes[+i] || '') + '</code>');
    return s;
  }

  function nodeToMd(n) {
    if (n.nodeType === 3) return n.nodeValue || '';
    if (n.nodeType !== 1) return '';
    const tag = n.tagName;
    if (n.classList && n.classList.contains('nb-check')) return '';
    if (n.classList && n.classList.contains('nb-math')) {
      const tex = n.getAttribute('data-tex') || '';
      return (n.getAttribute('data-display') === '1' ? '$$' : '$') + tex +
        (n.getAttribute('data-display') === '1' ? '$$' : '$');
    }
    if (tag === 'BR') return '\n';
    const inner = Array.prototype.map.call(n.childNodes, nodeToMd).join('');
    switch (tag) {
      case 'STRONG': case 'B': return inner ? '**' + inner + '**' : '';
      case 'EM': case 'I': return inner ? '*' + inner + '*' : '';
      case 'CODE': return '`' + inner + '`';
      case 'S': case 'DEL': case 'STRIKE': return '~~' + inner + '~~';
      case 'SPAN': {
        // 粘贴来的富文本常是 <span style="font-weight:700">：按样式还原成 Markdown，
        // 否则保存后格式会丢失。
        const style = String(n.getAttribute && n.getAttribute('style') || '').toLowerCase();
        let out = inner;
        if (/font-weight:\s*(bold|[6-9]00)/.test(style)) out = '**' + out + '**';
        if (/font-style:\s*italic/.test(style)) out = '*' + out + '*';
        if (/text-decoration[^;]*line-through/.test(style)) out = '~~' + out + '~~';
        return out;
      }
      case 'DIV': case 'P': return inner ? inner + '\n' : '';
      case 'A': {
        const wiki = n.getAttribute && n.getAttribute('data-note');
        if (wiki) {
          const label = inner || wiki;
          return '[[' + wiki + (label && label !== wiki ? '|' + label : '') + ']]';
        }
        const href = n.getAttribute ? (n.getAttribute('href') || '') : '';
        return href ? '[' + (inner || href) + '](' + href + ')' : inner;
      }
      default: return inner;
    }
  }

  function inlineToMd(root) {
    if (!root) return '';
    const tmp = document.createElement('div');
    Array.prototype.forEach.call(root.childNodes, (n) => tmp.appendChild(n.cloneNode(true)));
    return nodeToMd(tmp).replace(/\u00a0/g, ' ').replace(/\n+$/, '');
  }

  /* ---------- Markdown ↔ blocks ---------- */
  let seq = 0;
  function nid() { seq += 1; return 'b' + Date.now().toString(36) + seq.toString(36); }

  const LIST_TYPES = { ul: 1, ol: 1, task: 1 };
  const RAW_START = /^(?:\s*\|[\s:|-]|<\/?[a-zA-Z][^>]*>|\s{4,}|\t)/;
  const NESTED_LIST = /^\s{2,}(?:[-*+]\s|\d+[.)]\s)/;

  function indentOf(line) {
    const m = /^\s*/.exec(line);
    return Math.min(6, Math.floor((m ? m[0].length : 0) / 2));
  }

  function parse(md) {
    const lines = String(md == null ? '' : md).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    const push = (type, text, meta) => out.push({ id: nid(), type, text, meta: meta || {} });
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i += 1; continue; }

      // 围栏代码
      let m = /^\s*```([\w+-]*)\s*$/.exec(line);
      if (m) {
        const lang = m[1] || '';
        const buf = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { buf.push(lines[i]); i += 1; }
        i += 1;                                   // 跳过结束围栏
        push('code', buf.join('\n'), { lang: lang });
        continue;
      }

      if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) { push('hr', ''); i += 1; continue; }

      m = /^(#{1,3})\s+(.*)$/.exec(line);
      if (m) { push('h' + m[1].length, m[2].trim()); i += 1; continue; }

      m = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
      if (m) {
        push('task', m[2], { checked: m[1].toLowerCase() === 'x', indent: indentOf(line) });
        i += 1;
        continue;
      }

      m = /^\s*[-*+]\s+(.*)$/.exec(line);
      if (m) {
        const indent = indentOf(line);
        const buf = [m[1]];
        i += 1;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !NESTED_LIST.test(lines[i])) {
          buf.push(lines[i].trim()); i += 1;
        }
        push('ul', buf.join('\n'), { indent: indent });
        continue;
      }

      m = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
      if (m) {
        const indent = indentOf(line);
        const buf = [m[2]];
        i += 1;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !NESTED_LIST.test(lines[i])) {
          buf.push(lines[i].trim()); i += 1;
        }
        push('ol', buf.join('\n'), { num: Number(m[1]) || 1, indent: indent });
        continue;
      }

      if (/^\s*>\s?/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          buf.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        push('quote', buf.join('\n'));
        continue;
      }

      // 表格 / HTML / 缩进代码：整段原样保留，避免保存时被改写
      if (RAW_START.test(line)) {
        const buf = [];
        while (i < lines.length && lines[i].trim()) { buf.push(lines[i]); i += 1; }
        push('raw', buf.join('\n'));
        continue;
      }

      // 普通段落：连续非空、且不是其它块开头的行合成一段
      const buf = [line];
      i += 1;
      while (i < lines.length && lines[i].trim()
             && !/^\s*(?:```|#{1,3}\s|[-*+]\s|>\s?|\d+[.)]\s)/.test(lines[i])
             && !RAW_START.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      push('p', buf.join('\n'));
    }
    if (!out.length) out.push({ id: nid(), type: 'p', text: '', meta: {} });
    return out;
  }

  function serialize(blocks) {
    const parts = [];
    (blocks || []).forEach((b) => {
      const text = String(b.text || '');
      const pad = '  '.repeat(Math.max(0, Math.min(6, Number((b.meta && b.meta.indent) || 0))));
      switch (b.type) {
        case 'h1': parts.push('# ' + text); break;
        case 'h2': parts.push('## ' + text); break;
        case 'h3': parts.push('### ' + text); break;
        case 'ul': parts.push(pad + '- ' + text.replace(/\n/g, '\n' + pad + '  ')); break;
        case 'ol': parts.push(pad + ((b.meta && b.meta.num) || 1) + '. '
          + text.replace(/\n/g, '\n' + pad + '   ')); break;
        case 'task': parts.push(pad + '- [' + (b.meta && b.meta.checked ? 'x' : ' ') + '] ' + text
          .replace(/\n/g, '\n' + pad + '  ')); break;
        case 'quote': parts.push('> ' + text.replace(/\n/g, '\n> ')); break;
        case 'code':
          parts.push('```' + ((b.meta && b.meta.lang) || '') + '\n' + text + '\n```');
          break;
        case 'hr': parts.push('---'); break;
        case 'raw': parts.push(text); break;
        default: parts.push(text);
      }
    });
    // 连续列表项之间不留空行，其余块之间空一行（保持 Markdown 观感）
    let out = '';
    (blocks || []).forEach((b, i) => {
      if (i === 0) { out = parts[0]; return; }
      const prev = blocks[i - 1];
      const tight = LIST_TYPES[prev.type] && prev.type === b.type;
      out += (tight ? '\n' : '\n\n') + parts[i];
    });
    return out;
  }

  /* ---------- 编辑器 ---------- */
  function fragToMd(frag) {
    const box = document.createElement('div');
    box.appendChild(frag);
    return inlineToMd(box);
  }

  function setCaretTextOffset(root, offset) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let left = Math.max(0, offset);
    let node;
    while ((node = walker.nextNode())) {
      const len = node.nodeValue.length;
      if (left <= len) {
        const r = document.createRange();
        r.setStart(node, left);
        r.collapse(true);
        const sel = document.getSelection();
        if (sel) { sel.removeAllRanges(); sel.addRange(r); }
        return;
      }
      left -= len;
    }
  }

  function caretRect(body) {
    const sel = document.getSelection();
    if (sel && sel.rangeCount) {
      const rect = sel.getRangeAt(0).cloneRange().getBoundingClientRect();
      if (rect && (rect.width || rect.height || rect.top)) return rect;
    }
    return body.getBoundingClientRect();
  }

  function BlockEditor(el, opts) {
    this.el = el;
    this.opts = opts || {};
    this.blocks = [];
    this.dragIndex = -1;
    this._slash = null;
    this._wiki = null;
    this._history = [];
    this._redo = [];
    this._restoring = false;
    this._emitTimer = 0;
    this._katexLoading = false;
    this._bind();
  }

  BlockEditor.prototype._bind = function () {
    const self = this;
    this.el.addEventListener('input', (e) => self._onInput(e));
    this.el.addEventListener('mousedown', (e) => {
      if (!e.target.closest('.nb-wiki')) self._closeWiki();
      if (!e.target.closest('.nb-slash')) self._closeSlash();
    });
    this.el.addEventListener('keydown', (e) => self._onKey(e));
    this.el.addEventListener('paste', (e) => self._onPaste(e));
    this.el.addEventListener('focusout', (e) => {
      const body = e.target.closest && e.target.closest('.nb-body');
      if (body && !body.contains(e.relatedTarget)) self._renderMathIn(body);
    });
    this.el.addEventListener('click', (e) => {
      const richBtn = e.target.closest('[data-rich-btn]');
      if (richBtn) {
        e.preventDefault();
        self._toggleRich(richBtn);
        return;
      }
      const math = e.target.closest('.nb-math');
      if (math) {
        e.preventDefault();
        self._editMath(math);
        return;
      }
      const chk = e.target.closest('.nb-check');
      if (chk) {
        const b = self._blockOf(chk);
        if (b) {
          self._snapshot(self.blocks.indexOf(b));
          b.meta = b.meta || {};
          b.meta.checked = !b.meta.checked;
          chk.classList.toggle('on', b.meta.checked);
          self._emit();
        }
      }
      const plus = e.target.closest('.nb-plus');
      if (plus) {
        const b = self._blockOf(plus);
        const idx = self.blocks.indexOf(b);
        self.insertBlock(idx + 1, { type: 'p', text: '', meta: {} });
        self.focusBlock(idx + 1, false);
      }
      const link = e.target.closest('a.wikilink');
      if (link) {
        e.preventDefault();
        self._openWiki(link.getAttribute('data-note') || '');
      }
    });
    this.el.addEventListener('dragstart', (e) => {
      const blk = e.target.closest('.nb-block');
      if (!blk || !blk.getAttribute('draggable')) { e.preventDefault(); return; }
      self.dragIndex = self.blocks.findIndex((b) => b.id === blk.dataset.id);
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); } catch (err) { /* 忽略 */ }
    });
    this.el.addEventListener('dragover', (e) => {
      if (self.dragIndex < 0) return;
      e.preventDefault();
      const blk = e.target.closest('.nb-block');
      self.el.querySelectorAll('.nb-block.drop-before,.nb-block.drop-after')
        .forEach((x) => x.classList.remove('drop-before', 'drop-after'));
      if (blk) {
        const r = blk.getBoundingClientRect();
        blk.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
      }
    });
    this.el.addEventListener('drop', (e) => {
      if (self.dragIndex < 0) return;
      e.preventDefault();
      const blk = e.target.closest('.nb-block');
      const to = blk ? self.blocks.findIndex((b) => b.id === blk.dataset.id) : self.blocks.length - 1;
      const r = blk ? blk.getBoundingClientRect() : null;
      let target = to;
      if (r && e.clientY > r.top + r.height / 2) target = to + 1;
      self.moveBlock(self.dragIndex, target);
      self.dragIndex = -1;
      self.el.querySelectorAll('.nb-block.drop-before,.nb-block.drop-after')
        .forEach((x) => x.classList.remove('drop-before', 'drop-after'));
    });
    this.el.addEventListener('dragend', () => { self.dragIndex = -1; });
  };

  BlockEditor.prototype._openWiki = function (name) {
    if (this.opts.onWikiLink) this.opts.onWikiLink(name);
  };

  BlockEditor.prototype._blockOf = function (node) {
    const blk = node.closest ? node.closest('.nb-block') : null;
    if (!blk) return null;
    return this.blocks.find((b) => b.id === blk.dataset.id) || null;
  };

  /* 输入时把 onChange 合并到 120ms 内一次，避免每个按键都序列化整篇笔记；
     结构操作（回车 / 删除 / 改块类型）传 immediate=true，立即通知。 */
  BlockEditor.prototype._fireChange = function () {
    if (this.opts.onChange) this.opts.onChange(serialize(this.blocks), this.blocks);
  };
  BlockEditor.prototype._emit = function (immediate) {
    if (!this.opts.onChange) return;
    if (immediate === false) {
      if (this._emitTimer) return;
      this._emitTimer = setTimeout(() => {
        this._emitTimer = 0;
        this._fireChange();
      }, 120);
      return;
    }
    if (this._emitTimer) { clearTimeout(this._emitTimer); this._emitTimer = 0; }
    this._fireChange();
  };
  BlockEditor.prototype.flush = function () {
    if (!this._emitTimer) return;
    clearTimeout(this._emitTimer);
    this._emitTimer = 0;
    this._fireChange();
  };

  BlockEditor.prototype._body = function (block) {
    return this.el.querySelector('.nb-block[data-id="' + block.id + '"] .nb-body');
  };

  BlockEditor.prototype._sync = function (body) {
    const b = this._blockOf(body);
    if (!b) return;
    if (b.type === 'code' || b.type === 'raw') b.text = String(body.textContent || '').replace(/\n$/, '');
    else b.text = inlineToMd(body);
  };

  /* ---------- 行内公式：可视区渲染，点击回到源码 ---------- */
  const MATH_CACHE = new Map();
  function mathHtml(tex, display) {
    const key = (display ? 'd:' : 'i:') + tex;
    if (MATH_CACHE.has(key)) return MATH_CACHE.get(key);
    let html = '';
    try {
      html = window.katex.renderToString(tex, {
        displayMode: display, throwOnError: false, strict: false,
      });
    } catch (e) { html = ''; }
    if (html) {
      if (MATH_CACHE.size > 500) MATH_CACHE.delete(MATH_CACHE.keys().next().value);
      MATH_CACHE.set(key, html);
    }
    return html;
  }

  BlockEditor.prototype._loadKatex = function () {
    if (window.katex || this._katexLoading) return;
    if (typeof window.loadLazyLib !== 'function') return;
    this._katexLoading = true;
    window.loadLazyLib('katex').then((ok) => {
      this._katexLoading = false;
      if (ok && window.notesBlockEditor && window.notesBlockEditor._renderMathAll) {
        window.notesBlockEditor._renderMathAll();
      }
    });
  };

  BlockEditor.prototype._renderMathIn = function (body) {
    if (!body) return;
    const blockEl = body.closest('.nb-block');
    const type = blockEl && blockEl.dataset.type;
    if (type === 'code' || type === 'raw') return;
    if (!window.katex) { this._loadKatex(); return; }
    const nodes = [];
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, null);
    let n;
    while ((n = walker.nextNode())) {
      if (!n.nodeValue || n.nodeValue.indexOf('$') < 0) continue;
      const p = n.parentElement;
      if (p && p.closest('.nb-math, code, a, script, style')) continue;
      nodes.push(n);
    }
    nodes.forEach((node) => {
      const txt = node.nodeValue || '';
      const re = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
      let m;
      let last = 0;
      const frag = document.createDocumentFragment();
      let hit = false;
      while ((m = re.exec(txt))) {
        hit = true;
        if (m.index > last) frag.appendChild(document.createTextNode(txt.slice(last, m.index)));
        const display = m[1] != null;
        const tex = String(m[1] != null ? m[1] : m[2] || '').trim();
        const span = document.createElement('span');
        span.className = 'nb-math' + (display ? ' display' : '');
        span.setAttribute('contenteditable', 'false');
        span.setAttribute('data-tex', tex);
        span.setAttribute('data-display', display ? '1' : '0');
        span.title = '点击编辑公式';
        const html = mathHtml(tex, display);
        if (html) span.innerHTML = html;
        else span.textContent = m[0];
        frag.appendChild(span);
        last = m.index + m[0].length;
      }
      if (!hit) return;
      if (last < txt.length) frag.appendChild(document.createTextNode(txt.slice(last)));
      if (node.parentNode) node.parentNode.replaceChild(frag, node);
    });
  };

  BlockEditor.prototype._renderMathAll = function () {
    if (this._mathObserver) {
      try { this._mathObserver.disconnect(); } catch (e) { /* 忽略 */ }
      this._mathObserver = null;
    }
    const bodies = this.el.querySelectorAll('.nb-body');
    if (!window.katex) { this._loadKatex(); return; }
    if (typeof IntersectionObserver !== 'function') {
      Array.prototype.forEach.call(bodies, (body) => this._renderMathIn(body));
      return;
    }
    this._mathObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) this._renderMathIn(entry.target);
      });
    }, { root: this.el, rootMargin: '600px 0px' });
    Array.prototype.forEach.call(bodies, (body) => this._mathObserver.observe(body));
  };

  BlockEditor.prototype._editMath = function (span) {
    const body = span.closest('.nb-body');
    if (!body) return;
    const display = span.getAttribute('data-display') === '1';
    const raw = (display ? '$$' : '$') + (span.getAttribute('data-tex') || '') + (display ? '$$' : '$');
    const text = document.createTextNode(raw);
    span.replaceWith(text);
    body.focus();
    const r = document.createRange();
    r.setStart(text, raw.length);
    r.collapse(true);
    const sel = document.getSelection();
    if (sel) { sel.removeAllRanges(); sel.addRange(r); }
  };

  /* ---------- 撤销 / 重做：结构操作快照 + 浏览器原生撤销兜底 ---------- */
  BlockEditor.prototype._snapshot = function (idx) {
    if (this._restoring) return;
    const snap = JSON.stringify(this.blocks);
    const top = this._history[this._history.length - 1];
    if (top && top.blocks === snap) return;
    this._history.push({ blocks: snap, idx: idx || 0 });
    if (this._history.length > 100) this._history.shift();
    this._redo = [];
  };

  BlockEditor.prototype._restore = function (snap, pushRedo) {
    if (!snap) return;
    if (pushRedo) {
      const activeBody = document.activeElement && document.activeElement.closest
        ? document.activeElement.closest('.nb-body') : null;
      const b = activeBody ? this._blockOf(activeBody) : null;
      this._redo.push({
        blocks: JSON.stringify(this.blocks),
        idx: Math.max(0, this.blocks.indexOf(b)),
      });
    }
    this._restoring = true;
    this.blocks = JSON.parse(snap.blocks);
    this.render();
    this._restoring = false;
    this.focusBlock(Math.max(0, Math.min(Number(snap.idx) || 0, this.blocks.length - 1)), true);
    this._emit();
  };

  BlockEditor.prototype._undo = function () {
    const before = this.getMarkdown();
    let ok = false;
    try { ok = document.execCommand('undo'); } catch (e) { ok = false; }
    const after = this.getMarkdown();
    if (ok && after !== before) {
      const active = document.activeElement && document.activeElement.closest
        ? document.activeElement.closest('.nb-body') : null;
      if (active) this._sync(active);
      this._emit();
      return true;
    }
    const snap = this._history.pop();
    if (!snap) return false;
    this._restore(snap, true);
    return true;
  };

  BlockEditor.prototype._redo = function () {
    const snap = this._redo.pop();
    if (snap) { this._restore(snap, false); return true; }
    const before = this.getMarkdown();
    try { document.execCommand('redo'); } catch (e) { /* 忽略 */ }
    if (this.getMarkdown() !== before) { this._emit(); return true; }
    return false;
  };

  /* 工具栏用的公开入口；撤销栈是结构快照，文本输入仍由浏览器原生撤销兜底。 */
  BlockEditor.prototype.undo = function () { return this._undo(); };
  BlockEditor.prototype.redo = function () { return this._redo(); };
  BlockEditor.prototype.historyInfo = function () {
    return { undo: this._history.length, redo: this._redo.length };
  };
  BlockEditor.prototype.canUndo = function () {
    if (this._history.length > 0) return true;
    try { return document.queryCommandEnabled('undo'); } catch (e) { return false; }
  };
  BlockEditor.prototype.canRedo = function () {
    if (this._redo.length > 0) return true;
    try { return document.queryCommandEnabled('redo'); } catch (e) { return false; }
  };

  /* 重绘时保留光标所在块与行内偏移，避免拖动排序 / 结构变化后跳回开头。 */
  BlockEditor.prototype._caretSnapshot = function () {
    const active = document.activeElement;
    const body = active && active.closest ? active.closest('.nb-body') : null;
    if (!body) return null;
    const block = this._blockOf(body);
    if (!block) return null;
    const sel = document.getSelection();
    let offset = 0;
    if (sel && sel.rangeCount) {
      const range = sel.getRangeAt(0);
      const pre = range.cloneRange();
      pre.selectNodeContents(body);
      pre.setEnd(range.startContainer, range.startOffset);
      offset = pre.toString().length;
    }
    return { id: block.id, offset, scroll: this.el.scrollTop };
  };
  BlockEditor.prototype._caretRestore = function (snap) {
    if (!snap) return;
    this.el.scrollTop = snap.scroll || 0;
    const block = this.blocks.find((b) => b.id === snap.id);
    if (!block) return;
    const body = this._body(block);
    if (!body) return;
    body.focus();
    setCaretTextOffset(body, snap.offset);
  };
  BlockEditor.prototype.renderPreserve = function () {
    const snap = this._caretSnapshot();
    this.render();
    if (snap) this._caretRestore(snap);
  };

  const MD_RULES = [
    { re: /^(#{1,3})\s+/, type: (m) => 'h' + m[1].length },
    { re: /^[-*+]\s+\[([ xX])\]\s+/, type: () => 'task',
      meta: (m) => ({ checked: m[1].toLowerCase() === 'x' }) },
    { re: /^[-*+]\s+/, type: () => 'ul' },
    { re: /^(\d+)[.)]\s+/, type: () => 'ol', meta: (m) => ({ num: Number(m[1]) || 1 }) },
    { re: /^>\s+/, type: () => 'quote' },
  ];

  /* 输入即格式：段落开头的 Markdown 标记转成对应块 */
  BlockEditor.prototype._applyMarkdownRule = function (body) {
    const b = this._blockOf(body);
    if (!b || b.type !== 'p') return false;
    const text = String(b.text || '');
    for (const rule of MD_RULES) {
      const m = rule.re.exec(text);
      if (!m) continue;
      this._snapshot(this.blocks.indexOf(b));
      b.type = rule.type(m);
      b.text = text.slice(m[0].length);
      b.meta = Object.assign({}, b.meta, rule.meta ? rule.meta(m) : {});
      const idx = this.blocks.indexOf(b);
      this._closeSlash();
      this._closeWiki();
      this.render();
      this.focusBlock(idx, false);
      this._emit();
      return true;
    }
    const cm = /^```([\w+-]*)$/.exec(text);
    if (cm) {
      this._snapshot(this.blocks.indexOf(b));
      b.type = 'code';
      b.text = '';
      b.meta = Object.assign({}, b.meta, { lang: cm[1] || '' });
      const idx = this.blocks.indexOf(b);
      this._closeSlash();
      this._closeWiki();
      this.render();
      this.focusBlock(idx, false);
      this._emit();
      return true;
    }
    return false;
  };

  BlockEditor.prototype._onInput = function (e) {
    const body = e.target.closest && e.target.closest('.nb-body');
    if (!body) return;
    this._sync(body);
    // 代码块内容改动后旧预览就过期了：自动收起，避免图和源码对不上
    const blk = body.closest('.nb-block');
    const richOut = blk && blk.querySelector('.nb-rich-out');
    if (richOut && richOut.classList.contains('show')) {
      richOut.classList.remove('show');
      richOut.innerHTML = '';
      const btn = blk.querySelector('[data-rich-btn]');
      if (btn) btn.textContent = '预览';
    }
    if (!e.isComposing && this._applyMarkdownRule(body)) return;
    this._emit(false);
    this._maybeSlash(body);
    this._maybeWiki(body);
  };

  /* 输入 `/` 时弹出块类型菜单（只在空段落里） */
  BlockEditor.prototype._maybeSlash = function (body) {
    const b = this._blockOf(body);
    if (!b) return;
    const q = String(b.text || '');
    if (b.type !== 'p' || !/^\/[^\s]*$/.test(q)) { this._closeSlash(); return; }
    this._slash = { block: b, query: q.slice(1) };
    this._renderSlash(body);
  };

  const SLASH_ITEMS = [
    { type: 'p', label: '文本', hint: '普通段落' },
    { type: 'h1', label: '标题 1', hint: '# 大标题' },
    { type: 'h2', label: '标题 2', hint: '## 小标题' },
    { type: 'h3', label: '标题 3', hint: '### 更小标题' },
    { type: 'ul', label: '无序列表', hint: '- 项目' },
    { type: 'ol', label: '有序列表', hint: '1. 编号' },
    { type: 'task', label: '待办', hint: '- [ ] 勾选' },
    { type: 'quote', label: '引用', hint: '> 引用' },
    { type: 'code', label: '代码块', hint: '```' },
    { type: 'hr', label: '分割线', hint: '---' },
  ];

  BlockEditor.prototype._renderSlash = function (body) {
    let pop = this.el.querySelector('.nb-slash');
    if (!pop) {
      pop = document.createElement('div');
      pop.className = 'nb-slash';
      this.el.appendChild(pop);
    }
    const q = (this._slash.query || '').toLowerCase();
    const items = SLASH_ITEMS.filter((it) => !q
      || it.label.toLowerCase().indexOf(q) >= 0 || it.type.indexOf(q) >= 0);
    if (!items.length) { this._closeSlash(); return; }
    pop.innerHTML = items.map((it, i) =>
      '<div class="nb-slash-item' + (i === 0 ? ' on' : '') + '" data-type="' + it.type + '">'
      + '<b>' + esc(it.label) + '</b><span>' + esc(it.hint) + '</span></div>').join('');
    const rect = body.getBoundingClientRect();
    pop.style.left = Math.round(rect.left) + 'px';
    pop.style.top = Math.round(rect.bottom + 4) + 'px';
    pop.classList.remove('hidden');
    pop.querySelectorAll('.nb-slash-item').forEach((row) => {
      row.onmousedown = (ev) => {
        ev.preventDefault();
        this._applySlash(row.dataset.type);
      };
    });
  };

  BlockEditor.prototype._closeSlash = function () {
    this._slash = null;
    const pop = this.el.querySelector('.nb-slash');
    if (pop) pop.remove();
  };

  BlockEditor.prototype._applySlash = function (type) {
    const ctx = this._slash;
    this._closeSlash();
    if (!ctx) return;
    const b = ctx.block;
    const idx = this.blocks.indexOf(b);
    this._snapshot(idx);
    b.text = String(b.text || '').replace(/^\/[^\s]*/, '');
    if (type === 'hr') {
      b.type = 'hr';
      b.text = '';
      this.blocks.splice(idx + 1, 0, { id: nid(), type: 'p', text: '', meta: {} });
      this.render();
      this.focusBlock(idx + 1, false);
    } else {
      if (type === 'ol' && !(b.meta && b.meta.num)) b.meta = Object.assign({}, b.meta, { num: 1 });
      b.type = type;
      this.render();
      this.focusBlock(idx, false);
    }
    this._emit();
  };

  /* 输入 [[ 时补全笔记双链 */
  BlockEditor.prototype._maybeWiki = function (body) {
    const b = this._blockOf(body);
    if (!b || b.type === 'code' || b.type === 'raw') { this._closeWiki(); return; }
    const parts = caretSplit(body);
    const before = parts ? parts.before : '';
    const k = before.lastIndexOf('[[');
    const closed = before.lastIndexOf(']]');
    if (k < 0 || closed > k) { this._closeWiki(); return; }
    const q = before.slice(k + 2);
    if (q.indexOf(']') >= 0 || q.indexOf('\n') >= 0 || q.length > 60) { this._closeWiki(); return; }
    const items = this.opts.wikiSearch ? (this.opts.wikiSearch(q) || []) : [];
    if (!items.length) { this._closeWiki(); return; }
    const keep = this._wiki && this._wiki.block === b ? this._wiki.index : 0;
    this._closeSlash();
    this._wiki = { block: b, start: k, caret: before.length, items: items,
                   index: Math.max(0, Math.min(keep, items.length - 1)) };
    this._renderWiki(body);
  };

  BlockEditor.prototype._renderWiki = function (body) {
    const ctx = this._wiki;
    if (!ctx) return;
    let pop = this.el.querySelector('.nb-wiki');
    if (!pop) {
      pop = document.createElement('div');
      pop.className = 'nb-wiki';
      this.el.appendChild(pop);
    }
    pop.innerHTML = ctx.items.map((it, i) =>
      '<div class="nb-wiki-item' + (i === ctx.index ? ' on' : '') + '" data-i="' + i + '">' +
      '<b>' + esc(it.name) + '</b><span>' + esc(it.path) + '</span></div>').join('');
    const rect = caretRect(body);
    pop.style.left = Math.round(Math.max(8, Math.min(rect.left, window.innerWidth - 292))) + 'px';
    pop.style.top = Math.round(Math.min(rect.bottom + 4, window.innerHeight - 120)) + 'px';
    pop.classList.remove('hidden');
    pop.querySelectorAll('.nb-wiki-item').forEach((row) => {
      row.onmousedown = (ev) => {
        ev.preventDefault();
        this._applyWiki(ctx.items[Number(row.dataset.i)]);
      };
    });
  };

  BlockEditor.prototype._applyWiki = function (item) {
    const ctx = this._wiki;
    this._closeWiki();
    if (!ctx || !item) return;
    const b = ctx.block;
    const text = String(b.text || '');
    this._snapshot(this.blocks.indexOf(b));
    const caret = Math.min(ctx.caret, text.length);
    const tail = text.slice(caret);
    const rest = tail.slice(0, 2) === ']]' ? tail.slice(2) : tail;
    b.text = text.slice(0, ctx.start) + '[[' + item.name + ']]' + rest;
    this.render();
    this.focusBlock(this.blocks.indexOf(b), true);
    this._emit();
  };

  BlockEditor.prototype._closeWiki = function () {
    this._wiki = null;
    const pop = this.el.querySelector('.nb-wiki');
    if (pop) pop.remove();
  };

  /* 计算光标前的 Markdown 与之后的 Markdown */
  function caretSplit(body) {
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (!body.contains(r.startContainer)) return null;
    const pre = r.cloneRange();
    pre.selectNodeContents(body);
    pre.setEnd(r.startContainer, r.startOffset);
    const post = r.cloneRange();
    post.selectNodeContents(body);
    post.setStart(r.endContainer, r.endOffset);
    return { before: fragToMd(pre.cloneContents()), after: fragToMd(post.cloneContents()) };
  }

  function caretAtStart(body) {
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount) return false;
    const r = sel.getRangeAt(0);
    if (!r.collapsed) return false;
    const pre = r.cloneRange();
    pre.selectNodeContents(body);
    pre.setEnd(r.startContainer, r.startOffset);
    return pre.toString().length === 0;
  }

  function caretAtEnd(body) {
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount) return false;
    const r = sel.getRangeAt(0);
    if (!r.collapsed) return false;
    const post = r.cloneRange();
    post.selectNodeContents(body);
    post.setStart(r.endContainer, r.endOffset);
    return post.toString().length === 0;
  }

  BlockEditor.prototype._onKey = function (e) {
    const body = e.target.closest && e.target.closest('.nb-body');
    if (!body) return;
    const b = this._blockOf(body);
    if (!b) return;
    const idx = this.blocks.indexOf(b);
    const mod = e.ctrlKey || e.metaKey;

    if (mod && !e.altKey && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) this._redo(); else this._undo();
      return;
    }
    if (mod && !e.altKey && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      this._redo();
      return;
    }
    if (mod && !e.shiftKey && (e.key === 'b' || e.key === 'i')) {
      e.preventDefault();
      this.applyInline(e.key === 'b' ? 'bold' : 'italic');
      return;
    }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      this.applyLink();
      return;
    }
    if (mod && e.key === 's') { e.preventDefault(); if (this.opts.onSaveNow) this.opts.onSaveNow(); return; }

    if (this._wiki && this._wiki.block === b) {
      if (e.key === 'Escape') { e.preventDefault(); this._closeWiki(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = this._wiki.items.length;
        this._wiki.index = (this._wiki.index + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
        this._renderWiki(body);
        return;
      }
      if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault();
        this._applyWiki(this._wiki.items[this._wiki.index]);
        return;
      }
    }

    if (this._slash && this.blocks[idx] === this._slash.block) {
      if (e.key === 'Escape') { e.preventDefault(); this._closeSlash(); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        const first = this.el.querySelector('.nb-slash-item');
        if (first) this._applySlash(first.dataset.type);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      if (b.type === 'code' || b.type === 'raw') return;      // 代码块内换行
      e.preventDefault();
      this._snapshot(idx);
      if (b.type === 'p' && /^(?:---|\*\*\*|___)$/.test(String(b.text || '').trim())) {
        b.type = 'hr';
        b.text = '';
        b.meta = {};
        this.blocks.splice(idx + 1, 0, { id: nid(), type: 'p', text: '', meta: {} });
        this.render();
        this.focusBlock(idx + 1, false);
        this._emit();
        return;
      }
      const parts = caretSplit(body);
      if (!parts) return;
      const wasList = !!LIST_TYPES[b.type];
      if (wasList && !parts.before.trim() && !parts.after.trim()) {
        b.type = 'p';
        b.text = '';
        this.render();
        this.focusBlock(idx, false);
        this._emit();
        return;
      }
      b.text = parts.before;
      const next = { id: nid(), type: wasList ? b.type : 'p', text: parts.after, meta: {} };
      if (b.type === 'task') next.meta.checked = false;
      if (b.type === 'ol') next.meta.num = Number((b.meta && b.meta.num) || 1) + 1;
      if (wasList) next.meta.indent = Number((b.meta && b.meta.indent) || 0);
      this.blocks.splice(idx + 1, 0, next);
      this.render();
      this.focusBlock(idx + 1, false);
      this._emit();
      return;
    }

    if (e.key === 'Backspace' && !e.isComposing && caretAtStart(body)) {
      this._snapshot(idx);
      if (b.type !== 'p') {
        e.preventDefault();
        b.type = 'p';
        this.render();
        this.focusBlock(idx, false);
        this._emit();
        return;
      }
      if (idx > 0) {
        e.preventDefault();
        const prev = this.blocks[idx - 1];
        if (prev.type === 'hr') {
          this.blocks.splice(idx - 1, 1);
          this.render();
          this.focusBlock(Math.max(0, idx - 1), true);
        } else {
          const carry = b.text;
          prev.text = (prev.text || '') + carry;
          if (b.type === 'code' || b.type === 'raw') prev.type = 'p';
          this.blocks.splice(idx, 1);
          this.render();
          this.focusBlock(idx - 1, true);
        }
        this._emit();
      }
      return;
    }

    if (e.key === 'ArrowUp' && caretAtStart(body) && idx > 0) {
      e.preventDefault();
      this.focusBlock(idx - 1, true);
      return;
    }
    if (e.key === 'ArrowDown' && caretAtEnd(body) && idx < this.blocks.length - 1) {
      e.preventDefault();
      this.focusBlock(idx + 1, false);
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      if (LIST_TYPES[b.type]) {
        const cur = Number((b.meta && b.meta.indent) || 0);
        const next = Math.max(0, Math.min(6, cur + (e.shiftKey ? -1 : 1)));
        if (next !== cur) {
          this._snapshot(idx);
          b.meta = Object.assign({}, b.meta, { indent: next });
          const blockEl = this.el.querySelector('.nb-block[data-id="' + b.id + '"]');
          if (blockEl) blockEl.style.marginLeft = (next * 22) + 'px';
          this._emit();
        }
        return;
      }
      if (b.type === 'code' || b.type === 'raw') {
        if (e.shiftKey) {
          const parts = caretSplit(body);
          if (!parts) return;
          const before = parts.before;
          const lineStart = before.lastIndexOf('\n') + 1;
          if (before.slice(lineStart, lineStart + 2) !== '  ') return;
          b.text = before.slice(0, lineStart) + before.slice(lineStart + 2) + parts.after;
          this.render();
          const nb = this._body(b);
          if (nb) setCaretTextOffset(nb, before.length - 2);
          this._emit();
          return;
        }
        document.execCommand('insertText', false, '  ');
        this._sync(body);
        this._emit();
        return;
      }
      return;
    }
  };

  BlockEditor.prototype._onPaste = function (e) {
    const dt = e.clipboardData || window.clipboardData;
    if (!dt) return;
    const text = dt.getData('text/plain') || '';
    if (!text) return;                                  // 图片等交给浏览器默认处理
    const body = e.target.closest && e.target.closest('.nb-body');
    const b = body ? this._blockOf(body) : null;
    if (!body || !b) return;
    e.preventDefault();
    // 代码块 / 原文块：原样插入，不解析 Markdown。
    if (b.type === 'code' || b.type === 'raw') {
      document.execCommand('insertText', false, text);
      this._sync(body);
      this._emit(false);
      return;
    }
    // 单行纯文本直接插入；粘贴 HTML 时也优先用纯文本，避免把外部样式带进来。
    if (!/[\n#>*\-\[\]`]/.test(text)) {
      document.execCommand('insertText', false, text);
      this._sync(body);
      this._emit(false);
      return;
    }
    const blocks = parse(text);
    const idx = this.blocks.indexOf(b);
    this._snapshot(idx);
    const parts = caretSplit(body);
    if (parts) {
      b.text = parts.before + (blocks[0] ? blocks[0].text : '');
      if (blocks[0] && blocks[0].type !== 'p') b.type = blocks[0].type;
    }
    blocks.slice(1).forEach((nb, i) => this.blocks.splice(idx + 1 + i, 0, nb));
    this.render();
    this.focusBlock(idx + (blocks.length - 1), true);
    this._emit();
  };

  BlockEditor.prototype.applyInline = function (cmd) {
    const body = document.activeElement && document.activeElement.closest
      ? document.activeElement.closest('.nb-body') : null;
    if (!body) return;
    const b = this._blockOf(body);
    if (b) this._snapshot(this.blocks.indexOf(b));
    if (cmd === 'wikilink') {
      const name = (this.opts.askWikiLink ? this.opts.askWikiLink() : '') || '';
      if (!name) return;
      document.execCommand('insertHTML', false,
        '<a class="wikilink" data-note="' + esc(name) + '" contenteditable="false">' + esc(name) + '</a>');
    } else if (cmd === 'code') {
      const sel = document.getSelection();
      const text = sel && sel.rangeCount ? sel.toString() : '';
      document.execCommand('insertHTML', false, '<code>' + esc(text || '代码') + '</code>');
    } else if (cmd === 'strike') {
      document.execCommand('strikeThrough', false, null);
    } else {
      document.execCommand(cmd, false, null);
    }
    this._sync(body);
    this._emit();
  };

  BlockEditor.prototype.applyLink = function () {
    const body = document.activeElement && document.activeElement.closest
      ? document.activeElement.closest('.nb-body') : null;
    if (!body) return;
    const b = this._blockOf(body);
    if (b) this._snapshot(this.blocks.indexOf(b));
    const sel = document.getSelection();
    const text = sel && sel.rangeCount ? sel.toString() : '';
    const raw = (this.opts.askLink ? this.opts.askLink() : window.prompt('链接地址')) || '';
    if (!raw) return;
    let href = String(raw).trim();
    if (!/^(https?:|mailto:|#|\/|\.)/i.test(href)) href = 'https://' + href;
    document.execCommand('insertHTML', false,
      '<a href="' + esc(href) + '">' + esc(text || '链接') + '</a>');
    this._sync(body);
    this._emit();
  };

  BlockEditor.prototype.setType = function (type) {
    const body = document.activeElement && document.activeElement.closest
      ? document.activeElement.closest('.nb-body') : null;
    const b = body ? this._blockOf(body) : null;
    if (!b) return;
    const idx = this.blocks.indexOf(b);
    this._snapshot(idx);
    if (type === 'hr') {
      b.type = 'hr';
      b.text = '';
      this.blocks.splice(idx + 1, 0, { id: nid(), type: 'p', text: '', meta: {} });
      this.render();
      this.focusBlock(idx + 1, false);
    } else {
      if (type === 'ol' && !(b.meta && b.meta.num)) b.meta = Object.assign({}, b.meta, { num: 1 });
      b.type = type;
      this.render();
      this.focusBlock(idx, false);
    }
    this._emit();
  };

  BlockEditor.prototype.render = function () {
    const self = this;
    this.el.innerHTML = this.blocks.map((b) => self._html(b)).join('');
    this._renderMathAll();
  };

  BlockEditor.prototype._html = function (b) {
    const type = b.type || 'p';
    let inner = '';
    if (type === 'hr') {
      return '<div class="nb-block nb-hr" data-id="' + b.id + '" data-type="hr">'
        + this._gutterHtml() + '<div class="nb-hrline"></div></div>';
    }
    if (type === 'code' || type === 'raw') {
      inner = esc(b.text || '');
    } else if (type === 'task') {
      inner = '<span class="nb-check' + (b.meta && b.meta.checked ? ' on' : '')
        + '" contenteditable="false"></span>' + inlineToHtml(b.text || '');
    } else {
      inner = inlineToHtml(b.text || '');
    }
    const lang = type === 'code'
      ? '<span class="nb-lang">' + esc((b.meta && b.meta.lang) || 'text') + '</span>' : '';
    // ```mermaid / ```svg / ```chart 在编辑视图里可以就地预览（阅读视图本来就会渲染）
    const richKind = RICH_KINDS[String((b.meta && b.meta.lang) || '').trim().toLowerCase()] || '';
    const bodyHtml = '<div class="nb-body" contenteditable="true" spellcheck="false">' + inner + '</div>';
    const innerHtml = richKind
      ? '<div class="nb-rich-wrap">' + bodyHtml
        + '<button type="button" class="nb-rich-btn" contenteditable="false" data-rich-btn>预览</button>'
        + '<div class="nb-rich-out" contenteditable="false"></div></div>'
      : bodyHtml;
    const num = type === 'ol' ? ' data-num="' + Number((b.meta && b.meta.num) || 1) + '"' : '';
    const indent = LIST_TYPES[type]
      ? Math.max(0, Math.min(6, Number((b.meta && b.meta.indent) || 0))) : 0;
    const pad = indent ? ' style="margin-left:' + (indent * 22) + 'px"' : '';
    return '<div class="nb-block nb-' + type + (richKind ? ' has-rich' : '') + '"' + num + pad + ' data-id="' + b.id + '" data-type="' + type + '">'
      + this._gutterHtml() + lang + innerHtml + '</div>';
  };

  BlockEditor.prototype._gutterHtml = function () {
    return '<div class="nb-gutter" contenteditable="false">'
      + '<button type="button" class="nb-handle" title="拖动排序">⋮⋮</button>'
      + '<button type="button" class="nb-plus" title="在下方插入">＋</button></div>';
  };

  /** 编辑视图里的 ```mermaid / ```svg / ```chart 就地预览（渲染复用 rich-media.js）。 */
  BlockEditor.prototype._toggleRich = function (btn) {
    const blk = btn.closest('.nb-block');
    const out = blk && blk.querySelector('.nb-rich-out');
    const b = blk ? this._blockOf(blk) : null;
    if (!out || !b) return;
    if (out.classList.contains('show')) {
      out.classList.remove('show');
      out.innerHTML = '';
      btn.textContent = '预览';
      return;
    }
    const kind = RICH_KINDS[String((b.meta && b.meta.lang) || '').trim().toLowerCase()];
    if (!kind) return;
    out.innerHTML = '<div class="rich-media" data-rich="' + kind + '">'
      + '<div class="rich-media-body"><div class="rich-media-loading">渲染中…</div></div>'
      + '<pre class="rich-media-src hidden">' + esc(b.text || '') + '</pre></div>';
    out.classList.add('show');
    btn.textContent = '收起';
    if (window.enhanceRichMedia) window.enhanceRichMedia(out, true);
  };

  BlockEditor.prototype.setMarkdown = function (md) {
    if (this._emitTimer) { clearTimeout(this._emitTimer); this._emitTimer = 0; }
    this.blocks = parse(md);
    this._history = [];
    this._redo = [];
    this.render();
  };

  BlockEditor.prototype.getMarkdown = function () {
    return serialize(this.blocks);
  };

  BlockEditor.prototype.getBlocks = function () { return this.blocks; };

  BlockEditor.prototype.insertBlock = function (at, block) {
    this._snapshot(at);
    const b = { id: block.id || nid(), type: block.type || 'p',
                text: block.text || '', meta: block.meta || {} };
    this.blocks.splice(Math.max(0, Math.min(at, this.blocks.length)), 0, b);
    this.render();
    this._emit();
  };

  BlockEditor.prototype.moveBlock = function (from, to) {
    if (from < 0 || from >= this.blocks.length) return;
    this._snapshot(from);
    let at = to;
    if (at > from) at -= 1;
    const [b] = this.blocks.splice(from, 1);
    this.blocks.splice(Math.max(0, Math.min(at, this.blocks.length)), 0, b);
    this.renderPreserve();
    this._emit();
  };

  BlockEditor.prototype.focusBlock = function (idx, atEnd) {
    const b = this.blocks[idx];
    if (!b) return;
    const body = this._body(b);
    if (!body) return;
    body.focus();
    const r = document.createRange();
    r.selectNodeContents(body);
    r.collapse(!atEnd);
    const sel = document.getSelection();
    if (!sel) return;
    sel.removeAllRanges();
    sel.addRange(r);
  };

  BlockEditor.prototype.scrollToBlock = function (idx) {
    const b = this.blocks[idx];
    if (!b) return;
    const el = this.el.querySelector('.nb-block[data-id="' + b.id + '"]');
    if (el) el.scrollIntoView({ block: 'center', behavior: GM_SMOOTH });
  };

  BlockEditor.prototype.mount = function () {
    this.render();
    return this;
  };

  window.NoteBlocks = {
    parse: parse,
    serialize: serialize,
    inlineToHtml: inlineToHtml,
    inlineToMd: inlineToMd,
    BlockEditor: BlockEditor,
    mount: function (el, opts) { return new BlockEditor(el, opts).mount(); },
  };
})();
