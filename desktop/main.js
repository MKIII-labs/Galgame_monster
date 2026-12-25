// Galgame_monster 的 Electron 窗口壳。
//
// 它只做一件事：给现有的 Web 界面套一个「没有系统标题栏」的原生窗口。
// 顶栏（应用名 + 最小化 / 最大化 / 关闭）由网页里的 #titlebar 自绘，
// 通过 preload 暴露的 window.gmWin 调用这里的 IPC。
// 业务逻辑、页面、后端服务都不在这里改动。
const { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, session, shell } = require('electron');
const { createBuiltinBrowser } = require('./builtin-browser');
const launcher = require('./launcher');
const { spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// 进程名：任务管理器的映像名由启动器生成的 Galgame_monster.exe 决定；
// 这里同步 process.title，控制台 / 调试器看到的也是项目名。
process.title = 'Galgame_monster';
// 窗口 / 任务栏 / 托盘图标：项目根目录的 app.ico（16/20/24/32/40/48/64/128/256 多尺寸帧，
// 每个尺寸都由 scripts/make_icon.py 从矢量重绘，系统直接挑合适的一帧，不做插值缩放）
const ICON = path.join(ROOT, 'app.ico');
// 气泡 / 系统通知会把图标放大：托盘帧只有 16–24px，放大后发糊。
// app-512.png 由 scripts/make_icon.py 从同一条矢量生成，专门给这两处用。
const ICON_HD = path.join(ROOT, 'app-512.png');

// 用户数据放在项目自己的 data/ 下（和 --app 时代一致，便于整体清理 / 备份）
const PROFILE_DIR = path.join(ROOT, 'data', '.electron_profile');
try {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
} catch (e) { /* 目录建不出来就让 Electron 用默认路径 */ }
app.setPath('userData', PROFILE_DIR);

// 退出诊断：窗口「自己消失」时只有这份日志能说明原因
// （渲染进程崩溃 / 页面按钮触发 / 系统关闭 / 第二个实例抢锁）。
const DLOG = path.join(ROOT, 'data', 'desktop.log');

// 窗口尺寸记忆：默认 1440×960，之后按上次关闭时的大小/位置恢复。
// 以前每次启动都回 1280×860，调好的布局重启就丢，右侧对话栏尤其显得挤。
// maximized：上次关窗时是不是最大化。没记录过（老版本文件只有宽高）按「最大化」处理，
// 因为用户从快捷方式启动时期望的是铺满，而不是一个孤零零的 1440×960 小窗。
const WIN_STATE = path.join(PROFILE_DIR, 'window-state.json');
const DEFAULT_BOUNDS = { width: 1440, height: 960 };
// 宽高同时达到工作区 92% 以上时，不再当作正常“还原尺寸”（多半是最大化尺寸被误存成了 normal bounds）
const MAX_NORMAL_RATIO = 0.92;
// 当前窗口的整体缩放默认值：-0.5 ≈ 91%。只在没有手动缩放记录时应用，
// 用户用 Ctrl+± 调过以后以 Electron 自己保存的 per-host zoom 为准。
const DEFAULT_UI_ZOOM = -0.5;

function configUiZoom() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'config.json'), 'utf8'));
    const v = Number(cfg.ui_zoom_level);
    if (Number.isFinite(v)) return Math.max(-3, Math.min(4, v));
  } catch (e) { /* 首次启动还没有配置文件 */ }
  return DEFAULT_UI_ZOOM;
}

