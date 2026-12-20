'use strict';

/* ============================================================
   Markdown 渲染（自实现，避免额外依赖）；escapeHtml 来自 /static/common.js
   ============================================================ */

/* ============================================================
   原始 HTML：GitHub 式 allowlist
   ------------------------------------------------------------
   只有 DOMPurify 可用时才接管；加载失败时保持原来的全转义（fail-closed）。
   代码围栏 / 行内代码 / 公式在更早的步骤已经抽出，不会进入这里。
   ============================================================ */
const RAW_HTML_TAGS = new Set(`
a abbr address area article aside audio b base bdi bdo blockquote body br button
canvas caption cite code col colgroup data datalist dd del details dfn dialog div
dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head
header hgroup hr html i iframe img input ins kbd label legend li link main map
mark menu meta meter nav noscript object ol optgroup option output p param picture
pre progress q rp rt ruby s samp script search section select slot small source
span strong style sub summary sup table tbody td template textarea tfoot th thead
time title tr track u ul var video wbr svg math portal
`.trim().split(/\s+/));

const RAW_HTML_VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

// 行首块级 HTML 不包 <p>；行内标签仍随段落排版
const RAW_HTML_BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'div',
  'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr',
  'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul',
]);

const PURIFY_CFG = {
  USE_PROFILES: { html: true },
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: true,
  RETURN_TRUSTED_TYPE: false,
  FORBID_TAGS: [
    'script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button',
    'textarea', 'select', 'option', 'optgroup', 'label', 'fieldset', 'legend',
    'meta', 'link', 'base', 'template', 'svg', 'math', 'video', 'audio',
    'source', 'track', 'canvas', 'portal', 'dialog', 'body', 'html', 'head',
    'title', 'noscript', 'frame', 'frameset', 'noframes', 'noembed',
    'plaintext', 'xmp', 'listing', 'applet', 'marquee', 'blink',
  ],
  FORBID_ATTR: [
    'style', 'class', 'id', 'srcset', 'formaction', 'ping', 'poster',
    'background', 'xlink:href', 'xmlns', 'http-equiv', 'autofocus',
    'contenteditable', 'srcdoc', 'dynsrc', 'lowsrc',
  ],
};

let _purifyHooked = false;

function isPurifyReady() {
  return typeof window !== 'undefined' && window.DOMPurify
    && typeof window.DOMPurify.sanitize === 'function';
}

function ensurePurifyHooks() {
  if (_purifyHooked || !isPurifyReady()) return;
  _purifyHooked = true;
  const D = window.DOMPurify;
  D.addHook('uponSanitizeAttribute', (node, data) => {
    const name = String(data.attrName || '').toLowerCase();
    if (!name) return;
    // 类名 / id / style / 事件属性都可能干扰应用 UI 或执行脚本
    if (name === 'class' || name === 'id' || name === 'style' || name.startsWith('on')) {
      data.keepAttr = false;
      return;
    }
    if (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action') {
      const val = String(data.attrValue || '').trim();
      const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(val);
      const safeScheme = /^(?:https?:|mailto:)/i.test(val);
      const explicitPath = /^(?:#|\/|\.\/|\.\.\/)/.test(val);
      // 允许纯相对路径（image.png / foo/bar.png）；javascript: / data: / file: 等一律拒绝。
      const relative = !hasScheme && !/^\/\//.test(val);
      const ok = name === 'href'
        ? (safeScheme || explicitPath || relative)
        : (/^https?:/i.test(val) || explicitPath || relative);
      if (!ok) data.keepAttr = false;
    }
  });
  D.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.getAttribute('target')) {
      node.setAttribute('rel', 'noreferrer noopener');
    }
  });
}

function purifyRawHtml(raw) {
  if (!isPurifyReady()) return '';
  ensurePurifyHooks();
  // 注释本身不执行；标准 Markdown 会隐藏，这里直接移除，避免出现在预览里。
  const s = String(raw || '').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  if (!s.trim()) return '';
  try {
    return window.DOMPurify.sanitize(s, PURIFY_CFG);
  } catch (e) {
    return '';
  }
}

/* 找到 `<` 起算的标签结束位置；尊重引号，避免属性里的 > 提前截断。 */
function _tagEnd(s, from) {
  let quote = '';
  for (let i = from + 1; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '>') return i + 1;
  }
  return -1;
}

/* 解析 at 处的标签；不是允许列表里的标签 / 未闭合时返回 null（保持转义）。 */
function _rawTagAt(s, at) {
  if (s[at] !== '<') return null;
  let i = at + 1;
  while (i < s.length && /\s/.test(s[i])) i += 1;
  let close = false;
  if (s[i] === '/') { close = true; i += 1; }
  const m = /^[A-Za-z][\w:-]*/.exec(s.slice(i));
  if (!m) return null;
  const name = m[0].toLowerCase();
  if (!RAW_HTML_TAGS.has(name)) return null;
  const end = _tagEnd(s, at);
  if (end < 0) return null;
  const raw = s.slice(at, end);
  return { name, close, selfClose: /\/\s*>$/.test(raw), end };
}

/*
 * 把原始 HTML 片段抽成占位符，后续只对片段做 DOMPurify 清洗。
 * 代码 / 公式已提前抽走，所以这里不会破坏代码块和 KaTeX。
 */
