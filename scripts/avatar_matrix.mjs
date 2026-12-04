/**
 * 头像视觉矩阵（开发 / CI 用，零 npm 依赖）。
 *
 * 用本机 Edge/Chrome 的 headless + CDP，直接注入 web/css/base-chat.css，
 * 生成 24 / 30 / 44 / 64px × 9 状态 × 明暗主题的截图，并检查：
 * - 每个主题 36 个头像节点、圆形底板、星形 90%；
 * - 强制色模式下退回系统色描边 + 文本星形；
 * - 高对比主题的 2px 圆边；
 * - O3 / prefers-reduced-motion：只有 is-live 呼吸，减少动态时归零；
 * - 页面无脚本异常 / console.error。
 *
 * 用法：
 *   node scripts/avatar_matrix.mjs --out data/avatar-matrix
 *   node scripts/avatar_matrix.mjs --out .gm-tmp/avatar-matrix --browser "C:/.../msedge.exe"
 *
 * 产物（默认 data/avatar-matrix/）：
 *   avatar-matrix-light.png
 *   avatar-matrix-dark.png
 *   avatar-matrix-forced.png
 *   summary.json
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].filter(Boolean);

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function findBrowser() {
  const explicit = arg('browser', '');
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`找不到浏览器：${explicit}`);
    return explicit;
  }
  for (const p of CANDIDATES) if (existsSync(p)) return p;
  throw new Error('未找到 Edge/Chrome，可用 --browser 或 CHROME_PATH 指定');
}

const OUT = path.resolve(arg('out', 'data/avatar-matrix'));
const PORT = 9372;
const WIDTH = 1180;
const HEIGHT = 720;
const STATES = ['resting', 'aware', 'thinking', 'working', 'writing', 'pleased', 'concerned', 'waiting', 'welcome'];
const SIZES = [24, 30, 44, 64];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const css = readFileSync(path.resolve('web/css/base-chat.css'), 'utf8');

function fixture(theme) {
  const rows = SIZES.map((size) => {
    const items = STATES.map((state) =>
      `<div class="item"><div class="avatar" data-state="${state}" style="--msg-ava:${size}px" aria-hidden="true">`
      + '<span class="ava-orbit"></span><span class="ava-sp a"></span><span class="ava-sp b"></span><span class="ava-sp c"></span>'
      + `</div><b>${state}</b></div>`).join('');
    return `<div class="row"><span class="size">${size}px</span>${items}</div>`;
  }).join('');
  return `<!DOCTYPE html><html lang="zh-CN" data-theme="${theme}" data-avatar-motion="calm">
<head><meta charset="utf-8"><style>${css}</style>
<style>
  :root { --t: 0s; --ease: linear; --msg-ava: 30px; }
  * { box-sizing: border-box; }
  html, body { margin: 0; }
  body { padding: 24px 28px; background: #fff; color: #0f1115; font-family: system-ui, sans-serif; }
  html[data-theme="dark"] body { background: #1e1e1e; color: #f9fafb; }
  h2 { margin: 0 0 12px; font-size: 12px; letter-spacing: .14em; text-transform: uppercase; opacity: .5; font-weight: 700; }
  .row { display: flex; align-items: flex-end; gap: 18px; margin-bottom: 20px; }
  .size { width: 38px; font-size: 11px; opacity: .45; font-family: Consolas, monospace; }
  .item { display: flex; flex-direction: column; align-items: center; gap: 5px; }
  .item b { font-size: 9px; font-weight: 500; opacity: .42; font-family: Consolas, monospace; }
</style></head><body>
<h2>Avatar matrix · ${SIZES.join(' / ')} px × 9 states</h2>
${rows}
</body></html>`;
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners) fn(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时: ${method}`));
        }
      }, 30000);
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

const browser = findBrowser();
const profile = mkdtempSync(path.join(tmpdir(), 'gm-avatar-matrix-'));
const child = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  `--window-size=${WIDTH},${HEIGHT}`,
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`,
  'about:blank',
], { stdio: 'ignore' });

try {
  let ready = null;
  for (let i = 0; i < 60; i++) {
    try {
      ready = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
      break;
    } catch { await sleep(250); }
  }
  if (!ready) throw new Error('CDP 未就绪');

  const pages = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = pages.find((p) => p.type === 'page');
  if (!page) throw new Error('没有可用的 page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  const cdp = new CDP(ws);

  const errors = [];
  cdp.on((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails || {};
      errors.push(d.exception && (d.exception.description || d.exception.value) || d.text || 'exception');
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(`console.error: ${(msg.params.args || []).map((a) => a.value || '').join(' ')}`);
    }
  });

  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false,
  });

  const setContent = async (theme) => {
    const tree = await cdp.send('Page.getFrameTree');
    await cdp.send('Page.setDocumentContent', {
      frameId: tree.frameTree.frame.id,
      html: fixture(theme),
    });
    await sleep(700);
  };

  const evaluate = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return r.result.value;
  };

  const shot = async (name) => {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
  };

  const inspect = async () => evaluate(`(() => {
    const avs = [...document.querySelectorAll('.avatar')];
    const first = avs[0];
    const before = first ? getComputedStyle(first, '::before') : null;
    return {
      count: avs.length,
      borderRadius: first ? getComputedStyle(first).borderRadius : '',
      star: first ? getComputedStyle(first).getPropertyValue('--ava-star').trim() : '',
      mask: before ? (before.webkitMaskImage || before.maskImage || '') : '',
      border: first ? getComputedStyle(first).borderTopWidth + ' ' + getComputedStyle(first).borderTopStyle : '',
      color: first ? getComputedStyle(first).borderTopColor : '',
      bg: first ? getComputedStyle(first).backgroundColor : '',
      content: before ? before.content : '',
      shadow: first ? getComputedStyle(first).boxShadow : '',
      forced: matchMedia('(forced-colors: active)').matches,
    };
  })()`);

  const expect = (cond, msg) => { if (!cond) throw new Error(msg); };

  mkdirSync(OUT, { recursive: true });

  const results = {};

  await setContent('light');
  const light = await inspect();
  expect(light.count === STATES.length * SIZES.length, `light 头像数量应为 ${STATES.length * SIZES.length}，实际 ${light.count}`);
  expect(light.borderRadius === '50%', `light 底板应为圆形，实际 ${light.borderRadius}`);
  expect(light.star === '90%', `light 星形比例应为 90%，实际 ${light.star}`);
  expect(light.mask.includes('data:image/svg'), 'light 星形 mask 未生效');
  await shot('avatar-matrix-light.png');
  results.light = light;

  await setContent('dark');
  const dark = await inspect();
  expect(dark.count === STATES.length * SIZES.length, `dark 头像数量应为 ${STATES.length * SIZES.length}，实际 ${dark.count}`);
  expect(dark.borderRadius === '50%', `dark 底板应为圆形，实际 ${dark.borderRadius}`);
  await shot('avatar-matrix-dark.png');
  results.dark = dark;

  await setContent('light');
  await evaluate(`document.documentElement.dataset.contrast = 'high'`);
  await sleep(600); // box-shadow 有 .42s 过渡，等落定再断言 / 截图
  const highContrast = await inspect();
  expect(highContrast.shadow.includes('2px inset'), `高对比圆边未生效，实际 ${highContrast.shadow}`);
  await shot('avatar-matrix-high-contrast.png');
  results.highContrast = highContrast;

  await setContent('dark');
  await evaluate(`document.documentElement.dataset.contrast = 'high'`);
  await sleep(600);
  const highContrastDark = await inspect();
  expect(highContrastDark.shadow.includes('2px inset'), `深色高对比圆边未生效，实际 ${highContrastDark.shadow}`);
  await shot('avatar-matrix-high-contrast-dark.png');
  results.highContrastDark = highContrastDark;

  await cdp.send('Emulation.setEmulatedMedia', {
    media: '',
    features: [{ name: 'forced-colors', value: 'active' }],
  });
  await setContent('light');
  const forced = await inspect();
  expect(forced.forced, 'forced-colors 媒体查询未生效');
  expect(forced.border === '1px solid', `强制色描边未生效，实际 ${forced.border}`);
  expect(forced.content.includes('✦'), `强制色星形字形未生效，实际 ${forced.content}`);
  expect(forced.mask === 'none', `强制色 mask 应关闭，实际 ${forced.mask.slice(0, 40)}`);
  expect(forced.shadow === 'none', `强制色阴影应关闭，实际 ${forced.shadow}`);
  await shot('avatar-matrix-forced.png');
  results.forced = forced;

  // O3 / reduced-motion：只有 is-live 才呼吸；系统减少动态效果时必须归零。
  await cdp.send('Emulation.setEmulatedMedia', { media: '', features: [] });
  await setContent('light');
  await evaluate(`document.querySelector('.avatar').classList.add('is-live')`);
  await sleep(200);
  const live = await evaluate(`document.getAnimations().filter(a => a.animationName === 'ava-breathe').length`);
  expect(live === 1, `is-live 头像应只有 1 个呼吸动画，实际 ${live}`);
  await cdp.send('Emulation.setEmulatedMedia', {
    media: '',
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await sleep(200);
  const reduced = await evaluate(`document.getAnimations().filter(a => a.animationName === 'ava-breathe').length`);
  expect(reduced === 0, `reduced-motion 下不应有呼吸动画，实际 ${reduced}`);
  results.live = live;
  results.reduced = reduced;

  expect(errors.length === 0, `页面报错：${errors.join(' | ')}`);
  results.errors = errors;
  results.generatedAt = new Date().toISOString();
  writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(results, null, 2));

  console.log(`OK  ${OUT}`);
  console.log(`light: ${light.count} avatars · dark: ${dark.count} avatars · forced: ${forced.border}`);
  ws.close();
} finally {
  child.kill();
  await sleep(400);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
