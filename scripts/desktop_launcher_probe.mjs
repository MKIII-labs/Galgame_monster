// 验证 launcher 的优雅退出 API 客户端（真实 TS + 网关，独立临时数据目录，不碰真实 data/）。
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(tmpdir(), 'gm-launcher-'));
const dataDir = path.join(tmp, 'data');
mkdirSync(dataDir, { recursive: true });
process.env.GM_DATA_DIR = dataDir;
const require = createRequire(import.meta.url);
const launcher = require(path.join(ROOT, 'desktop', 'launcher.js'));
const failures = [];
const check = (n, c, d = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (d ? ' | ' + d : '')); if (!c) failures.push(n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const res = await launcher.start({});
  check('launcher.start', res && res.ok === true, JSON.stringify(res));
  const count = await launcher.activeStreamCount();
  check('activeStreamCount=0', count === 0, String(count));
  const prepared = await launcher.prepareExit();
  check('prepareExit=true（网关鉴权 + 新路由）', prepared === true, String(prepared));
  const syncPrepared = launcher.prepareExitSync(1600);
  check('prepareExitSync=true（关机 / session-end 同步兜底）', syncPrepared === true, String(syncPrepared));
  const active = await launcher.apiRequest('/api/system/active', 'GET', 800);
  check('apiRequest active 返回 count', active && active.count === 0, JSON.stringify(active));
} catch (e) {
  console.error('ERR', e);
  failures.push('exception');
} finally {
  try { launcher.stop(); } catch { /* ignore */ }
  await sleep(150);
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
  console.log(failures.length ? 'LAUNCHER PROBE FAILED: ' + JSON.stringify(failures) : 'LAUNCHER PROBE PASSED');
  process.exit(failures.length ? 1 : 0);
}