function extractRawHtml(text, out) {
  if (!isPurifyReady() || text.indexOf('<') < 0) return text;
  let res = '';
  let i = 0;
  const linePrefix = (at) => text.slice(text.lastIndexOf('\n', at - 1) + 1, at);
  const push = (html, block) => {
    out.push({ html, block });
    return (block ? '\u0000RB' : '\u0000RI') + (out.length - 1) + '\u0000';
  };
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) { res += text.slice(i); break; }
    res += text.slice(i, lt);
    if (text.startsWith('<!--', lt)) {
      const ce = text.indexOf('-->', lt + 4);
      if (ce < 0) { res += text.slice(lt); break; }
      res += push(text.slice(lt, ce + 3), /^ {0,3}$/.test(linePrefix(lt)));
      i = ce + 3;
      continue;
    }
    const tag = _rawTagAt(text, lt);
    if (!tag) { res += '<'; i = lt + 1; continue; }
    if (tag.close || tag.selfClose || RAW_HTML_VOID.has(tag.name)) {
      res += push(text.slice(lt, tag.end),
        RAW_HTML_BLOCK.has(tag.name) && /^ {0,3}$/.test(linePrefix(lt)));
      i = tag.end;
      continue;
    }
    // 成对元素：按同名标签深度找闭合；找不到就吃到文末，交给 DOMPurify 收尾。
    let depth = 1;
    let scan = tag.end;
    let end = text.length;
    while (scan < text.length) {
      const next = text.indexOf('<', scan);
      if (next < 0) break;
      if (text.startsWith('<!--', next)) {
        const ce = text.indexOf('-->', next + 4);
        scan = ce < 0 ? text.length : ce + 3;
        continue;
      }
      const t2 = _rawTagAt(text, next);
      if (!t2) { scan = next + 1; continue; }
      if (t2.name === tag.name) {
        if (t2.close) depth -= 1;
        else if (!t2.selfClose && !RAW_HTML_VOID.has(t2.name)) depth += 1;
        if (depth <= 0) { end = t2.end; break; }
      }
      scan = t2.end > next ? t2.end : next + 1;
    }
    res += push(text.slice(lt, end),
      RAW_HTML_BLOCK.has(tag.name) && /^ {0,3}$/.test(linePrefix(lt)));
    i = end;
  }
  return res;
}

function mathHtml(tex, display) {
  if (window.katex) {
    try {
      return katex.renderToString(tex, {
        displayMode: display, throwOnError: false, strict: false,
      });
    } catch (e) { /* 落到下面 */ }
  }
  // 公式出现时才拉 katex（271KB）：真正渲染由 upgradeMath 在库就绪后补齐
  try {
    if (typeof window.loadLazyLib === 'function') window.loadLazyLib('katex');
  } catch (e) { /* 忽略 */ }
  return '<code class="inline math-pending" data-tex="' + escapeHtml(tex) +
    '" data-display="' + (display ? '1' : '0') + '">' + escapeHtml(tex) + '</code>';
}

/* ---------- AI 可视内容：svg / chart(echarts) / mermaid / html ----------
   只在围栏**闭合后**才转成富媒体块；流式过程中未闭合的围栏仍按普通代码块渲染，
   否则每个 token 都会重建一次图表（又闪又卡）。真正的渲染在 web/rich-media.js。 */
const RICH_LANGS = { svg: 'svg', chart: 'chart', echarts: 'chart', mermaid: 'mermaid', html: 'html' };
const RICH_TITLES = { svg: '图形', chart: '图表', mermaid: '流程图', html: '交互页面' };

function richBlockHtml(kind, code) {
  return '<div class="rich-media" data-rich="' + kind + '">' +
    '<div class="rich-media-head"><span class="rich-media-title">' + RICH_TITLES[kind] + '</span>' +
    '<span class="rich-media-tools">' +
    '<button class="rich-btn" type="button" data-rich-download>下载</button>' +
    '<button class="rich-btn" type="button" data-rich-source>源码</button>' +
    '</span></div>' +
    '<div class="rich-media-body"><div class="rich-media-loading">渲染中…</div></div>' +
    '<pre class="rich-media-src hidden">' + escapeHtml(code) + '</pre>' +
    '</div>';
}

/* 只有完整可运行的 HTML 文档才当交互页面渲染；文档里引用的 HTML 片段（注释、单个
   script / figure / img 等）仍按普通代码块显示，避免被塞进 iframe 变成空白卡片。 */
function isCompleteHtmlDocument(code) {
  const s = String(code || '').trim();
  if (s.length < 60) return false;
  if (!/<!doctype\s+html|<html[\s>]/i.test(s)) return false;
  if (!/<\/html\s*>/i.test(s)) return false;
  if (/\n\s*\.{3,}\s*(?:\n|$)/.test(s)) return false;
  return /<(?!\/)(?:body|main|div|section|article|canvas|svg|h[1-6]|p|button|table|ul|ol|form|input)\b/i.test(s);
}