function workAreaFor(bounds) {
  try {
    const { screen } = require('electron');
    return screen.getDisplayMatching({
      x: Math.round(bounds.x || 0), y: Math.round(bounds.y || 0),
      width: Math.max(1, Math.round(bounds.width || 1)), height: Math.max(1, Math.round(bounds.height || 1)),
    }).workArea;
  } catch (e) {
    return null;
  }
}
/** 接近/超过工作区的“还原尺寸”视为异常（通常是最大化 bounds 被误存），返回默认居中尺寸。 */
function normalizeNormalBounds(bounds) {
  const area = workAreaFor(bounds);
  if (!area) return null;
  const w = Number(bounds.width) || 0;
  const h = Number(bounds.height) || 0;
  const tooBig = w > area.width || h > area.height;
  const nearMax = w >= area.width * MAX_NORMAL_RATIO && h >= area.height * MAX_NORMAL_RATIO;
  if (!tooBig && !nearMax) return null;
  const width = Math.max(1024, Math.min(DEFAULT_BOUNDS.width, Math.round(area.width * 0.9)));
  const height = Math.max(640, Math.min(DEFAULT_BOUNDS.height, Math.round(area.height * 0.9)));
  return {
    x: area.x + Math.max(0, Math.round((area.width - width) / 2)),
    y: area.y + Math.max(0, Math.round((area.height - height) / 2)),
    width,
    height,
  };
}
/** 窗口是否“真的”最大化：Electron 状态可能和 Windows 原生窗口不同步，再核对是否铺满工作区。 */
function isWindowTrulyMaximized(w) {
  if (!w || w.isDestroyed() || !w.isMaximized()) return false;
  try {
    const b = w.getBounds();
    const area = workAreaFor(b);
    if (!area) return true;
    return b.x <= area.x + 2 && b.y <= area.y + 2
      && b.x + b.width >= area.x + area.width - 2
      && b.y + b.height >= area.y + area.height - 2;
  } catch (e) {
    return w.isMaximized();
  }
}
function loadWindowState() {
  try {
    const b = JSON.parse(fs.readFileSync(WIN_STATE, 'utf8'));
    if (!b || !(b.width > 0) || !(b.height > 0)) return null;
    const out = { width: Math.round(b.width), height: Math.round(b.height) };
    if (Number.isFinite(b.x) && Number.isFinite(b.y)) {
      // 拔掉外接屏后记录的位置可能已经在屏幕外：这时只保留尺寸，让系统重新居中
      const area = workAreaFor({ x: b.x, y: b.y, width: out.width, height: out.height });
      const onScreen = area && b.x < area.x + area.width - 120 && b.x + out.width > area.x + 120
        && b.y < area.y + area.height - 80 && b.y + out.height > area.y + 40;
      if (onScreen) { out.x = Math.round(b.x); out.y = Math.round(b.y); }
    }
    out.maximized = b.maximized !== false;    // 老文件没有这个字段 → 最大化
    const fixed = normalizeNormalBounds(out);
    if (fixed) {
      delete out.x; delete out.y;
      Object.assign(out, fixed);
    }
    return out;
  } catch (e) {
    return null;                    // 没有记录或文件损坏：用默认尺寸
  }
}

function saveBounds() {
  try {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    const raw = (win.getNormalBounds && win.getNormalBounds()) || win.getBounds();
    const b = {
      x: Math.round(raw.x), y: Math.round(raw.y),
      width: Math.round(raw.width), height: Math.round(raw.height),
      maximized: win.isMaximized(),          // 下次启动照这个状态还原
    };
    const fixed = normalizeNormalBounds(b);
    if (fixed) Object.assign(b, fixed);      // 不把最大化尺寸当成恢复尺寸存下来
    fs.writeFileSync(WIN_STATE, JSON.stringify(b));
  } catch (e) {
    /* 记不住尺寸不影响使用 */
  }
}

function dlog(msg) {
  try {
    fs.appendFileSync(DLOG, '[' + new Date().toISOString() + '] ' + msg + '\n');
  } catch (e) { /* 日志失败不影响窗口 */ }
}

// 任务栏图标 / 系统通知身份（Windows 10/11）不走 BrowserWindow.icon，而是按这个
// AppUserModelID 去找「同 ID 的快捷方式」并取它的名称与图标。
// 本进程会写开始菜单快捷方式 / HKCU 注册 / data/aumid.txt；GM_AUMID 可临时覆盖（调试用）。
const AUMID = (process.env.GM_AUMID || launcher.readAumidFile() || 'GalgameMonster.Desktop').trim();
app.setAppUserModelId(AUMID);
// 窗口 / 菜单 / 通知里显示的应用名（不含 .exe）
app.setName('Galgame_monster');

// 界面地址：launcher.start() 拉起后端后填入。
let APP_URL = '';

let win = null;
let tray = null;          // 托盘图标：存在时关窗 = 最小化到托盘
let quitting = false;     // 托盘「退出」/ 系统退出：允许窗口真正关闭
let quitPreparing = false;    // 正在确认 / 落盘，防止重复弹窗
let quitPrepared = false;     // 已完成确认与断点落盘，允许真正退出
let hiddenNotified = false;
let rendererRecovered = 0;    // 界面崩溃后自动重载过一次就不再自动重试，避免死循环
let unresponsivePrompt = false;

// 内置浏览器：WebContentsView + 本地 CDP 桥（见 desktop/builtin-browser.js）。
const builtinBrowser = createBuiltinBrowser({
  getWindow: () => win,
  dataDir: path.join(ROOT, 'data'),
  log: dlog,
});

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  // 隐藏/恢复后 Electron 可能仍记着最大化，但原生窗口没铺满：补一次最大化
  if (win.isMaximized() && !isWindowTrulyMaximized(win)) win.maximize();
  win.focus();
}

