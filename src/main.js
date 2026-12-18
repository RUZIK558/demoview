'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { fork, spawn, execFile } = require('child_process');

const APP_NAME = 'DemoView';
const CACHE_VERSION = 1;

app.setName('DemoView');
if (process.platform === 'win32') app.setAppUserModelId('com.demoview.cs2');
nativeTheme.themeSource = 'dark';

const isSmoke = process.argv.includes('--smoke-test');
const smokeDemoArg = (() => {
  const i = process.argv.indexOf('--smoke-test');
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return null;
})();
const startupFileArg = process.argv.slice(1).find(a => /\.dem$/i.test(a) && !a.startsWith('--')) || null;

let mainWindow = null;
let activeWorker = null;

function userDataPath(...parts) {
  return path.join(app.getPath('userData'), ...parts);
}

function gzipAsync(buf, level) {
  return new Promise((resolve, reject) => zlib.gzip(buf, { level: level || 1 }, (err, out) => err ? reject(err) : resolve(out)));
}
function gunzipAsync(buf) {
  return new Promise((resolve, reject) => zlib.gunzip(buf, (err, out) => err ? reject(err) : resolve(out)));
}

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJsonSafe(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 1), 'utf8');
  } catch (e) { /* ignore */ }
}

function cacheKey(demoPath) {
  const st = fs.statSync(demoPath);
  const h = crypto.createHash('sha1');
  h.update(path.resolve(demoPath).toLowerCase() + '|' + st.size + '|' + Math.round(st.mtimeMs) + '|' + CACHE_VERSION);
  return h.digest('hex');
}

function ensureCacheDir() {
  const dir = userDataPath('demo-cache');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runWorker(mode, demoPath, onProgress) {
  return new Promise((resolve, reject) => {
    if (activeWorker) {
      try { activeWorker.cancelled = true; activeWorker.kill(); } catch (e) { /* ignore */ }
      activeWorker = null;
    }
    const workerPath = path.join(__dirname, 'worker-parse.js');
    let child;
    try {
      child = fork(workerPath, [mode, demoPath], {
        execPath: process.execPath,
        env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
    } catch (err) {
      return reject(err);
    }
    activeWorker = child;
    let settled = false;
    let stderr = '';
    const watchdog = setTimeout(() => {
      try { child.cancelled = true; child.kill(); } catch (e) { /* ignore */ }
      finish(reject, new Error('Разбор демо занял слишком много времени — процесс остановлен'));
    }, 240000);
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (activeWorker === child) activeWorker = null;
      fn(arg);
    };
    child.stderr && child.stderr.on('data', d => {
      stderr += d.toString();
      if (stderr.length > 6000) stderr = stderr.slice(-6000);
    });
    child.on('message', msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'progress') {
        if (onProgress) onProgress(msg);
      } else if (msg.type === 'result') {
        finish(resolve, msg.data);
      } else if (msg.type === 'error') {
        finish(reject, new Error(msg.message || 'Ошибка парсера'));
      }
    });
    child.on('error', err => {
      finish(reject, err);
    });
    child.on('exit', code => {
      if (settled) return;
      if (child.cancelled) finish(reject, new Error('CANCELLED'));
      else finish(reject, new Error('Парсер завершился с кодом ' + code + (stderr ? ': ' + stderr.trim().split('\n').slice(-2).join(' ') : '')));
    });
  });
}

async function loadBase(demoPath) {
  const key = cacheKey(demoPath);
  const cacheDir = ensureCacheDir();
  const file = path.join(cacheDir, key + '.base.json.gz');
  if (fs.existsSync(file)) {
    try {
      const raw = await gunzipAsync(fs.readFileSync(file));
      return { data: JSON.parse(raw.toString('utf8')), cached: true };
    } catch (e) { /* rewrite cache below */ }
  }
  const data = await runWorker('base', demoPath, msg => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('parse:progress', { mode: 'base', stage: msg.stage, pct: msg.pct, label: msg.label });
  });
  try {
    const gz = await gzipAsync(Buffer.from(JSON.stringify(data), 'utf8'), 1);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, gz);
    fs.renameSync(tmp, file);
  } catch (e) { /* cache is optional */ }
  addRecent(demoPath, data);
  return { data, cached: false };
}