function codeBlockHtml(lang, code, closed) {
  const l = String(lang || '').trim().toLowerCase();
  const kind = RICH_LANGS[l];
  if (closed !== false && typeof kind === 'string'
    && (kind !== 'html' || isCompleteHtmlDocument(code))) return richBlockHtml(kind, code);
  const lines = String(code).split('\n').length;
  const fold = lines > 28;   // 超长代码块默认折叠，避免刷屏
  // 这里只输出纯文本（data-hl="pending"），上色交给 rich-media.js 的视口增强器：
  // 同步高亮整窗代码块会生成上万个 span，首屏 Layout 与切会话都被它拖慢。
  return '<div class="code-block' + (fold ? ' folded' : '') + '"><div class="code-head"><span>' +
    escapeHtml(lang || 'text') + '</span><span class="code-tools">' +
    (fold ? '<button class="copy" data-fold data-total="' + lines + '">展开全部（' + lines + ' 行）</button>' : '') +
    '<button class="copy" data-copy>复制</button></span></div><pre><code class="hljs" data-lang="' +
    escapeHtml(lang || '') + '" data-hl="pending">' + escapeHtml(code) + '</code></pre></div>';
}

function safeHref(href) {
  // 注意：inlineFmt 收到的文本已经过 escapeHtml，这里不能再转义一次，
  // 否则 URL 里的 & 会变成 &amp;amp;。
  const s = String(href || '').trim();
  if (/^(https?:|mailto:)/i.test(s)) return s;
  if (/^(#|\/|\.\/|\.\.\/)/.test(s)) return s;
  return '#';                       // javascript: / data: 等一律降级
}

/* Trae 式文件链接：`[名](file:///D:/proj/a.py#L10-L20)`。
   Windows 绝对路径与「沙箱根相对路径」都接受；行号放在 #L 里。 */
function parseFileHref(href) {
  const m = /^file:\/\/([^#]*?)(?:#L(\d+)(?:-L?(\d+))?)?$/i.exec(String(href || '').trim());
  if (!m) return null;
  let p = m[1] || '';
  try { p = decodeURIComponent(p); } catch (e) { /* 非法转义就按原文用 */ }
  p = p.replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);            // /D:/x → D:/x
  else if (!/^[A-Za-z]:\//.test(p)) p = p.replace(/^\/+/, '');  // 相对沙箱根
  if (!p) return null;
  return {
    path: p,
    line: m[2] ? (parseInt(m[2], 10) || 0) : 0,
    end: m[3] ? (parseInt(m[3], 10) || 0) : 0,
  };
}

/* 文件链接展示名：模型若把长绝对路径写进 label，自动收成短文件名 + 行号。 */
function shortFileLabel(label, file) {
  const raw = String(label || '').trim();
  if (!raw || raw.length <= 36) return raw;
  if (!/[\\/]/.test(raw) && !/^[A-Za-z]:/.test(raw) && !/^file:/i.test(raw)) return raw;
  const clean = raw.replace(/^file:\/+/, '').replace(/\\/g, '/');
  const base = clean.split('/').pop() || clean;
  let out = base;
  if (file && file.line) {
    out += ':' + file.line + (file.end && file.end !== file.line ? '-' + file.end : '');
  }
  return out.length > 44 ? out.slice(0, 43) + '…' : out;
}

/* 纯中文词组不当行内代码（只保留标识符 / 命令 / 路径 / 字段名）。 */
function isPlainChineseCode(txt) {
  return /^[\u3400-\u9fff\u3000-\u303f，。；：！？、（）\s]+$/.test(String(txt || ""));
}

function inlineFmt(s) {
  // 双链 [[目标]] / [[目标|别名]] / [[目标#锚点]]（放在最前面，避免被其它规则干扰）
  s = s.replace(/\[\[([^\[\]\n]+?)\]\]/g, (m, raw) => {
    const seg = String(raw).split('|');
    const head = seg[0];
    const target = head.split('#')[0].trim();
    const anchor = (head.split('#')[1] || '').trim();
    const label = (seg[1] || head).trim();
    if (!target) return m;
    return '<a class="wikilink" data-note="' + target
      + '" data-anchor="' + anchor + '">' + label + '</a>';
  });
  s = s.replace(/`([^`]+)`/g, (m, code) => {
    const txt = String(code || '');
    // 纯中文词组不包 code：只保留标识符 / 命令 / 路径 / 字段名
    if (isPlainChineseCode(txt)) return txt;
    return '<code class="inline">' + escapeHtml(txt) + '</code>';
  });
  // 加粗预算：约每 60 字最多 1 处，禁止整段/整句加粗
  let boldLeft = Math.max(1, Math.floor(String(s).replace(/[*`]/g, '').length / 60));
  s = s.replace(/\*\*([^*\n]+)\*\*/g, (m, body) => {
    const txt = String(body || '');
    if (txt.length > 28 || /[。！？!?；;]/.test(txt) || boldLeft <= 0) return txt;
    boldLeft -= 1;
    return '<strong>' + txt + '</strong>';
  });
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  // 图片：远程地址直接渲染；沙箱相对路径先占位，由 rich-media.js 带鉴权换成 blob
  s = s.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (m, alt, src) => {
    if (/^data:/i.test(src)) return m;                 // 不接受 base64 内联
    if (/^(https?:)?\/\//i.test(src) || /^\//.test(src)) {
      const href = safeHref(src);
      return href === '#' ? m
        : '<img class="md-img" src="' + href + '" alt="' + alt
          + '" loading="lazy" decoding="async">';
    }
    return '<span class="md-img md-img-sandbox" data-src="' + src +
      '" data-alt="' + alt + '">图片加载中…</span>';
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, href) => {
    // 文件链接：不跳浏览器，交给我们自己的点击处理（IDE 打开 + 定位行）
    const file = parseFileHref(href);
    if (file) {
      const shown = shortFileLabel(label, file);
      const labelHtml = shown === String(label || '').trim() ? label : escapeHtml(shown);
      return '<a class="file-link" href="#" data-file="' + escapeHtml(file.path)
        + '" data-line="' + (file.line || '') + '" data-end="' + (file.end || '')
        + '" title="点击在 IDE 中打开">' + labelHtml + '</a>';
    }
    return '<a href="' + safeHref(href)
      + '" target="_blank" rel="noreferrer">' + label + '</a>';
  });
  // 裸 URL 自动链接：先把已生成的 a / img 保护起来，避免二次匹配
  const _keep = [];
  s = s.replace(/<a\b[\s\S]*?<\/a>|<img\b[^>]*>/g, (m) => {
    _keep.push(m);
    return '\u0000H' + (_keep.length - 1) + '\u0000';
  });
  s = s.replace(/(^|[\s(（])(https?:\/\/[^\s<>"'）)]+)/g, (m, lead, url) => {
    let tail = '';
    let href = url;
    const mm = url.match(/^(.+?)([.,;:!?，。；：！？]+)$/);
    if (mm) { href = mm[1]; tail = mm[2]; }
    return lead + '<a href="' + safeHref(href)
      + '" target="_blank" rel="noreferrer">' + href + '</a>' + tail;
  });
  s = s.replace(/\u0000H(\d+)\u0000/g, (m, i) => _keep[+i] || '');
  return s;
}

function renderMarkdown(src) {
  if (!src) return '';
  const key = String(src);
  const hit = _mdCache.get(key);
  if (hit !== undefined) {                    // 命中：挪到队尾，维持 LRU 顺序
    _mdCache.delete(key);
    _mdCache.set(key, hit);
    return hit;
  }
  const out = _renderMarkdown(key);
  _mdCache.set(key, out);
  if (_mdCache.size > MD_CACHE_MAX) {
    _mdCache.delete(_mdCache.keys().next().value);
  }
  return out;
}

/* 带兜底的渲染：任何异常 / 空结果都退回纯文本，保证消息不会因为一条坏 Markdown 整块消失。
   聊天、流式收尾、历史重渲染都走这里；renderMarkdown 保留给纯函数测试与预览。 */
function safeRenderMarkdown(src) {
  const text = String(src == null ? '' : src);
  if (!text) return '';
  try {
    const out = renderMarkdown(text);
    if (out && out.trim()) return out;
  } catch (e) {
    if (window.console && console.error) console.error('[markdown] 渲染失败，已降级为纯文本', e);
  }
  return '<div class="md-fallback">' + escapeHtml(text).replace(/\n/g, '<br>') + '</div>';
}

// 纯函数，可安全缓存：长会话反复切换 / 展开更早时避免重复解析同一段文本
const _mdCache = new Map();
const MD_CACHE_MAX = 600;

// 模型偶尔不写 ```tool 围栏，直接在正文末尾吐 {"calls":[...]}。
// 这类 JSON 不会被当成工具调用，只会把整段源码露给用户 → 从末尾摘掉。
// 只在能识别出 calls[].tool 时才摘；代码块里的 JSON 已在上一步换成占位符，不受影响。
function stripTrailingBareCalls(text) {
  const s = String(text || '');
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] !== '{') continue;
    let obj;
    try { obj = JSON.parse(s.slice(i)); } catch (e) { continue; }
    if (!obj || !Array.isArray(obj.calls) || !obj.calls.length) continue;
    const ok = obj.calls.every((c) =>
      c && typeof c === 'object' && typeof c.tool === 'string');
    if (!ok) continue;
    return s.slice(0, i).replace(/\s+$/, '');
  }
  return s;
}