function createTray() {
  try {
    tray = new Tray(ICON);
    tray.setToolTip('Galgame Monster');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开主窗口', click: showWindow },
      { type: 'separator' },
      { label: '退出 Galgame Monster', click: () => { app.quit(); } },
    ]));
    tray.on('click', showWindow);
    tray.on('double-click', showWindow);
    dlog('tray ready');
  } catch (e) {
    tray = null;          // 托盘不可用：保持「关窗即退出」的旧行为
    dlog('tray failed: ' + (e && e.message));
  }
}

/**
 * Windows 应用身份：
 * 把 AUMID 注册到 HKCU（通知中心显示应用名/图标）、写同 AUMID 的开始菜单快捷方式、
 * 记录 data/aumid.txt（计划任务 notify.ps1 在应用关闭后沿用同一通知身份）。
 */
function ensureIdentity() {
  if (process.platform === 'win32') {
    try {
      const key = `HKCU\\Software\\Classes\\AppUserModelId\\${AUMID}`;
      const reg = (args) => spawnSync('reg', args, { windowsHide: true, timeout: 5000, stdio: 'ignore' });
      reg(['add', key, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', 'Galgame_monster', '/f']);
      if (fs.existsSync(ICON)) reg(['add', key, '/v', 'IconUri', '/t', 'REG_SZ', '/d', ICON, '/f']);
    } catch (e) {
      dlog('aumid registry failed: ' + (e && e.message));
    }
    try {
      const startLnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows',
        'Start Menu', 'Programs', 'Galgame_monster.lnk');
      const ok = shell.writeShortcutLink(startLnk, 'replace', {
        target: process.execPath,
        args: `"${path.join(__dirname, 'main.js')}"`,
        cwd: ROOT,
        icon: ICON,
        iconIndex: 0,
        description: 'Galgame_monster',
        appUserModelId: AUMID,
      });
      if (!ok) dlog('start menu shortcut write failed');
    } catch (e) {
      dlog('start menu shortcut failed: ' + (e && e.message));
    }
  }
  try { launcher.writeAumidFile(AUMID); } catch (e) { /* 写不了就用兜底身份 */ }
}

/** 旧实例还在跑但代码已更新：提示用户先关掉旧窗口。 */
function warnIfCodeUpdated() {
  try {
    const st = launcher.readState();
    const old = Number((st && st.code_stamp) || 0);
    const cur = launcher.codeStamp();
    if (old && cur > old + 0.5) {
      dlog(`code updated (${cur} > ${old})`);
      dialog.showMessageBox({
        type: 'info',
        title: 'Galgame_monster',
        message: '检测到代码已更新，但旧实例仍在运行。',
        detail: '请先关闭旧的应用窗口，再重新启动，否则新功能不会生效。',
        buttons: ['知道了'],
      }).catch(() => {});
      return true;
    }
  } catch (e) { /* 读取失败不阻断 */ }
  return false;
}

// 同一个窗口壳只允许一个实例：第二次启动只把已有窗口提到前面
if (!app.requestSingleInstanceLock()) {
  dlog('single-instance lock busy; quitting');
  app.quit();
} else {
  app.on('second-instance', (_e, commandLine) => {
    dlog('second-instance');
    const openPath = launcher.parseOpenArg(commandLine || []);
    if (openPath) launcher.setOpenRequest(openPath);
    if (!warnIfCodeUpdated()) showWindow();
  });
  app.on('window-all-closed', () => {
    dlog('window-all-closed');
    if (!tray) app.quit();          // 没有托盘才在关窗时退出
  });
  app.on('before-quit', (event) => {
    if (quitPrepared) {
      quitting = true;
      dlog('before-quit');
      return;
    }
    // 退出前先确认 / 落盘：有会话正在生成时提示用户，并让后端把当前进度写一份检查点再停进程
    event.preventDefault();
    if (quitPreparing) return;
    quitPreparing = true;
    dlog('before-quit: preparing');
    (async () => {
      try {
        const active = await launcher.activeStreamCount();
        if (active > 0) {
          try {
            if (win && !win.isDestroyed() && !win.isVisible()) showWindow();
          } catch (e) { /* 显示窗口失败不阻塞确认 */ }
          const opts = {
            type: 'warning',
            buttons: ['取消', '退出并保存断点'],
            defaultId: 0,
            cancelId: 0,
            title: 'Galgame Monster',
            message: `有 ${active} 个会话正在生成`,
            detail: '退出会中断生成；已生成的内容会保存到断点，下次打开可点「继续任务」接着做。点「取消」返回应用，生成会继续。',
          };
          const r = win && !win.isDestroyed() && win.isVisible()
            ? await dialog.showMessageBox(win, opts)
            : await dialog.showMessageBox(opts);
          if (r.response !== 1) {
            quitPreparing = false;
            dlog('before-quit: cancelled (active=' + active + ')');
            return;
          }
        }
        const saved = await launcher.prepareExit();
        dlog('before-quit: prepare-exit ' + (saved ? 'ok' : 'unavailable'));
      } catch (e) {
        dlog('before-quit: prepare failed ' + (e && e.message));
      }
      quitPreparing = false;
      quitPrepared = true;
      app.quit();
    })();
  });
  app.on('will-quit', () => {
    // 窗口/托盘退出 = 立即停掉后端（TS 后端 + 网关）；同步停止，避免进程退出时留孤儿
    try { launcher.stop(); } catch (e) { dlog('launcher stop failed: ' + (e && e.message)); }
    try { builtinBrowser.stop(); } catch (e) { /* 视图已随窗口销毁 */ }
    if (tray) { try { tray.destroy(); } catch (e) { /* 已销毁 */ } tray = null; }
  });
  app.on('child-process-gone', (_e, d) => {
    dlog('child-process-gone ' + JSON.stringify(d || {}));
  });

  app.whenReady().then(async () => {
    // 本进程即启动器：先拉起 TS 后端 + 网关，再开窗
    ensureIdentity();
    launcher.setOpenRequest(launcher.parseOpenArg(process.argv.slice(1)));
    let res;
    try {
      res = await launcher.start({
        onFatal: (msg) => {
          dlog('backend fatal: ' + msg);
          dialog.showErrorBox('Galgame_monster', msg);
          app.quit();
        },
        onRestarted: (port) => {
          const nextUrl = `http://127.0.0.1:${port}/`;
          if (nextUrl === APP_URL) return;
          APP_URL = nextUrl;
          if (win && !win.isDestroyed()) {
            try { win.loadURL(APP_URL); } catch (e) { /* 页面重载失败时保留当前窗口 */ }
          }
        },
      });
    } catch (e) {
      res = { ok: false, message: '启动 Electron 启动器失败：' + (e && e.message) };
    }
    if (!res || !res.ok) {
      const msg = (res && res.message) || '启动失败';
      dlog('launcher start failed: ' + msg);
      dialog.showErrorBox('Galgame_monster', msg);
      app.quit();
      return;
    }
    APP_URL = res.url;
    dlog('launcher backend ready ' + APP_URL);
    Menu.setApplicationMenu(null);
    // 排查「切换 / 毛玻璃卡顿」时先看这一行：gpu_compositing 是否 enabled
    // （软件渲染下 View Transition 和 backdrop-filter 都会明显变慢）
    try { dlog('gpu ' + JSON.stringify(app.getGPUFeatureStatus())); } catch (e) { /* 旧版 Electron 无此 API */ }
    setupPermissions();
    createWindow();
    createTray();
    builtinBrowser.registerIpc();
    builtinBrowser.start();
  });
}

/** 权限白名单：只放行本应用真正用到的权限（麦克风 / 通知 / 剪贴板），并校验请求来源。 */
function isTrustedAppOrigin(origin) {
  try {
    const u = new URL(String(origin || ''));
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:') return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  } catch (e) { /* 非法来源 */ }
  return false;
}
function installPermissionHandlers(ses, allow, opts) {
  if (!ses) return;
  const originAllowed = (wc, origin) => {
    let org = String(origin || '');
    if (!org) {
      try { org = String((wc && wc.getURL && wc.getURL()) || ''); } catch (e) { org = ''; }
    }
    if (opts && opts.trustedOnly && !isTrustedAppOrigin(org)) return false;
    if (opts && opts.originFilter && !opts.originFilter(org)) return false;
    return true;
  };
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    const org = (details && (details.requestingUrl || details.securityOrigin)) || '';
    cb(allow.has(permission) && originAllowed(wc, org));
  });
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    return allow.has(permission) && originAllowed(wc, requestingOrigin);
  });
}
function setupPermissions() {
  // 主应用（defaultSession）：麦克风（语音输入）、通知、剪贴板；仅限本机 / https 来源
  const ALLOW = new Set(['media', 'notifications', 'clipboard-read',
                         'clipboard-sanitized-write', 'fullscreen']);
  const appSes = session.defaultSession;
  installPermissionHandlers(appSes, ALLOW, { trustedOnly: true });
  // 内置浏览器独立分区（persist:gm-browser）：外部站点默认拒绝敏感权限，只保留全屏
  try {
    const browserSes = session.fromPartition('persist:gm-browser');
    const BROWSER_ALLOW = new Set(['fullscreen']);
    installPermissionHandlers(browserSes, BROWSER_ALLOW, {
      trustedOnly: false,
      originFilter: (org) => {
        try { const u = new URL(org); return u.protocol === 'https:' || u.protocol === 'http:'; } catch (e) { return false; }
      },
    });
  } catch (e) { /* 分区尚未创建时，首次使用会自动创建；此处失败不阻塞启动 */ }

  // 导出文件（.md / .json / .png）时弹保存框，和浏览器里的体验一致
  appSes.on('will-download', (_e, item) => {
    try {
      item.setSaveDialogOptions({
        title: '保存文件',
        defaultPath: path.join(app.getPath('downloads'), item.getFilename()),
      });
    } catch (e) { /* 打不开保存框就让 Electron 走默认路径 */ }
  });
}

