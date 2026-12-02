// 临时脚本：用 Edge headless + CDP 验证批注角标悬停提示是否渲染公式。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9337;
// 端口随每次启动变化：默认读 data/server.json，可用 GM_UI_URL 覆盖
const _srv = (() => { try { return JSON.parse(fs.readFileSync('data/server.json', 'utf8')); }
                      catch (e) { return {}; } })();
const APP = process.env.GM_UI_URL || ('http://127.0.0.1:' + (_srv.port || 52665) + '/');
const DOC = 'CVPR24_Efficient Solution of Point-Line Absolute Pose.pdf';
const OUT = path.resolve('.gm-tmp/reader_tip.png');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const profile = path.join(os.tmpdir(), 'gm-edge-tip-' + Date.now());
  const child = spawn(EDGE, [
    '--headless=new', `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch (e) { /* 还没起来 */ }
  }
  if (!target) throw new Error('Edge CDP 没起来');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.text);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push((msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: APP });
  await sleep(1500);

  // 等前端就绪（state 载入、reader 脚本能按需加载）
  await evaluate(`(async () => {
    for (let i = 0; i < 120; i++) {
      if (typeof gmLoadGroup === 'function' && typeof state !== 'undefined'
          && state.sessions && state.sessions.current) return true;
      await new Promise(r => setTimeout(r, 250));
    }
    throw new Error('前端未就绪');
  })()`);

  const opened = await evaluate(`(async () => {
    await gmLoadGroup('reader');
    if (!window.Reader) throw new Error('Reader 未加载');
    await Reader.open(${JSON.stringify(DOC)});
    for (let i = 0; i < 60; i++) {
      const dots = document.querySelectorAll('.rd-anno-dot');
      if (dots.length) return { dots: dots.length, mode: document.querySelector('.rd-root').className };
      await new Promise(r => setTimeout(r, 250));
    }
    return { dots: 0, mode: document.querySelector('.rd-root').className };
  })()`);
  console.log('opened:', JSON.stringify(opened));
  if (!opened.dots) throw new Error('没有渲染出批注角标');

  const rect = await evaluate(`(() => {
    const d = document.querySelector('.rd-anno-dot');
    const r = d.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, title: d.getAttribute('title') };
  })()`);
  console.log('dot:', JSON.stringify(rect));

  // 真实鼠标移入（mouseMoved 会派发 mouseover / mouseenter）
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x - 30, y: rect.y + 40 });
  await sleep(80);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
  await sleep(300);

  const tip = await evaluate(`(() => {
    const t = document.querySelector('.rd-anno-tip');
    if (!t) return { exists: false };
    return {
      exists: true,
      hidden: t.classList.contains('hidden'),
      katex: t.querySelectorAll('.katex').length,
      bold: t.querySelectorAll('strong').length,
      code: t.querySelectorAll('code').length,
      text: t.innerText.replace(/\\s+/g, ' ').trim(),
      rect: (() => { const r = t.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), bottom: Math.round(r.bottom) }; })(),
    };
  })()`);
  console.log('tip:', JSON.stringify(tip));

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log('screenshot:', OUT);

  // 鼠标移开应立刻收起
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 400, y: 600 });
  await sleep(200);
  console.log('hidden after mouseout:',
    await evaluate(`document.querySelector('.rd-anno-tip').classList.contains('hidden')`));

  // 译页模式：覆盖层里的角标走另一条绑定路径
  await evaluate(`(() => { const b = document.querySelector('[data-mode="page"]'); if (b) b.click(); })()`);
  let pageDot = null;
  for (let i = 0; i < 40 && !pageDot; i++) {
    await sleep(300);
    pageDot = await evaluate(`(() => {
      const d = document.querySelector('.rd-tpage .rd-anno-dot');
      if (!d) return null;
      const r = d.getBoundingClientRect();
      return (r.width > 0) ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    })()`);
  }
  if (!pageDot) {
    console.log('译页角标: 未出现（该文档当前没有可用的译页覆盖层）');
  } else {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pageDot.x - 40, y: pageDot.y + 40 });
    await sleep(80);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pageDot.x, y: pageDot.y });
    await sleep(300);
    console.log('译页 tip:', await evaluate(`(() => {
      const t = document.querySelector('.rd-anno-tip');
      return t ? { hidden: t.classList.contains('hidden'), katex: t.querySelectorAll('.katex').length,
                   text: t.innerText.replace(/\\s+/g, ' ').slice(0, 60) } : null;
    })()`));
    const shot2 = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.resolve('.gm-tmp/reader_tip_page.png'), Buffer.from(shot2.data, 'base64'));
    console.log('screenshot2: .gm-tmp/reader_tip_page.png');
  }

  console.log('console errors:', errors.length ? JSON.stringify(errors) : 'none');

  await send('Browser.close').catch(() => {});
  child.kill();
  ws.close();
}

main().then(() => process.exit(0)).catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