async function loadGrenades(demoPath) {
  const key = cacheKey(demoPath);
  const cacheDir = ensureCacheDir();
  const file = path.join(cacheDir, key + '.gren.json.gz');
  if (fs.existsSync(file)) {
    try {
      const raw = await gunzipAsync(fs.readFileSync(file));
      return { data: JSON.parse(raw.toString('utf8')), cached: true };
    } catch (e) { /* ignore */ }
  }
  const data = await runWorker('grenades', demoPath, msg => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('parse:progress', { mode: 'grenades', stage: msg.stage, pct: msg.pct, label: msg.label });
  });
  try {
    const gz = await gzipAsync(Buffer.from(JSON.stringify(data), 'utf8'), 1);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, gz);
    fs.renameSync(tmp, file);
  } catch (e) { /* ignore */ }
  return { data, cached: false };
}

function settingsFile() { return userDataPath('settings.json'); }
function bookmarksFile() { return userDataPath('bookmarks.json'); }

function addRecent(demoPath, data) {
  const st = readJsonSafe(settingsFile(), { recents: [] });
  const list = Array.isArray(st.recents) ? st.recents : [];
  const abs = path.resolve(demoPath);
  const entry = {
    path: abs,
    name: path.basename(abs),
    map: data && data.map ? data.map : '',
    server: data && data.header ? data.header.server : '',
    size: data && data.file ? data.file.size : 0,
    ts: Date.now(),
  };
  const next = [entry, ...list.filter(x => x && x.path !== abs)].slice(0, 12);
  writeJsonSafe(settingsFile(), Object.assign({}, st, { recents: next }));
  return next;
}

function demoKey(demoPath) {
  return path.resolve(demoPath).toLowerCase();
}

// ---------- Counter-Strike 2 integration ("Смотреть в CS2") ----------
function execFileText(file, args, timeout) {
  return new Promise(resolve => {
    try {
      execFile(file, args, { windowsHide: true, timeout: timeout || 4000, encoding: 'utf8' }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
    } catch (e) {
      resolve('');
    }
  });
}

async function findSteamRoots() {
  const roots = new Set();
  const regOut = await Promise.all([
    execFileText('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath']),
    execFileText('reg', ['query', 'HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', '/v', 'InstallPath']),
    execFileText('reg', ['query', 'HKLM\\SOFTWARE\\Valve\\Steam', '/v', 'InstallPath']),
  ]);
  for (const out of regOut) {
    const m = out.match(/(?:SteamPath|InstallPath)\s+REG_SZ\s+(.+)/i);
    if (m) roots.add(m[1].trim());
  }
  for (const p of ['C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam', 'D:\\Steam', 'D:\\SteamLibrary', 'E:\\SteamLibrary', 'D:\\SteamLibrary\\Steam', 'E:\\SteamLibrary\\Steam', 'F:\\SteamLibrary']) {
    if (fs.existsSync(p)) roots.add(p);
  }
  return [...roots];
}

async function isProcessRunning(imageName) {
  const out = await execFileText('tasklist', ['/FI', 'IMAGENAME eq ' + imageName, '/NH']);
  return out.toLowerCase().includes(imageName.toLowerCase());
}

async function detectCS2() {
  const roots = await findSteamRoots();
  const libraries = new Set(roots);
  for (const root of roots) {
    try {
      const txt = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const m of txt.matchAll(/"path"\s+"([^"]+)"/g)) libraries.add(m[1].replace(/\\\\/g, '\\'));
    } catch (e) { /* no libraryfolders.vdf here */ }
  }
  let game = null;
  for (const lib of libraries) {
    const installDir = path.join(lib, 'steamapps', 'common', 'Counter-Strike Global Offensive');
    const cs2Exe = path.join(installDir, 'game', 'bin', 'win64', 'cs2.exe');
    if (fs.existsSync(cs2Exe)) {
      game = { installDir, cs2Exe, gameDir: path.join(installDir, 'game'), demosDir: path.join(installDir, 'game', 'csgo') };
      break;
    }
  }
  let steamExe = null;
  for (const root of roots) {
    const cand = path.join(root, 'steam.exe');
    if (fs.existsSync(cand)) { steamExe = cand; break; }
  }
  const steamRunning = await isProcessRunning('steam.exe');
  const cs2Running = await isProcessRunning('cs2.exe');
  return Object.assign({ found: !!game }, game || {}, { steamExe, steamRunning, cs2Running, searched: [...libraries] });
}