function createWindow() {
  const opts = {
    width: DEFAULT_BOUNDS.width,
    height: DEFAULT_BOUNDS.height,
    minWidth: 1024,
    minHeight: 640,
    icon: ICON,
    frame: false,              // 无系统标题栏：由页面里的 #titlebar 顶上
    show: false,               // ready-to-show 再显示，避免白屏闪一下
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 被遮挡 / 最小化时别把定时器降频，否则流式输出看起来会「停住」
      // （等价于原本 Edge 的 --disable-background-timer-throttling 那一组参数）
      backgroundThrottling: false,
      spellcheck: false,
    },
  };
  const state = loadWindowState();
  if (state) {
    // maximized 不是 BrowserWindow 的选项，单独取出来；宽高是「还原后」的尺寸
    const { maximized, ...bounds } = state;
    Object.assign(opts, bounds);
  }
  win = new BrowserWindow(opts);
  dlog('window state ' + JSON.stringify(state || DEFAULT_BOUNDS));

  win.loadURL(APP_URL);
  win.once('ready-to-show', () => {
    // 先 show 再 maximize：隐藏状态下先 maximize 在部分 Windows/Electron 组合里
    // 只会改 Electron 的“已最大化”标志，原生窗口仍停在接近全屏的普通尺寸。
    win.show();
    if (!state || state.maximized) {
      win.maximize();
      setTimeout(() => {
        if (!win || win.isDestroyed() || !state || !state.maximized) return;
        if (isWindowTrulyMaximized(win)) return;
        dlog('startup maximize retry ' + JSON.stringify({
          isMaximized: win.isMaximized(), bounds: win.getBounds(),
        }));
        win.maximize();
      }, 80);
    }
  });
  // Windows 关机 / 注销：系统可能直接结束进程，来不及走 before-quit 的异步确认框；
  // 同步发一次 prepare-exit（最多阻塞约 1.6s），尽量保住流式检查点与缓存。
  win.on('query-session-end', () => {
    dlog('query-session-end');
  });
  win.on('session-end', () => {
    quitting = true;
    quitPrepared = true;
    dlog('session-end: flushing checkpoint');
    try {
      const ok = launcher.prepareExitSync(1600);
      dlog('session-end: prepare-exit-sync ' + (ok ? 'ok' : 'failed'));
    } catch (e) {
      dlog('session-end: prepare failed ' + (e && e.message));
    }
  });
  win.on('close', (e) => {
    saveBounds();
    if (tray && !quitting) {
      // 关窗 = 最小化到托盘；后端继续跑（提醒 / 定时任务不受影响）
      e.preventDefault();
      win.hide();
      if (!hiddenNotified) {
        hiddenNotified = true;
        try {
          tray.displayBalloon({
            icon: ICON_HD,
            iconType: 'custom',
            title: 'Galgame Monster 仍在运行',
            content: '已最小化到托盘；右键托盘图标可选「退出」。',
          });
        } catch (err) { /* 不支持气泡就只隐藏窗口 */ }
      }
      dlog('window hidden to tray');
      return;
    }
    dlog('window close');
  });
  win.on('closed', () => { dlog('window closed'); win = null; });
  win.webContents.on('render-process-gone', async (_e, d) => {
    const reason = String((d && d.reason) || 'unknown');
    dlog('render-process-gone ' + JSON.stringify(d || {}));
    if (quitting || !win || win.isDestroyed() || reason === 'clean-exit') return;
    if (rendererRecovered >= 1) {
      try {
        await dialog.showMessageBox(win, {
          type: 'error',
          title: '界面连续崩溃',
          message: '界面进程再次崩溃，建议退出后重新启动。',
          detail: `原因：${reason}`,
          buttons: ['退出'],
          defaultId: 0,
        });
      } catch (e) { /* 弹窗失败也要退出，避免留下无界面进程 */ }
      app.quit();
      return;
    }
    rendererRecovered += 1;
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'error',
        title: '界面已崩溃',
        message: '界面进程意外退出。可以重新加载界面，已保存的数据不受影响。',
        detail: `原因：${reason}`,
        buttons: ['重新加载', '退出'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0 && win && !win.isDestroyed()) {
        try { win.webContents.reload(); } catch (e) { win.loadURL(APP_URL); }
      } else {
        app.quit();
      }
    } catch (e) {
      dlog('crash dialog failed: ' + e.message);
    }
  });
  win.webContents.on('will-prevent-unload', (event) => {
    // 页面 beforeunload（IDE 未保存文件）会走到这里：Electron 默认不弹框，
    // 必须由主进程给明确选择，否则表现为「点了关闭没反应」。
    if (!win || win.isDestroyed()) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      title: '有未保存的改动',
      message: 'IDE 里还有未保存的文件，关闭窗口会丢失这些修改。',
      buttons: ['留在应用', '放弃并关闭'],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 1) event.preventDefault();   // 允许卸载
  });
  win.on('unresponsive', () => {
    dlog('window unresponsive');
    if (quitting || unresponsivePrompt || !win || win.isDestroyed()) return;
    unresponsivePrompt = true;
    dialog.showMessageBox(win, {
      type: 'warning',
      title: '界面无响应',
      message: '界面暂时没有响应，可以继续等待或重新加载。',
      buttons: ['继续等待', '重新加载'],
      defaultId: 0,
      cancelId: 0,
    }).then(({ response }) => {
      unresponsivePrompt = false;
      if (response === 1 && win && !win.isDestroyed()) {
        try { win.webContents.reload(); } catch (e) { /* ignore */ }
      }
    }).catch(() => { unresponsivePrompt = false; });
  });
  win.on('responsive', () => dlog('window responsive'));

  // 顶栏图标要跟着最大化状态切换（最大化 → 显示「还原」）
  const pushMax = (v) => {
    if (win) win.webContents.send('win:maximized', !!v);
  };
  win.on('maximize', () => pushMax(true));
  win.on('unmaximize', () => pushMax(false));
  win.on('show', () => pushMax(isWindowTrulyMaximized(win)));
  // 启动即最大化时，maximize 事件可能早于页面绑定监听（消息会丢），
  // 首帧加载完再补推一次当前状态，保证顶栏图标和窗口一致。
  win.webContents.on('did-finish-load', () => {
    pushMax(isWindowTrulyMaximized(win));
    // 稳定运行一分钟后允许下一次崩溃再自动重载一次
    setTimeout(() => { rendererRecovered = 0; }, 60_000);
    // 整体缩放的默认值：只在没有手动缩放记录（0 = 100%）时应用。
    // 用户用 Ctrl+± 调过以后，Electron 会把 per-host zoom 存进 profile，这里不再覆盖。
    try {
      if (!win.webContents.getZoomLevel()) win.webContents.setZoomLevel(configUiZoom());
    } catch (e) { /* 旧版 Electron 没有该 API 时忽略 */ }
  });

  // 系统全屏状态回推：用户按系统快捷键 / 阅读器点 ⤢ 都走这里同步 UI
  const pushFull = (v) => {
    if (win) win.webContents.send('win:fullscreen', !!v);
  };
  win.on('enter-full-screen', () => pushFull(true));
  win.on('leave-full-screen', () => pushFull(false));

  // 外链交给系统浏览器；页面内 window.open 的 blob:/data:（图片预览）仍开在应用里
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 960, height: 720,
        icon: ICON,
        autoHideMenuBar: true,
        webPreferences: { contextIsolation: true, nodeIntegration: false },
      },
    };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(APP_URL)) return;
    e.preventDefault();
    // 只把普通网页交给系统浏览器；file: / ms-settings: 等其它 scheme 一律不转交，
    // 避免模型输出里的链接被点一下就触发系统级动作。
    if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url);
  });

  bindKeys(win.webContents);
}

