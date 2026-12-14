'use strict';

/* ============================================================
   对话里的 Skill 卡片
   ------------------------------------------------------------
   模型调用 skill.read（原生名 skill_read）时，后端会推 tool / tool_done
   事件。这里把这条工具调用渲染成一张卡片，放进过程折叠，按事件顺序
   对应用户能看出「哪一步用了哪个 Skill」。
   历史消息由 buildBlocksView() 从落库的 blocks / tools 还原；
   没有 blocks 的旧消息仍由 appendSkillCards() 回显（保持旧排版）。
   ============================================================ */

const SKILL_TOOL_NAMES = ['skill.read', 'skill_read'];

function isSkillTool(name) {
  return SKILL_TOOL_NAMES.indexOf(String(name || '')) >= 0;
}

function skillArgName(args) {
  const a = args || {};
  return String(a.name || a.id || '').trim();
}

function skillArgFile(args) {
  const a = args || {};
  return String(a.file || a.path || a.filename || '').trim();
}

/** 去掉 SKILL.md 的 frontmatter，得到和设置编辑器「正文」一致的文本。 */
function skillStripFrontmatter(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== '---') return raw.trim();
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return lines.slice(i + 1).join('\n').trim();
  }
  return raw.trim();
}

function skillResultParts(text) {
  const raw = String(text || '');
  // 旧结果可能带 ✅ / ❌ 前缀：状态交给卡片的 failed 样式，正文里不再显示 emoji
  const failed = /^❌/.test(raw);
  let body = raw.replace(/^[❌✅]\s*/, '');
  let name = '';
  let file = '';
  const ms = /^【Skill：([^】]+)】\r?\n?/.exec(body);
  if (ms) {
    name = ms[1];
    body = body.slice(ms[0].length);
  }
  const mf = /^【参考文件：([^】]+)】\r?\n?/.exec(body);
  if (mf) {
    file = mf[1];
    body = body.slice(mf[0].length);
  }
  return { name, file, body, failed: failed && !ms };
}

function skillOpenSettings() {
  try {
    if (typeof openModal === 'function' && typeof setSettingsTab === 'function') {
      openModal();
      setSettingsTab('ext');
    }
  } catch (e) { /* 设置未加载时忽略 */ }
}

/* 建卡：head 始终可见（名字 + 状态），正文默认收起，点一下展开步骤原文 */
function buildSkillCard(toolName, args) {
  const card = document.createElement('div');
  card.className = 'skcard card-base running';
  card._skillTool = toolName;
  const name = skillArgName(args);
  card._skillName = name;
  card._skillArgName = name;
  card._requestedFile = skillArgFile(args);
  card.innerHTML =
    '<div class="skcard-head" role="button" tabindex="0" aria-label="展开 Skill 内容">'
      + '<span class="skcard-ico">' + icon('book') + '</span>'
      + '<span class="skcard-badge">SKILL</span>'
      + '<span class="skcard-name"></span>'
      + '<span class="skcard-file"></span>'
      + '<span class="skcard-state">读取中…</span>'
      + '<span class="skcard-meta"></span>'
      + '<span class="skcard-caret">' + icon('chevron') + '</span>'
    + '</div>'
    + '<div class="skcard-body">'
      + '<div class="skcard-desc">AI 已加载这套流程，并按其中的步骤执行。</div>'
      + '<pre class="skcard-text"></pre>'
      + '<div class="skcard-actions"><button type="button" class="skcard-open">在设置中查看</button></div>'
    + '</div>';
  card.querySelector('.skcard-name').textContent = name || '未知 Skill';
  const toggle = () => {
    if (!card.classList.contains('has-result')) return;
    const body = card.querySelector('.skcard-body');
    const next = !card.classList.contains('open');
    if (next && card._truncated && !card._fullTried) loadSkillCardFull(card);
    if (typeof foldTransition === 'function') {
      foldTransition(card, body, next, { cls: 'open', positive: true, ms: 180 });
    } else {
      card.classList.toggle('open', next);
    }
  };
  const head = card.querySelector('.skcard-head');
  head.addEventListener('click', toggle);
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });
  card.querySelector('.skcard-open').onclick = (e) => {
    e.stopPropagation();
    skillOpenSettings();
  };
  return card;
}

function skillCardMeta(card, chars) {
  const meta = card.querySelector('.skcard-meta');
  if (!meta) return;
  const bits = [];
  if (card._msText) bits.push(card._msText);
  if (chars > 0) bits.push(chars + ' 字');
  meta.textContent = bits.join(' · ');
}