function safeDemoFileName(demoPath, stat) {
  const stem = path.basename(demoPath).replace(/\.dem$/i, '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'demo';
  const hash = crypto.createHash('sha1').update(path.resolve(demoPath).toLowerCase() + '|' + stat.size).digest('hex').slice(0, 8);
  return 'demoview_' + stem + '_' + hash + '.dem';
}

async function watchInCS2(demoPath, opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  const launch = opts.launch !== false;
  if (!demoPath || typeof demoPath !== 'string' || !fs.existsSync(demoPath)) {
    return { ok: false, code: 'NO_DEMO', message: 'Файл демо не найден' };
  }
  const stat = fs.statSync(demoPath);
  const info = await detectCS2();
  if (!info.found) {
    return { ok: false, code: 'NO_CS2', message: 'Установленная Counter-Strike 2 не найдена в библиотеках Steam' };
  }
  const fileName = safeDemoFileName(demoPath, stat);
  const target = path.join(info.demosDir, fileName);
  const demosDirResolved = path.resolve(info.demosDir).toLowerCase();
  const inDemosDir = path.dirname(path.resolve(demoPath)).toLowerCase() === demosDirResolved;
  const initialPath = inDemosDir ? path.resolve(demoPath) : target;
  const makeCommand = p => {
    const inside = path.dirname(path.resolve(p)).toLowerCase() === demosDirResolved;
    return inside ? 'playdemo ' + path.basename(p) : 'playdemo "' + p + '"';
  };
  const result = {
    ok: true, code: 'OK', dryRun, fileName, target,
    copied: false, launched: false, via: '', copyNote: '', message: '', launchError: '',
    usedPath: initialPath, command: makeCommand(initialPath),
    info: {
      installDir: info.installDir, cs2Exe: info.cs2Exe, demosDir: info.demosDir,
      steamExe: info.steamExe, steamRunning: info.steamRunning, cs2Running: info.cs2Running,
    },
  };
  if (dryRun) return result;

  // 1. Copy the demo into the game's csgo folder (unless it is already there)
  let usedPath = initialPath;
  let copied = false;
  let copyNote = '';
  if (!inDemosDir) {
    try {
      let needCopy = true;
      try {
        const st = fs.statSync(target);
        if (st.size === stat.size) needCopy = false;
      } catch (e) { /* not copied yet */ }
      if (needCopy) {
        if (stat.size > 64 * 1024 * 1024 && typeof fs.statfsSync === 'function') {
          const sf = fs.statfsSync(info.demosDir);
          const free = sf.bavail * sf.bsize;
          if (free < stat.size + 32 * 1024 * 1024) {
            return { ok: false, code: 'ENOSPC', message: 'Недостаточно места на диске с CS2 для копии демо (' + Math.ceil(stat.size / 1048576) + ' МБ)' };
          }
        }
        const tmp = target + '.part';
        await fs.promises.copyFile(demoPath, tmp);
        try {
          await fs.promises.rename(tmp, target);
        } catch (e) {
          await fs.promises.rm(target, { force: true }).catch(() => {});
          await fs.promises.rename(tmp, target);
        }
      }
      copied = true;
    } catch (e) {
      usedPath = demoPath;
      copied = false;
      copyNote = 'Не удалось скопировать демо в папку игры (' + (e.code || e.message) + ') — пробую открыть по исходному пути.';
    }
  }
  result.usedPath = usedPath;
  result.copied = copied;
  result.copyNote = copyNote;
  result.command = makeCommand(usedPath);

  // 2. Launch CS2 with +playdemo
  if (!launch) {
    result.code = 'PREPARED';
    result.message = 'Демо подготовлено, запуск игры не выполнялся';
    return result;
  }
  if (info.cs2Running) {
    result.code = 'ALREADY_RUNNING';
    result.message = 'Counter-Strike 2 уже запущена. Нажмите клавишу ~ в игре, введите команду ниже и нажмите Enter — демо откроется.';
    return result;
  }
  const args = ['-insecure', '-novid', '+playdemo', usedPath];
  const trySpawn = (exe, argv, via, cwd) => new Promise(resolve => {
    try {
      const child = spawn(exe, argv, { detached: true, stdio: 'ignore', cwd: cwd || undefined, windowsHide: false });
      child.once('error', err => resolve({ ok: false, error: String((err && err.message) || err) }));
      child.once('spawn', () => {
        try { child.unref(); } catch (e) { /* ignore */ }
        resolve({ ok: true, via });
      });
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e) });
    }
  });
  let launchRes = { ok: false, error: '' };
  if (info.steamRunning) {
    launchRes = await trySpawn(info.cs2Exe, args, 'cs2.exe', info.installDir);
  }
  if (!launchRes.ok && info.steamExe) {
    const r2 = await trySpawn(info.steamExe, ['-applaunch', '730', ...args], 'steam');
    if (r2.ok) launchRes = r2;
    else launchRes.error = [launchRes.error, r2.error].filter(Boolean).join('; ');
  }
  if (launchRes.ok) {
    result.launched = true;
    result.via = launchRes.via;
    result.message = launchRes.via === 'steam'
      ? 'Запускаю Counter-Strike 2 через Steam…'
      : 'Запускаю Counter-Strike 2…';
  } else {
    result.code = 'LAUNCH_FAILED';
    result.launchError = launchRes.error;
    result.message = 'Не удалось запустить Counter-Strike 2 автоматически' + (launchRes.error ? ': ' + launchRes.error : '');
  }
  return result;
}