/** 刷新 / 开发者工具 / 缩放：浏览器里用惯的快捷键别丢 */
function bindKeys(wc) {
  const setZoom = (z) => {
    const v = Math.max(-3, Math.min(4, z));
    wc.setZoomLevel(v);
  };
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const k = String(input.key || '').toLowerCase();
    const ctrl = input.control || input.meta;
    if (k === 'f5' || (ctrl && k === 'r')) {
      event.preventDefault();
      wc.reloadIgnoringCache();
    } else if (k === 'f12') {
      // 只保留 F12 开 DevTools；Ctrl+Shift+I 留给页面（深度具体化快捷键）
      event.preventDefault();
      wc.toggleDevTools();
    } else if (ctrl && !input.alt && !input.shift && (k === '=' || k === '+')) {
      event.preventDefault();
      setZoom(wc.getZoomLevel() + 0.5);
    } else if (ctrl && !input.alt && !input.shift && k === '-') {
      event.preventDefault();
      setZoom(wc.getZoomLevel() - 0.5);
    } else if (ctrl && !input.alt && !input.shift && k === '0') {
      event.preventDefault();
      setZoom(0);
    }
  });
  // Ctrl+滚轮不再统一缩放整个页面：页面里的缩放逻辑按鼠标位置分别缩编辑器 / 对话。
  // 其它区域仍可用 Ctrl+= / Ctrl+- / Ctrl+0 调整整页缩放。
}