// 从 start 处的 { 或 [ 起做括号配平，返回闭合符号之后的位置；失败返回 -1。
// 只区分「字符串 / 转义」，够用来切出一段嵌在正文里的 JSON。
function _jsonSpanEnd(s, start) {
  if (start >= s.length || (s[start] !== '{' && s[start] !== '[')) return -1;
  const stack = [];
  let inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (!stack.length || stack[stack.length - 1] !== ch) return -1;
      stack.pop();
      if (!stack.length) return i + 1;
    }
  }
  return -1;
}

function _allCalls(arr) {
  return Array.isArray(arr) && arr.length > 0 && arr.every((c) =>
    c && typeof c === 'object' && typeof c.tool === 'string');
}

// 形状要宽松：{"calls":[...]}、{"tool_calls":[...]}、单个 {"tool":...}、以及顶层数组
function _isCallsJson(raw) {
  let obj;
  try { obj = JSON.parse(raw); } catch (e) { return false; }
  if (Array.isArray(obj)) return _allCalls(obj);
  if (!obj || typeof obj !== 'object') return false;
  if (_allCalls(obj.calls)) return true;
  if (_allCalls(obj.tool_calls)) return true;
  return typeof obj.tool === 'string';
}

// ---------------------------------------------------------------
// 伪工具标签清洗：与后端 llm._strip_unknown_tags 同一套规则
// 判定只看「名字族」：名字里带 tool，或属于少数已知的调用协议名。
// 不枚举写法（<tool calls> / <tool_calls> / <tool calls here> / <tool调用> /
// <tool_result> … 名字里始终带 tool），也不用「未知标签一律删」——
// 真实数据里那样会吃掉 SVG 的 <linearGradient> / <ellipse> 和占位符 <YYYYMMDD>。
// 必须在「抽代码围栏 / 行内代码」之前执行 —— 否则模型把标签写进反引号里就清不到。
// ---------------------------------------------------------------
const _PROTO_NAME_RE = /tool|parameter|invoke|function_calls|thinking|antml/i;