/* 收尾：状态、耗时、字数；失败（Skill 不存在 / 已停用）保持红色提示 */
function finishSkillCard(card, obj) {
  if (!card) return;
  obj = obj || {};
  card.classList.remove('running');
  const ok = obj.ok !== false;
  const rawResult = String(obj.result || '');
  const parts = skillResultParts(rawResult);
  if (parts.name) {
    card._skillName = parts.name;
    card.querySelector('.skcard-name').textContent = parts.name;
  }
  const failed = !ok || parts.failed;
  const fileEl = card.querySelector('.skcard-file');
  if (fileEl) {
    const file = parts.file || (failed ? card._requestedFile : '');
    if (parts.file) fileEl.textContent = '参考文件：' + file;
    else if (file) fileEl.textContent = '请求：' + file;
    else fileEl.textContent = failed ? '' : '主流程';
    fileEl.title = file || (failed ? '' : '主流程');
  }
  card.classList.toggle('failed', failed);
  card.classList.toggle('ok', !failed);
  const st = card.querySelector('.skcard-state');
  if (st) st.textContent = failed ? '未找到' : '已加载';
  card._msText = obj.ms != null
    ? (typeof fmtToolMs === 'function' ? fmtToolMs(obj.ms) : (obj.ms + 'ms'))
    : '';
  const bodyText = (parts.body || '').trim();
  const chars = bodyText.replace(/\s+/g, '').length;
  skillCardMeta(card, failed ? 0 : chars);
  const pre = card.querySelector('.skcard-text');
  if (pre) pre.textContent = bodyText;
  const desc = card.querySelector('.skcard-desc');
  if (desc) {
    desc.textContent = failed
      ? '没有加载成功（Skill 可能被删除或停用），模型会按普通流程继续。'
      : (parts.file
        ? 'AI 读取了这个 Skill 的参考文件，并按其中的步骤执行。'
        : 'AI 已加载这套流程，并按其中的步骤执行。');
  }
  card._skillFile = parts.file || '';
  const fullChars = Number(obj.resultChars);
  card._truncated = Number.isFinite(fullChars) && fullChars > rawResult.length
    && !failed;
  card.classList.add('has-result');
  if (failed) card.classList.add('open');
}

/** 旧历史消息里的 Skill 结果只存了 500 字预览：展开时从设置同源的 Skill 数据补全全文。 */
async function loadSkillCardFull(card) {
  if (!card || card._fullLoading || card._fullLoaded) return;
  if (typeof api !== 'function') return;
  card._fullLoading = true;
  card._fullTried = true;
  const pre = card.querySelector('.skcard-text');
  const fallback = pre ? pre.textContent : '';
  if (pre) pre.textContent = '正在加载完整内容…';
  try {
    const want = [card._skillName, card._skillArgName].filter(Boolean);
    const listed = await api('/api/skills', { op: 'list' });
    const items = (listed && listed.items) || [];
    const item = items.find((it) => want.some((k) => k && (it.id === k || it.name === k)));
    if (!item) throw new Error('未找到对应 Skill');
    let body = '';
    if (card._skillFile) {
      const r = await api('/api/skills', {
        op: 'read_file', id: item.id, file: card._skillFile,
      });
      body = String((r && r.text) || '');
    } else {
      body = skillStripFrontmatter(item.text || '');
    }
    if (!body.trim()) throw new Error('内容为空');
    if (pre) pre.textContent = body.trim();
    card._fullLoaded = true;
    card._truncated = false;
    skillCardMeta(card, body.replace(/\s+/g, '').length);
  } catch (e) {
    if (pre) pre.textContent = fallback;
  } finally {
    card._fullLoading = false;
  }
}

/* 历史回显（仅旧消息）：从落库的 tools 里挑出 Skill 调用，拼成常驻卡片。
   新消息的 Skill 卡由 buildBlocksView() 放进过程折叠。 */
function appendSkillCards(wrap, tools) {
  if (!wrap) return;
  (tools || []).forEach((t) => {
    if (!t || !isSkillTool(t.tool)) return;
    const card = buildSkillCard(t.tool, t.args);
    finishSkillCard(card, {
      result: t.result, ok: t.ok, ms: t.ms, resultChars: t.result_chars,
    });
    wrap.appendChild(card);
  });
}