function setupIpc() {
  ipcMain.handle('app:init', () => ({
    name: APP_NAME,
    version: app.getVersion(),
    startupFile: isSmoke ? null : startupFileArg,
    recents: (readJsonSafe(settingsFile(), { recents: [] }).recents || []),
    smoke: isSmoke,
  }));

  ipcMain.handle('demo:pick', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Открыть демо-файл CS2',
      properties: ['openFile'],
      filters: [
        { name: 'Демо CS2 (*.dem)', extensions: ['dem'] },
        { name: 'Все файлы', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('demo:load', async (_ev, demoPath) => {
    if (!demoPath || typeof demoPath !== 'string') throw new Error('Не указан путь к демо-файлу');
    if (!fs.existsSync(demoPath)) throw new Error('Файл не найден: ' + demoPath);
    const stat = fs.statSync(demoPath);
    if (!stat.isFile()) throw new Error('Это не файл');
    const res = await loadBase(demoPath);
    return res;
  });

  ipcMain.handle('demo:grenades', async (_ev, demoPath) => {
    if (!demoPath) throw new Error('Не указан путь');
    return await loadGrenades(demoPath);
  });

  ipcMain.handle('demo:cancel', () => {
    if (activeWorker) {
      try { activeWorker.cancelled = true; activeWorker.kill(); } catch (e) { /* ignore */ }
      activeWorker = null;
      return true;
    }
    return false;
  });

  ipcMain.handle('recents:clear', () => {
    const st = readJsonSafe(settingsFile(), {});
    writeJsonSafe(settingsFile(), Object.assign({}, st, { recents: [] }));
    return [];
  });

  ipcMain.handle('recents:add', (_ev, demoPath) => {
    if (!demoPath || !fs.existsSync(demoPath)) return [];
    return addRecent(demoPath, null);
  });

  ipcMain.handle('bookmarks:load', (_ev, demoPath) => {
    const all = readJsonSafe(bookmarksFile(), {});
    return all[demoKey(demoPath)] || [];
  });

  ipcMain.handle('bookmarks:save', (_ev, demoPath, items) => {
    const all = readJsonSafe(bookmarksFile(), {});
    all[demoKey(demoPath)] = Array.isArray(items) ? items : [];
    writeJsonSafe(bookmarksFile(), all);
    return true;
  });

  ipcMain.handle('shell:openPath', async (_ev, target) => {
    if (target && fs.existsSync(target)) {
      const err = await shell.openPath(target);
      return !err;
    }
    return false;
  });

  ipcMain.handle('shell:showItem', async (_ev, target) => {
    if (target && fs.existsSync(target)) {
      shell.showItemInFolder(target);
      return true;
    }
    return false;
  });

  ipcMain.handle('cs2:detect', async () => await detectCS2());

  ipcMain.handle('cs2:watch', async (_ev, demoPath, opts) => await watchInCS2(demoPath, opts || {}));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1200,
    minHeight: 720,
    backgroundColor: '#080b11',
    title: APP_NAME,
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  Menu.setApplicationMenu(null);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    if (!isSmoke) mainWindow.show();
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', e => e.preventDefault());
}

// ---------- Smoke test ----------
async function runSmokeTest(win) {
  const outDir = path.join(os.tmpdir(), 'demoview-smoke');
  fs.mkdirSync(outDir, { recursive: true });
  const report = { startedAt: new Date().toISOString(), ok: false, errors: [], steps: [], screenshots: [] };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const js = code => win.webContents.executeJavaScript(code, true);
  const capture = async name => {
    let lastErr = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        if (!win.isVisible()) win.show();
        const img = await win.webContents.capturePage();
        if (img && !img.isEmpty()) {
          const file = path.join(outDir, name + '.png');
          fs.writeFileSync(file, img.toPNG());
          report.screenshots.push(file);
          return;
        }
        lastErr = new Error('empty capture');
      } catch (err) {
        lastErr = err;
      }
      await sleep(300);
    }
    throw lastErr || new Error('capture failed');
  };
  const log = (name, extra) => { report.steps.push({ name, at: Date.now() - t0, extra }); console.log('SMOKE_STEP ' + name + ' @' + (Date.now() - t0) + 'ms'); };
  const t0 = Date.now();
  let consoleErrors = [];
  win.webContents.on('console-message', (event) => {
    const lvl = event && event.level;
    const message = event && event.message;
    if (lvl === 'error' || lvl === 3) consoleErrors.push(String(message));
  });
  try {
    let demoPath = smokeDemoArg || startupFileArg;
    if (!demoPath) {
      const dl = path.join(os.homedir(), 'Downloads');
      const cand = fs.existsSync(dl) ? fs.readdirSync(dl).filter(f => /\.dem$/i.test(f)) : [];
      if (cand.length) demoPath = path.join(dl, cand[0]);
    }
    if (!demoPath || !fs.existsSync(demoPath)) throw new Error('Демо-файл для smoke-теста не найден');

    win.show();
    await sleep(900);
    await capture('01-welcome');
    log('welcome');

    await js(`window.__demo.resetPerf()`);
    await js(`(() => { window.__lastOpen = undefined; window.__demo.openDemo(${JSON.stringify(demoPath)}).then(r => { window.__lastOpen = r || { cancelled: true }; }).catch(e => { window.__lastOpen = { error: String(e) }; }); return true; })()`);
    await sleep(900);
    await capture('01b-parsing');
    let loadWait = 0;
    while (loadWait < 90000) {
      const done = await js(`window.__lastOpen !== undefined`);
      if (done) break;
      await sleep(250); loadWait += 250;
    }
    const loadRes = await js(`window.__lastOpen`);
    log('openDemo', Object.assign({ waitedMs: loadWait + 900 }, loadRes || {}));
    if (loadRes && loadRes.error) report.errors.push('openDemo: ' + loadRes.error);
    await sleep(500);
    await capture('02-loaded');

    // UI responsiveness while parsing and right after loading
    const perf1 = await js(`window.__demo.getState().perf`);
    log('perfAfterLoad', perf1);
    if (perf1.maxFrameMs > 400) report.errors.push('Интерфейс подвисал при загрузке демо: ' + perf1.maxFrameMs + ' мс');
    if (perf1.maxRenderMs > 120) report.errors.push('Отрисовка радара слишком медленная: ' + perf1.maxRenderMs + ' мс');

    // While paused the radar must not redraw continuously (render on demand)
    await sleep(900);
    await js(`window.__demo.resetPerf()`);
    await sleep(700);
    const idlePerf = await js(`window.__demo.getState().perf`);
    log('idlePerf', idlePerf);
    if (idlePerf.renders > 2) report.errors.push('Холостая перерисовка радара: кадров ' + idlePerf.renders + ' за 0.7 с простоя');

    // "Смотреть в CS2": detection, dry-run plan, real copy without launching the game
    const cs2Info = await js(`window.__demo.detectCS2()`);
    log('cs2detect', cs2Info && { found: cs2Info.found, installDir: cs2Info.installDir, cs2Exe: cs2Info.cs2Exe, steamExe: cs2Info.steamExe, steamRunning: cs2Info.steamRunning, cs2Running: cs2Info.cs2Running });
    if (!cs2Info || !cs2Info.found) {
      report.errors.push('CS2 не найдена при проверке кнопки «Смотреть в CS2»');
    } else {
      const dry = await js(`window.__demo.watchInCS2({ dryRun: true })`);
      log('cs2dry', dry && { ok: dry.ok, code: dry.code, fileName: dry.fileName, command: dry.command });
      if (!dry || !dry.ok || !/playdemo/.test(dry.command || '')) report.errors.push('dry-run «Смотреть в CS2» не сформировал команду playdemo');
      const prep = await js(`window.__demo.watchInCS2({ launch: false })`);
      const targetExists = !!(prep && prep.target && fs.existsSync(prep.target));
      const sizeOk = targetExists && prep.copied && fs.statSync(prep.target).size === fs.statSync(demoPath).size;
      log('cs2prepare', prep && { ok: prep.ok, code: prep.code, copied: prep.copied, launched: prep.launched, target: prep.target, command: prep.command, targetExists, sizeOk });
      if (!prep || !prep.ok || !sizeOk) report.errors.push('Подготовка демо в папке CS2 не удалась: ' + JSON.stringify(prep && (prep.code || prep.message)));
      else {
        try { fs.unlinkSync(prep.target); log('cs2cleanup', { removed: prep.target }); } catch (e) { report.errors.push('Не удалось удалить тестовую копию демо из папки CS2: ' + e.message); }
      }
      const btnVisible = await js(`(() => { const b = document.getElementById('btnWatchCS2'); return !!b && b.offsetParent !== null && /Смотреть в CS2/.test(b.textContent); })()`);
      if (!btnVisible) report.errors.push('Кнопка «Смотреть в CS2» не видна в интерфейсе');
      await capture('02b-cs2-button');
      if (cs2Info.cs2Running) {
        // CS2 уже запущена: реальный путь кнопки — подготовка демо и показ команды без запуска игры
        const uiRes = await js(`window.__demo.watchInCS2()`);
        log('cs2running', uiRes && { ok: uiRes.ok, code: uiRes.code, copied: uiRes.copied, launched: uiRes.launched, command: uiRes.command, target: uiRes.target });
        await sleep(350);
        await capture('02c-cs2-modal');
        const modalOk = await js(`!document.getElementById('cs2Modal').classList.contains('hidden') && document.getElementById('cs2Cmd').textContent.includes('playdemo')`);
        if (!uiRes || !uiRes.ok || !modalOk) report.errors.push('Сценарий запущенной CS2 (инструкция + команда) не сработал');
        await js(`document.getElementById('cs2Modal').classList.add('hidden')`);
      }
    }

    // jump to an interesting moment: 3rd real round (index 3) + 18s after freeze
    const s = await js(`window.__demo.getState()`);
    const roundIdx = Math.min(3, s.roundCount - 1);
    await js(`window.__demo.seekRound(${roundIdx}, 18)`);
    await sleep(500);
    await capture('03-round-play');
    log('seekRound', await js(`window.__demo.getState()`));

    // follow a player
    await js(`window.__demo.setFollow(0)`);
    await sleep(600);
    await capture('04-follow');
    log('follow', await js(`window.__demo.getState()`));

    // unfollow, play 1 second and check tick advances
    await js(`window.__demo.setFollow(null)`);
    await js(`window.__demo.resetPerf()`);
    const before = (await js(`window.__demo.getState()`)).tick;
    await js(`window.__demo.setSpeed(2); window.__demo.play();`);
    await sleep(1000);
    await js(`window.__demo.pause();`);
    const after = (await js(`window.__demo.getState()`)).tick;
    const perfPlay = await js(`window.__demo.getState().perf`);
    log('playback', { before, after, advanced: after > before, perf: perfPlay });
    if (!(after > before)) report.errors.push('Воспроизведение не сдвинуло тик');
    if (perfPlay.maxFrameMs > 250) report.errors.push('Интерфейс подвисал при воспроизведении: ' + perfPlay.maxFrameMs + ' мс');
    if (perfPlay.avgRenderMs > 45) report.errors.push('Кадр радара рисуется слишком долго: ' + perfPlay.avgRenderMs + ' мс');

    // tabs
    await js(`window.__demo.setTab('players')`);
    await sleep(350);
    await capture('05-scoreboard');
    await js(`window.__demo.setTab('rounds')`);
    await sleep(350);
    await capture('06-rounds');
    await js(`window.__demo.setTab('notes')`);
    await sleep(200);
    await js(`window.__demo.addBookmark('Проверка закладки из smoke-теста')`);
    await sleep(350);
    await capture('07-notes');
    await js(`window.__demo.setTab('events')`);

    // grenade trajectories (wait for background load) — UI must stay responsive meanwhile
    await js(`window.__demo.resetPerf()`);
    let waited = 0;
    while (waited < 40000) {
      const st = await js(`window.__demo.getState()`);
      if (st.grenadesReady) break;
      await sleep(500); waited += 500;
    }
    const gs = await js(`window.__demo.getState()`);
    log('grenades', { ready: gs.grenadesReady, count: gs.grenadeCount, waitedMs: waited, perf: gs.perf });
    if (gs.perf && gs.perf.maxFrameMs > 400) report.errors.push('Интерфейс подвисал во время загрузки гранат: ' + gs.perf.maxFrameMs + ' мс');
    await js(`window.__demo.seekTick(${JSON.stringify(0)})`);
    // find a frame with a smoke and seek near it
    await js(`window.__demo.seekEvent('smoke', 6)`);
    await sleep(500);
    await capture('08-grenades');

    // jump to bomb planted moment then 3s later
    await js(`window.__demo.seekEvent('plant', 0, 180)`);
    await sleep(500);
    await capture('09-bomb');

    // radar click hit-test: check radar reports players inside map bounds
    const bounds = await js(`window.__demo.checkRadar()`);
    log('radarCheck', bounds);
    if (bounds && bounds.inside === 0) report.errors.push('Ни один игрок не попал в границы карты');

    await sleep(200);
    report.consoleErrors = consoleErrors;
    report.errors.push(...consoleErrors);
    report.finalState = await js(`window.__demo.getState()`);
    report.ok = report.errors.length === 0;
  } catch (err) {
    report.errors.push(String(err && err.stack || err));
    try { await capture('99-error'); } catch (e) { /* ignore */ }
  }
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log('SMOKE_RESULT ' + JSON.stringify({ ok: report.ok, errors: report.errors.slice(0, 5), screenshots: report.screenshots, outDir }));
  app.exit(report.ok ? 0 : 1);
}

app.whenReady().then(() => {
  setupIpc();
  createWindow();
  if (isSmoke) {
    const start = () => runSmokeTest(mainWindow).catch(err => { console.error('SMOKE_FATAL', err); app.exit(1); });
    if (mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', () => setTimeout(start, 200));
    else setTimeout(start, 200);
  }
});

app.on('window-all-closed', () => {
  if (activeWorker) { try { activeWorker.kill(); } catch (e) { /* ignore */ } }
  app.quit();
});