// 名字里允许 CJK 后缀：模型写过 `<tool调用>`（中间没有空格）
const _TAG_RE = /<\s*(\/?)\s*([A-Za-z][\w:.\-\u4e00-\u9fff]*)((?:\s[^<>]*?)?)\s*(\/?)\s*>/g;

// 配对内容超过这个长度就只删标签：模型偶尔把整篇答案包进标签里，不能连正文一起删
const _PROTO_PAIR_MAX = 2000;
// 这些语言标注的围栏是「协议」而不是「用户要看的代码」，照常清洗
const _PROTO_FENCE_LANGS = new Set(['tool', 'tool_call', 'tool_calls', 'calls', 'function_calls']);

// 「带语言标注、且不是工具协议」的围栏 = 用户要看的代码，跳过清洗
function _protectedFences(s) {
  const spans = [];
  const re = /^[ \t]*(```|~~~)[ \t]*([\w+-]*)[ \t]*$/gm;
  let m;
  while ((m = re.exec(s))) {
    const cre = new RegExp('^[ \\t]*' + m[1] + '[ \\t]*$', 'gm');
    cre.lastIndex = m.index + m[0].length;
    const c = cre.exec(s);
    const end = c ? c.index + c[0].length : s.length;
    const lang = (m[2] || '').toLowerCase();
    if (lang && !_PROTO_FENCE_LANGS.has(lang)) spans.push([m.index, end]);
    re.lastIndex = end;
  }
  return spans;
}

function stripUnknownTags(text) {
  const s = String(text || '');
  if (s.indexOf('<') < 0) return s;
  const keep = _protectedFences(s);
  const inside = (i) => keep.some((sp) => i >= sp[0] && i < sp[1]);
  let out = '', pos = 0, m;
  _TAG_RE.lastIndex = 0;
  while ((m = _TAG_RE.exec(s))) {
    if (m.index < pos || inside(m.index)) continue;
    const name = m[2];
    if (!_PROTO_NAME_RE.test(name)) continue;
    if ((m[3] || '').indexOf('://') >= 0) continue;
    out += s.slice(pos, m.index) + '\n';
    pos = m.index + m[0].length;
    if (m[1] || m[4]) continue;                  // 闭合 / 自闭合：只丢标签本身
    const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cm = s.slice(pos).match(new RegExp('<\\s*/\\s*' + safe + '\\s*>', 'i'));
    if (cm && cm.index <= _PROTO_PAIR_MAX) pos += cm.index + cm[0].length;
  }
  out += s.slice(pos);
  return out;
}

// 与后端 llm._CALL_TAG_RE 同源：这些是「能定位到调用块」的信号标签
const _TAG_SRC = '<\\s*\\/?\\s*(?:tool|tool_calls?|tool\\s+calls|tool调用|parameter|invoke|function_calls)'
  + '(?:\\s[^<>]{0,60})?\\s*\\/?>';
const _TOOL_TAG_ONE = new RegExp(_TAG_SRC, 'i');
const _TOOL_TAG_ALL = new RegExp(_TAG_SRC, 'gi');

// 模型把工具调用写成 <tool calls>{...}</tool calls> / <parameter name="calls">[...]</parameter>。
// 这类块经常出现在正文**中间**，闭合标签还时有时无 —— 所以边界只能由后面的 JSON 决定：
// 标签后面紧跟可解析的调用 JSON 就整块隐去，否则只丢掉孤立标签、正文保持原样。
function stripToolCallText(text) {
  let s = _stripLabelledCalls(String(text || ''));
  s = _stripBareCallBlocks(s);
  return s.replace(_TOOL_TAG_ALL, '\n');
}

function _stripLabelledCalls(s) {
  const re = new RegExp(_TAG_SRC, 'gi');
  let out = '', pos = 0, m;
  while ((m = re.exec(s))) {
    if (m.index < pos) continue;
    out += s.slice(pos, m.index);
    let p = m.index + m[0].length;
    for (;;) {                          // 允许连续标签（多种写法混用）
      while (p < s.length && /\s/.test(s[p])) p++;
      const t = _TOOL_TAG_ONE.exec(s.slice(p));
      if (!t || t.index !== 0) break;
      p += t[0].length;
    }
    let end = -1;
    if (s[p] === '{' || s[p] === '[') {
      end = _jsonSpanEnd(s, p);
      if (end < 0 || !_isCallsJson(s.slice(p, end))) end = -1;
    }
    if (end > 0) {
      pos = end;
      for (;;) {                        // 顺手吞掉紧随的闭合标签（只认 </）
        let q = pos;
        while (q < s.length && /\s/.test(s[q])) q++;
        if (s.slice(q, q + 2) !== '</') break;
        const t = _TOOL_TAG_ONE.exec(s.slice(q));
        if (!t || t.index !== 0) break;
        pos = q + t[0].length;
      }
      re.lastIndex = pos;
    } else {
      pos = m.index + m[0].length;
      re.lastIndex = pos;
    }
  }
  out += s.slice(pos);
  return out;
}

// 行首独立成段的裸调用 JSON（一个标签都没写）：{"calls":[...]} / [{"tool":...}]
function _stripBareCallBlocks(s) {
  let out = '', pos = 0;
  const re = /(^|\n)([ \t]*)([\{\[])/g;
  let m;
  while ((m = re.exec(s))) {
    const p = m.index + m[1].length + m[2].length;
    if (p < pos) continue;
    const end = _jsonSpanEnd(s, p);
    if (end < 0 || !_isCallsJson(s.slice(p, end))) continue;
    out += s.slice(pos, p);
    pos = end;
    re.lastIndex = end;
  }
  out += s.slice(pos);
  return out;
}
/* 列表项识别：返回 {indent, ordered, text}；缩进按空格折算（tab=4） */
function _listItem(line) {
  const m = String(line).match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
  if (!m) return null;
  return {
    indent: m[1].replace(/\t/g, '    ').length,
    ordered: /^\d+\./.test(m[2]),
    text: m[3],
  };
}

/* 块级列表：支持任意层级嵌套与 - [ ] 任务项 */
function _renderList(lines, start, baseIndent) {
  const first = _listItem(lines[start]);
  const ordered = !!(first && first.ordered);
  let html = ordered ? '<ol>' : '<ul>';
  let i = start;
  while (i < lines.length) {
    const it = _listItem(lines[i]);
    if (!it || it.indent < baseIndent) break;
    if (it.indent > baseIndent) {
      const [sub, next] = _renderList(lines, i, it.indent);
      html = html.replace(/<\/li>$/, sub + '</li>');
      i = next;
      continue;
    }
    if (it.ordered !== ordered) break;     // 同层级换列表类型：交给外层重新开一个
    let text = it.text;
    let task = null;
    const tm = text.match(/^\[([ xX])\]\s+(.*)$/);
    if (tm) { task = tm[1].toLowerCase() === 'x'; text = tm[2]; }
    html += '<li' + (task !== null ? ' class="task"' : '') + '>';
    if (task !== null) {
      html += '<input type="checkbox" disabled' + (task ? ' checked' : '') + '> ';
    }
    html += inlineFmt(text) + '</li>';
    i++;
  }
  html += ordered ? '</ol>' : '</ul>';
  return [html, i];
}

function _tableAlign(sep) {
  return String(sep).replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => {
    const s = c.trim();
    const l = s.startsWith(':');
    const r = s.endsWith(':');
    if (l && r) return 'center';
    if (r) return 'right';
    if (l) return 'left';
    return '';
  });
}

/* ---------- 流式块边界 ----------
   流式时不能「见空行就定稿」：空行可能落在松散列表、引用、缩进代码或 HTML 块
   内部，切开会把同一个块渲染成两段（有序列表重新编号 / 引用断链 / 表格提前闭合）。
   这里只返回「最后一个确定已闭合的块」的行首偏移：
   定稿区只追加完整块，尾巴区从该偏移整体重渲染当前未闭合块。 */
const _STREAM_HTML_TAGS = new Set([
  'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav',
  'details', 'summary', 'blockquote', 'pre', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'form', 'fieldset',
]);

function scanStreamBlocks(text, from) {
  const s = String(text == null ? '' : text);
  let cut = Math.max(0, Math.min(Number(from) || 0, s.length));
  let i = cut;
  let fence = '';
  let kind = '';          // para | list | quote | code | html
  let htmlTag = '';
  const stripCr = (line) => (line.endsWith('\r') ? line.slice(0, -1) : line);
  const indentOf = (line) => {
    let n = 0;
    const lead = /^[ \t]*/.exec(line)[0];
    for (let k = 0; k < lead.length; k++) n += lead[k] === '\t' ? 4 : 1;
    return n;
  };
  // 只认「行首就是列表标记」；`2.` 这种参数还没到的半行也算，避免提前切走
  const listStart = (line) => /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/.test(line);
  const fenceOf = (line) => {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    return m ? { mark: m[1], rest: m[2] } : null;
  };
  const closedAt = (line, tag) => new RegExp('</' + tag + '\\s*>', 'i').test(line);

  while (i < s.length) {
    const nl = s.indexOf('\n', i);
    const isLast = nl < 0;                 // 最后一行还没收到换行
    const line = stripCr(isLast ? s.slice(i) : s.slice(i, nl));
    if (!isLast) i = nl + 1;

    if (fence) {
      const fo = fenceOf(line);
      if (fo && fo.mark.charAt(0) === fence.charAt(0)
          && fo.mark.length >= fence.length && !fo.rest.trim()) {
        fence = '';
        kind = '';
        cut = isLast ? s.length : i;       // 围栏刚闭合：整块可定稿
      }
      if (isLast) break;
      continue;
    }
    const fo = fenceOf(line);
    if (fo) {
      fence = fo.mark;
      kind = '';
      if (isLast) break;
      continue;
    }

    if (kind === 'html') {
      if (closedAt(line, htmlTag)) {
        kind = '';
        htmlTag = '';
        cut = isLast ? s.length : i;
      }
      if (isLast) break;
      continue;                            // HTML 块内部（含空行）一律不切
    }

    if (!line.trim()) {
      if (isLast) break;
      // 空行只有「下一行不会延续当前块」时才是边界。没看到下一行就先不定稿，
      // 否则松散的列表 / 引用会在流式中途被切成两段。
      let j = i;
      let next = null;
      while (j < s.length) {
        const n2 = s.indexOf('\n', j);
        const l2 = stripCr(n2 < 0 ? s.slice(j) : s.slice(j, n2));
        if (l2.trim()) { next = l2; break; }
        if (n2 < 0) break;
        j = n2 + 1;
      }
      const carry = next !== null && (
        (kind === 'list' && (listStart(next) || indentOf(next) > 0))
        || (kind === 'quote' && /^\s*>/.test(next))
        || (kind === 'code' && indentOf(next) >= 4)
      );
      if (!carry) {
        // 列表 / 引用 / 缩进代码后面没有新块：可能是这一块还没写完，继续留在尾巴区
        if (next === null && (kind === 'list' || kind === 'quote' || kind === 'code')) {
          continue;
        }
        cut = i;
        kind = '';
      }
      continue;
    }

    if (!kind) {
      const hm = /^\s*<([A-Za-z][\w-]*)[\s/>]/.exec(line);
      if (hm && _STREAM_HTML_TAGS.has(hm[1].toLowerCase())) {
        const tag = hm[1].toLowerCase();
        if (closedAt(line, tag)) { kind = ''; cut = isLast ? s.length : i; }
        else { kind = 'html'; htmlTag = tag; }
      } else if (listStart(line)) { kind = 'list'; }
      else if (/^\s*>/.test(line)) { kind = 'quote'; }
      else if (indentOf(line) >= 4) { kind = 'code'; }
      else { kind = 'para'; }
    }
    if (isLast) break;
  }
  return { cut, fence: fence !== '' };
}

function renderBlocks(lines) {
  let html = '';
  let i = 0;
  let h1Seen = false;
  const isBlank = (l) => /^\s*$/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }
    // 行首块级 HTML 占位符：不要把 <div>/<details> 包进 <p>
    if (/^\s*\u0000RB\d+\u0000\s*$/.test(line)) {
      html += line.trim();
      i++;
      continue;
    }

    let m = line.match(/^(#{1,6})\s+(.*)$/);
    if (m) {
      const raw = String(m[2] || '').trim();
      // 过滤「完成 / 已完成」这类没有信息量的空标题
      const plain = raw.replace(/[*_`~\s]/g, '').replace(/[。.!！:：]+$/g, '');
      if (/^(?:完成|已完成|任务完成|本轮完成|全部完成|done|completed|finished)$/i.test(plain)) {
        i++; continue;
      }
      let lv = Math.min(m[1].length, 6);
      // H1 只在有意使用时出现：同一段回答里多余的一级标题降为 H2
      if (lv === 1) {
        if (h1Seen) lv = 2;
        else h1Seen = true;
      }
      html += '<h' + lv + '>' + inlineFmt(m[2]) + '</h' + lv + '>';
      i++; continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { html += '<hr>'; i++; continue; }

    if (/^\s*&gt;\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*&gt;\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*&gt;\s?/, ''));
        i++;
      }
      html += '<blockquote>' + inlineFmt(buf.join('<br>')) + '</blockquote>';
      continue;
    }

    if (line.indexOf('|') >= 0 && i + 1 < lines.length &&
        /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
      const splitRow = (r) => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
      const head = splitRow(line);
      const align = _tableAlign(lines[i + 1]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].indexOf('|') >= 0 && !isBlank(lines[i])) {
        rows.push(splitRow(lines[i])); i++;
      }
      const numRe = /^[\d\s.,/:%–—+()~×≈¥$€-]+$/;
      // 整列都是数字（或空）→ 表头与单元格统一右对齐，便于纵向比大小
      const colNum = head.map((_, k) => {
        const vals = rows.map((r) => String(r[k] || '').trim()).filter(Boolean);
        return vals.length > 0 && vals.every((v) => v.length <= 16 && numRe.test(v));
      });
      const cell = (tag, text, k) => {
        const raw = String(text || '').trim();
        // 纯数字 / 日期 / 区间不拆行：表格列宽较窄时，「100」会被拆成「10」「0」，
        // 「05–09」会在连字符处断成两行。只对短单元格生效，长文本仍正常换行。
        const numeric = raw.length > 0 && raw.length <= 16 && numRe.test(raw);
        const isNumCol = Boolean(colNum[k]);
        const al = align[k] || (isNumCol ? 'right' : '');
        return '<' + tag + ((numeric || isNumCol) ? ' class="md-num"' : '') +
          (al ? ' style="text-align:' + al + '"' : '') + '>' +
          inlineFmt(text) + '</' + tag + '>';
      };
      const cols = head.length;
      const colsCls = cols >= 2 && cols <= 5 ? ' cols-' + cols : '';
      html += '<div class="table-wrap' + colsCls + '"><table><thead><tr>' +
        head.map((c, k) => cell('th', c, k)).join('') +
        '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + head.map((_, k) => cell('td', r[k] || '', k)).join('') + '</tr>').join('') +
        '</tbody></table></div>';
      continue;
    }

    if (_listItem(line)) {
      const [listHtml, next] = _renderList(lines, i, _listItem(line).indent);
      html += listHtml;
      i = next;
      continue;
    }

    const para = [];
    while (i < lines.length && !isBlank(lines[i]) &&
           !/^(#{1,6})\s+/.test(lines[i]) &&
           !/^\s*&gt;\s?/.test(lines[i]) &&
           !_listItem(lines[i]) &&
           !/^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i])) {
      para.push(lines[i]); i++;
      if (i < lines.length && lines[i].indexOf('|') >= 0 &&
          /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i] || '')) break;
    }
    const body = inlineFmt(para.join('<br>'));
    // 整段只有代码块 / 块级公式占位符时不要包 <p>，否则浏览器会把 div 拆出段落
    const onlyBlock = /^\s*(?:\u0000[CM]\d+\u0000\s*)+$/.test(para.join('\n'));
    html += onlyBlock ? body : '<p>' + body + '</p>';
  }
  return html;
}