// 顶栏按钮（页面 → 壳）
ipcMain.on('win:minimize', () => { if (win) win.minimize(); });
ipcMain.handle('win:is-maximized', () => !!(win && isWindowTrulyMaximized(win)));
ipcMain.on('win:set-fullscreen', (_e, v) => {
  try {
    if (win) win.setFullScreen(!!v);
  } catch (e) {
    dlog('fullscreen failed: ' + (e && e.message));
  }
});
ipcMain.on('win:toggle-maximize', () => {
  if (!win) return;
  const stated = win.isMaximized();
  const real = isWindowTrulyMaximized(win);
  if (real) { win.unmaximize(); return; }
  if (stated && !real) {
    // 标志说已最大化但原生窗口没铺满：先清掉伪最大化状态再最大化，保证点一次就生效
    dlog('toggle maximize desync ' + JSON.stringify({ bounds: win.getBounds() }));
    win.unmaximize();
    setTimeout(() => {
      if (win && !win.isDestroyed() && !isWindowTrulyMaximized(win)) win.maximize();
    }, 30);
    return;
  }
  win.maximize();
});
ipcMain.on('win:close', () => { dlog('ipc win:close'); if (win) win.close(); });

/** 把窗口提到前台：最小化就还原、隐藏就显示，再聚焦 */
function focusWindow() {
  if (!win) return;
  try {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    if (win.isMaximized() && !isWindowTrulyMaximized(win)) win.maximize();
    win.focus();
  } catch (e) { /* 窗口已销毁时忽略 */ }
}

ipcMain.on('win:focus', () => focusWindow());

// 系统通知由主进程创建：Windows 上渲染进程的 HTML5 Notification 点击事件
// 在部分版本里收不到，点完就等于没反应；主进程的 Notification 有稳定的
// 'click' 事件，能先还原窗口，再通知页面切到对应会话 / 任务。
const liveNotifs = new Set();
ipcMain.on('notify:show', (_e, payload) => {
  const p = payload || {};
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: String(p.title || 'Galgame Monster'),
      body: String(p.body || ''),
      // 用 512px 的矢量导出图，避免 Windows 把低分辨率帧放大后发糊
      icon: ICON_HD,
      // 提示音由渲染进程按类型（完成 / 待回答 / 提醒）现场合成播放；
      // 这里必须静音，否则 Windows 会再加一声系统通知音，听起来就是两声。
      silent: true,
      // Windows 只支持「默认（约 5 秒）」和「不自动消失」；选后者，
      // 免得任务跑完时人不在屏幕前、回来通知已经没了。
      timeoutType: 'never',
    });
    liveNotifs.add(n);
    n.on('close', () => liveNotifs.delete(n));
    let fired = false;                 // 同一条通知只处理一次 click（避免重复 IPC）
    n.on('click', () => {
      if (fired) return;
      fired = true;
      dlog('notify click ' + String(p.id || ''));
      focusWindow();
      try { if (win) win.webContents.send('notify:click', { id: p.id || '', target: p.target || null }); } catch (e) { /* 页面不在也先把窗口拉起来 */ }
      liveNotifs.delete(n);
    });
    dlog('notify show ' + String(p.id || '') + ' target=' +
         JSON.stringify(p.target || null));   // 用来核对 show / click 是否成对
    n.show();
  } catch (e) {
    dlog('notify failed: ' + (e && e.message));
  }
});