function _renderMarkdown(src) {
  if (!src) return '';
  let text = String(src).replace(/\r\n?/g, '\n');

  // 0) 未知标签清洗必须最先做：抽完代码块 / 行内代码再清，反引号里的标签就再也清不到了。
  //    带语言标注的代码围栏（```js / ```python …）会跳过，保护用户要看的代码。
  text = stripUnknownTags(text);

  // 1) 抽出围栏代码块（closed 决定能不能当富媒体渲染）
  const codes = [];
  text = text.replace(/```([^\n`]*)\n?([\s\S]*?)(```|$)/g, (m, lang, code, close) => {
    codes.push({
      lang: (lang || '').trim(),
      code: code.replace(/\n$/, ''),
      closed: !!close,
    });
    return '\u0000C' + (codes.length - 1) + '\u0000';
  });

  // 1.5) 抽出行内代码：先保护 `...`，否则里面的 $...$ / $$...$$ 会被误当成公式
  const inlines = [];
  text = text.replace(/`([^`\n]+)`/g, (m, code) => {
    if (isPlainChineseCode(code)) return code;
    inlines.push(code);
    return '\u0000I' + (inlines.length - 1) + '\u0000';
  });

  // 1.6) <tool calls> / <tool_calls> 包裹的调用块：正文中间也会出现，整块隐去
  text = stripToolCallText(text);

  // 1.7) 清掉剩余的伪工具标签；顺手补换行，避免 `</tool>## 标题` 这种标题不生效
  text = text.replace(_TOOL_TAG_ALL, '\n');

  // 1.8) 末尾裸工具 JSON（没有 ```tool 围栏）→ 摘掉，别把源码露给用户
  text = stripTrailingBareCalls(text);

  // 2) 抽出数学公式（$$ / \[ 为块级，$ / \( 为行内）
  const maths = [];
  const rawHtml = [];
  const pushMath = (tex, display) => {
    maths.push({ tex, display });
    return '\u0000M' + (maths.length - 1) + '\u0000';
  };
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (m, t) => pushMath(t, true));
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (m, t) => pushMath(t, true));
  text = text.replace(/\\\(([\s\S]+?)\\\)/g, (m, t) => pushMath(t, false));
  text = text.replace(/\$([^\n$]+?)\$/g, (m, t) => pushMath(t, false));

  // 2.5) 原始 HTML：先抽成占位符，渲染后再逐段做 allowlist 清洗
  text = extractRawHtml(text, rawHtml);

  // 3) 转义剩余文本
  text = escapeHtml(text);

  // 4) 块级解析（列表支持嵌套 / 任务项；表格支持对齐）
  const lines = text.split('\n');
  let html = renderBlocks(lines);

  // 5) 还原行内代码、代码块与公式
  html = html.replace(/\u0000I(\d+)\u0000/g, (m, idx) => {
    const code = inlines[+idx];
    return code === undefined ? '' : '<code class="inline">' + escapeHtml(code) + '</code>';
  });
  html = html.replace(/\u0000C(\d+)\u0000/g, (m, idx) => {
    const c = codes[+idx];
    return c ? codeBlockHtml(c.lang, c.code, c.closed) : '';
  });
  html = html.replace(/\u0000M(\d+)\u0000/g, (m, idx) => {
    const k = maths[+idx];
    return k ? mathHtml(k.tex, k.display) : '';
  });
  // 6) 还原原始 HTML 片段：每个片段单独 sanitize，不碰我们自己生成的 Markdown 结构
  html = html.replace(/\u0000R[BI](\d+)\u0000/g, (m, idx) => {
    const item = rawHtml[+idx];
    return item ? purifyRawHtml(item.html) : '';
  });
  return html;
}

// KaTeX 加载完成后清掉旧缓存：缓存里可能存的是 math-pending 的 HTML
function clearMarkdownCache() {
  _mdCache.clear();
}

// 流式块边界与渲染器：stream-core 与单测共用（纯函数）
if (typeof window !== 'undefined') {
  window.MarkdownStream = { scanBlocks: scanStreamBlocks, render: renderMarkdown };
  // 其它模块（对话里的来源/搜索链接）复用同一套 scheme 白名单
  window.safeHref = safeHref;
}