// 从 IDE 文件树拖出真实文件 / 目录到系统（桌面 / 资源管理器 / 其他应用）。
// 页面在 dragstart 里先 preventDefault，再发这条 IPC：此时系统级拖拽会话还没结束，
// 主进程调用 webContents.startDrag 把「磁盘上的这个条目」交给系统，
// 目标应用拿到的就是文件本体（Windows 上是 CF_HDROP），而不是一串路径文字。
ipcMain.on('file:start-drag', (_e, payload) => {
  const p = payload || {};
  const target = String(p.file || '');
  if (!win || !target) return;
  let st = null;
  try { st = fs.statSync(target); } catch (e) {
    dlog('start-drag skipped (missing): ' + target);
    return;
  }
  try {
    // icon 在 Windows 上必须是 .ico；app.ico 是多尺寸帧，系统会挑合适的一帧
    win.webContents.startDrag({ file: target, icon: ICON });
    dlog('start-drag ' + (st.isDirectory() ? 'dir ' : 'file ') + target);
  } catch (e) {
    dlog('start-drag failed: ' + (e && e.message));
  }
});

// 导出文件：主进程弹保存框，并把 HTTP 响应直接流式写盘。
// 之前是页面 fetch 成 blob 再 <a download>：500MB 的备份要在渲染进程内存里多存
// 一份，打包 + 传输期间页面没有任何反馈，看起来就像「点了没反应」。
// 地址只允许指向本应用（APP_URL 同源），避免页面把导出请求引到外部。
ipcMain.handle('file:save-url', async (_e, payload) => {
  const p = payload || {};
  const url = String(p.url || '');
  let target = null;
  try {
    target = new URL(url);
  } catch (e) {
    return { ok: false, error: '地址不合法' };
  }
  let base = '';
  try { base = APP_URL ? new URL(APP_URL).origin : ''; } catch (e) { base = ''; }
  if (!/^https?:$/i.test(target.protocol) || (base && target.origin !== base)) {
    return { ok: false, error: '不允许导出到外部地址' };
  }
  const opts = {
    title: String(p.title || '保存文件'),
    defaultPath: path.join(app.getPath('downloads'), String(p.name || 'download.bin')),
  };
  let picked;
  try {
    picked = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  } catch (e) {
    return { ok: false, error: (e && e.message) || '无法打开保存框' };
  }
  if (!picked || picked.canceled || !picked.filePath) return { ok: false, canceled: true };

  return await new Promise((resolve) => {
    let finished = false;
    const done = (v) => { if (!finished) { finished = true; resolve(v); } };
    const mod = target.protocol === 'https:' ? https : http;
    try {
      const req = mod.request(target, {
        method: String(p.method || 'POST').toUpperCase(),
        headers: (p.headers && typeof p.headers === 'object') ? p.headers : {},
      }, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let text = '';
          res.on('data', (c) => { if (text.length < 400) text += c.toString('utf8'); });
          res.on('end', () => done({
            ok: false, error: 'HTTP ' + res.statusCode + (text ? '：' + text : ''),
          }));
          return;
        }
        const total = Number(res.headers['content-length']) || 0;
        const out = fs.createWriteStream(picked.filePath);
        let bytes = 0;
        let lastSent = 0;
        res.on('data', (c) => {
          bytes += c.length;
          const now = Date.now();
          if (now - lastSent > 250) {          // 大文件别把 IPC 刷爆
            lastSent = now;
            try {
              if (win) win.webContents.send('file:save-progress', { bytes, total });
            } catch (e) { /* 窗口已关闭 */ }
          }
        });
        res.on('error', (err) => {
          try { out.destroy(); } catch (e) { /* ignore */ }
          done({ ok: false, error: err.message });
        });
        out.on('error', (err) => {
          try { req.destroy(); } catch (e) { /* ignore */ }
          done({ ok: false, error: err.message });
        });
        out.on('finish', () => out.close(() => done({ ok: true, path: picked.filePath, bytes })));
        res.pipe(out);
      });
      req.on('error', (err) => done({ ok: false, error: err.message }));
      req.end();
    } catch (e) {
      done({ ok: false, error: (e && e.message) || '导出失败' });
    }
  });
});

// 阅读器「译文 PDF」已改为服务端重排（app/reader_export.py），通过 file:save-url
// 直接下载矢量 PDF；这里不再需要「HTML → printToPDF」的隐藏窗口通路。
