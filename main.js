'use strict';

const { app, BrowserWindow, ipcMain, dialog, desktopCapturer, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');
const { Adb } = require('./lib/adb');

const ADB_PATH = path.join(__dirname, 'bin', 'adb.exe');
const SCRCPY_PATH = path.join(__dirname, 'bin', 'scrcpy', 'scrcpy.exe');

let win = null;
let serial = '192.168.1.12:5555';
let scrcpyProc = null;
let castSourceId = null;

const cast = {
  server: null,
  port: 0,
  url: '',
  clients: new Set(),
  latest: null,
};

// ---------- config ----------

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch (_) {
    return {};
  }
}

function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 2));
  } catch (_) {}
  return next;
}

// ---------- helpers ----------

function adb() {
  return new Adb(ADB_PATH, serial);
}

function validPkg(pkg) {
  return /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/.test(String(pkg || ''));
}

async function getInfo() {
  const a = adb();
  const st = await a.run(['get-state'], { timeout: 8000 });
  if (st.stdout.trim() !== 'device') {
    return { connected: false, serial, state: st.stdout.trim() || st.stderr.trim() || 'offline' };
  }
  const [model, brand, release, sdk, size, fg] = await Promise.all([
    a.shell('getprop ro.product.model'),
    a.shell('getprop ro.product.brand'),
    a.shell('getprop ro.build.version.release'),
    a.shell('getprop ro.build.version.sdk'),
    a.shell('wm size'),
    a.shell("dumpsys activity activities | grep -E 'mResumedActivity' | head -n 1"),
  ]);
  let foreground = '';
  const m = fg.stdout.match(/([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/);
  if (m) foreground = `${m[1]}/${m[2]}`;
  const sizeMatch = size.stdout.match(/Physical size:\s*(\S+)/);
  return {
    connected: true,
    serial,
    model: model.stdout.trim(),
    brand: brand.stdout.trim(),
    android: release.stdout.trim(),
    sdk: sdk.stdout.trim(),
    size: sizeMatch ? sizeMatch[1] : size.stdout.trim(),
    foreground,
  };
}

async function listApps() {
  const a = adb();
  const [res3, dis, info] = await Promise.all([
    a.shell('pm list packages -3', { timeout: 20000 }),
    a.shell('pm list packages -d', { timeout: 20000 }),
    getInfo(),
  ]);
  const parse = (s) =>
    s
      .split(/\r?\n/)
      .map((l) => l.replace(/^package:/, '').trim())
      .filter(Boolean);
  const disabled = new Set(parse(dis.stdout));
  const pkgs = new Set([...parse(res3.stdout), ...disabled]);
  const fg = info.connected ? info.foreground || '' : '';
  return {
    ok: info.connected,
    apps: Array.from(pkgs)
      .sort((x, y) => x.localeCompare(y))
      .map((pkg) => ({
        pkg,
        disabled: disabled.has(pkg),
        running: fg.startsWith(pkg + '/'),
      })),
  };
}

async function launchApp(pkg) {
  if (!validPkg(pkg)) return { ok: false, message: 'Invalid package name' };
  const a = adb();
  let r = await a.shell(
    `monkey -p ${pkg} -c android.intent.category.LEANBACK_LAUNCHER 1`,
    { timeout: 15000 }
  );
  let out = `${r.stdout}\n${r.stderr}`.trim();
  if (/No activities found|monkey aborted/i.test(out)) {
    r = await a.shell(`monkey -p ${pkg} 1`, { timeout: 15000 });
    out = `${r.stdout}\n${r.stderr}`.trim();
  }
  const ok = !/No activities found|monkey aborted|^Error/im.test(out);
  const message = out.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
  return { ok, message };
}

async function openUrlOnTv(url) {
  const a = adb();
  const safeUrl = String(url).replace(/[';&|<>]/g, '');
  let out = '';
  // Prefer the TV-Bro browser explicitly (several apps register for http:// and a chooser would appear).
  const attempts = [
    `am start -n com.internet.tvbrowser/.MainActivity -a android.intent.action.VIEW -d '${safeUrl}'`,
    `am start -a android.intent.action.VIEW -d '${safeUrl}' -t text/html`,
    `am start -a android.intent.action.VIEW -d '${safeUrl}'`,
  ];
  for (const cmd of attempts) {
    const r = await a.shell(cmd, { timeout: 15000 });
    const text = `${r.stdout}\n${r.stderr}`.trim();
    out = text;
    if (/Starting:/i.test(text) && !/^Error|^Error type/m.test(text)) {
      return { ok: true, message: text.split(/\r?\n/).slice(0, 3).join(' | ') };
    }
  }
  return { ok: false, message: out.split(/\r?\n/).slice(0, 3).join(' | ') };
}

// ---------- cast (PC -> TV) ----------

const CAST_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>TV Cast</title>
<style>
  html,body{margin:0;height:100%;background:#000;overflow:hidden;cursor:none}
  img{width:100vw;height:100vh;object-fit:contain;display:block}
  #hint{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);color:#9fb3c8;
        font:14px sans-serif;background:rgba(0,0,0,.6);padding:6px 14px;border-radius:8px;
        transition:opacity 1s;pointer-events:none}
</style></head>
<body>
  <img id="s" src="/stream" alt="">
  <div id="hint">PC screen cast - press BACK on the remote to exit</div>
  <script>
    var img = document.getElementById('s');
    img.onerror = function () { setTimeout(function () { img.src = '/stream?' + Date.now(); }, 1500); };
    document.body.addEventListener('click', function () {
      var el = document.documentElement;
      if (el.requestFullscreen) el.requestFullscreen().catch(function () {});
    });
    setTimeout(function () { var h = document.getElementById('hint'); if (h) h.style.opacity = '0'; }, 4000);
  </script>
</body></html>`;

function lanIp() {
  const ifaces = os.networkInterfaces();
  let fallback = null;
  for (const name of Object.keys(ifaces)) {
    for (const it of ifaces[name] || []) {
      if (it.family !== 'IPv4' || it.internal) continue;
      if (/^169\.254\./.test(it.address)) continue;
      if (/^192\.168\./.test(it.address)) return it.address;
      if (/^10\./.test(it.address) && !fallback) fallback = it.address;
      if (!fallback) fallback = it.address;
    }
  }
  return fallback || '127.0.0.1';
}

function writeCastFrame(res, buf) {
  try {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 6 * 1024 * 1024) return; // skip frame if client is slow
    res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
    res.write(buf);
    res.write('\r\n');
  } catch (_) {}
}

function startCastServer(startPort = 8090) {
  if (cast.server) {
    return Promise.resolve({ ok: true, url: cast.url, port: cast.port, ip: lanIp() });
  }
  return new Promise((resolve) => {
    const attempt = (port, tries) => {
      const server = http.createServer((req, res) => {
        const u = (req.url || '/').split('?')[0];
        if (u === '/' || u === '/tv') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(CAST_HTML);
          return;
        }
        if (u === '/stream') {
          res.writeHead(200, {
            'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            Pragma: 'no-cache',
          });
          cast.clients.add(res);
          if (cast.latest) writeCastFrame(res, cast.latest);
          res.on('close', () => cast.clients.delete(res));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
      });
      server.on('error', (e) => {
        if (e.code === 'EADDRINUSE' && tries > 0) {
          attempt(port + 1, tries - 1);
        } else {
          resolve({ ok: false, error: e.message });
        }
      });
      server.listen(port, '0.0.0.0', () => {
        cast.server = server;
        cast.port = port;
        cast.url = `http://${lanIp()}:${port}/tv`;
        resolve({ ok: true, url: cast.url, port, ip: lanIp() });
      });
    };
    attempt(startPort, 10);
  });
}

function stopCastServer() {
  for (const res of cast.clients) {
    try { res.end(); } catch (_) {}
  }
  cast.clients.clear();
  cast.latest = null;
  if (cast.server) {
    try { cast.server.close(); } catch (_) {}
  }
  cast.server = null;
  cast.port = 0;
  cast.url = '';
}

// ---------- scrcpy (TV -> PC mirror) ----------

function stopScrcpy() {
  if (scrcpyProc) {
    try { scrcpyProc.kill(); } catch (_) {}
  }
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('config:get', () => loadConfig());
  ipcMain.handle('config:set', (_e, patch) => saveConfig(patch || {}));

  ipcMain.handle('tv:connect', async (_e, ip) => {
    const addr = String(ip || '').trim();
    if (!/^[A-Za-z0-9_.\-]+:\d{2,5}$/.test(addr)) {
      return { ok: false, message: 'Enter address like 192.168.1.12:5555' };
    }
    serial = addr;
    saveConfig({ ip: addr });
    const res = await Adb.connect(ADB_PATH, addr);
    const msg = `${res.stdout}\n${res.stderr}\n${res.error}`.trim();
    if (/failed|unable|refused|timed out/i.test(msg)) {
      return { ok: false, message: msg, info: await getInfo() };
    }
    await new Promise((r) => setTimeout(r, 600));
    const info = await getInfo();
    return {
      ok: info.connected,
      message: info.connected ? msg || 'connected' : msg || info.state || 'not connected',
      info,
    };
  });

  ipcMain.handle('tv:disconnect', async () => {
    const res = await Adb.disconnect(ADB_PATH, serial);
    return { ok: true, message: (res.stdout + res.stderr).trim() };
  });

  ipcMain.handle('tv:info', () => getInfo());

  ipcMain.handle('tv:key', async (_e, code) => {
    const n = Number(code);
    if (!Number.isInteger(n) || n < 0 || n > 400) return { ok: false, message: 'bad keycode' };
    const r = await adb().shell(`input keyevent ${n}`, { timeout: 8000 });
    return { ok: r.ok, message: (r.stderr || r.error || '').trim() };
  });

  ipcMain.handle('tv:text', async (_e, text) => {
    const s = String(text == null ? '' : text);
    if (!s.trim()) return { ok: false, message: 'empty text' };
    if (s.length > 500) return { ok: false, message: 'text too long (max 500)' };
    const escaped = s.replace(/ /g, '%s').replace(/'/g, "'\\''");
    const r = await adb().shell(`input text '${escaped}'`, { timeout: 10000 });
    return { ok: r.ok, message: (r.stderr || r.error || '').trim() };
  });

  ipcMain.handle('tv:apps', () => listApps());
  ipcMain.handle('tv:launch', (_e, pkg) => launchApp(pkg));

  ipcMain.handle('tv:stop', async (_e, pkg) => {
    if (!validPkg(pkg)) return { ok: false, message: 'Invalid package name' };
    const r = await adb().shell(`am force-stop ${pkg}`, { timeout: 10000 });
    return { ok: r.ok, message: (r.stderr || r.error || '').trim() };
  });

  ipcMain.handle('tv:disable', async (_e, pkg) => {
    if (!validPkg(pkg)) return { ok: false, message: 'Invalid package name' };
    const r = await adb().shell(`pm disable-user --user 0 ${pkg}`, { timeout: 15000 });
    return { ok: r.ok, message: (r.stdout + r.stderr).trim() };
  });

  ipcMain.handle('tv:enable', async (_e, pkg) => {
    if (!validPkg(pkg)) return { ok: false, message: 'Invalid package name' };
    const r = await adb().shell(`pm enable ${pkg}`, { timeout: 15000 });
    return { ok: r.ok, message: (r.stdout + r.stderr).trim() };
  });

  ipcMain.handle('tv:installApk', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Select APK to install on TV',
      properties: ['openFile'],
      filters: [{ name: 'Android APK', extensions: ['apk'] }],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const res = await adb().run(['install', '-r', '-g', r.filePaths[0]], { timeout: 180000 });
    const out = `${res.stdout}\n${res.stderr}`.trim();
    return { ok: /Success/i.test(out), message: out };
  });

  ipcMain.handle('tv:pushFile', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Select file to send to TV (/sdcard/Download)',
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const res = await adb().run(['push', r.filePaths[0], '/sdcard/Download/'], { timeout: 300000 });
    const out = `${res.stdout}\n${res.stderr}`.trim();
    const ok = res.ok && !/error/i.test(out);
    return { ok, message: out.split(/\r?\n/).slice(-2).join(' | ') };
  });

  ipcMain.handle('tv:screenshot', async () => {
    try {
      const raw = await adb().execOut(['screencap', '-p'], { timeout: 30000 });
      // Some Skyworth/MediaTek builds print banner lines ("Init wrapper sys mutex...") to stdout
      // before the PNG data, so trim to the PNG signature.
      const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const idx = raw.indexOf(PNG_SIG);
      const buf = idx > 0 ? raw.subarray(idx) : idx === 0 ? raw : null;
      if (!buf || buf.length < 100) return { ok: false, message: 'empty screenshot' };
      const dataUrl = 'data:image/png;base64,' + buf.toString('base64');
      return { ok: true, dataUrl, bytes: buf.length };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });

  ipcMain.handle('screenshot:save', async (_e, payload) => {
    const dataUrl = String((payload && payload.dataUrl) || '');
    const m = dataUrl.match(/^data:image\/png;base64,(.+)$/);
    if (!m) return { ok: false, message: 'no screenshot to save' };
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const r = await dialog.showSaveDialog(win, {
      title: 'Save TV screenshot',
      defaultPath: `tv-screenshot-${stamp}.png`,
      filters: [{ name: 'PNG image', extensions: ['png'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, Buffer.from(m[1], 'base64'));
    return { ok: true, path: r.filePath };
  });

  ipcMain.handle('tv:reboot', async (_e, mode) => {
    const args = mode === 'recovery' ? ['reboot', 'recovery'] : ['reboot'];
    const res = await adb().run(args, { timeout: 10000 });
    return { ok: res.ok, message: (res.stdout + res.stderr + res.error).trim(), rebooting: true };
  });

  // scrcpy
  ipcMain.handle('scrcpy:start', async (_e, opts = {}) => {
    if (scrcpyProc && scrcpyProc.exitCode === null) return { ok: true, message: 'Mirror already running' };
    const args = ['-s', serial, '--window-title=TV Mirror'];
    if (opts.maxSize) args.push(`--max-size=${Number(opts.maxSize) || 1280}`);
    if (opts.maxFps) args.push(`--max-fps=${Number(opts.maxFps) || 30}`);
    if (opts.bitrate) args.push(`--video-bit-rate=${Number(opts.bitrate) || 8}M`);
    if (!opts.audio) args.push('--no-audio');
    args.push('--stay-awake');
    let log = '';
    let p;
    try {
      p = spawn(SCRCPY_PATH, args, { cwd: path.dirname(SCRCPY_PATH), windowsHide: true });
    } catch (e) {
      return { ok: false, message: e.message };
    }
    scrcpyProc = p;
    const append = (d) => {
      log += d.toString();
      if (log.length > 12000) log = log.slice(-12000);
    };
    p.stdout.on('data', append);
    p.stderr.on('data', append);
    p.on('error', (err) => {
      append('\n' + err.message);
      scrcpyProc = null;
      if (win && !win.isDestroyed()) win.webContents.send('scrcpy:exit', 1, log);
    });
    p.on('close', (code) => {
      scrcpyProc = null;
      if (win && !win.isDestroyed()) win.webContents.send('scrcpy:exit', code == null ? 0 : code, log);
    });
    await new Promise((r) => setTimeout(r, 1800));
    const running = scrcpyProc === p && p.exitCode === null;
    return { ok: running, message: running ? 'Mirror window opened' : (log || 'scrcpy exited immediately').trim() };
  });

  ipcMain.handle('scrcpy:stop', async () => {
    stopScrcpy();
    return { ok: true };
  });

  // cast
  ipcMain.handle('cast:sources', async () => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 240, height: 135 },
      });
      return {
        ok: true,
        sources: sources
          .filter((s) => s.name && (s.id.startsWith('screen:') || s.id.startsWith('window:')))
          .map((s) => ({
            id: s.id,
            name: s.name,
            type: s.id.startsWith('screen:') ? 'screen' : 'window',
            thumb: s.thumbnail && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : '',
          })),
      };
    } catch (e) {
      return { ok: false, message: e.message, sources: [] };
    }
  });

  ipcMain.handle('cast:setSource', (_e, id) => {
    castSourceId = String(id || '');
    return { ok: true };
  });

  ipcMain.handle('cast:start', async () => {
    const r = await startCastServer(8090);
    if (!r.ok) return r;
    const opened = await openUrlOnTv(r.url);
    return { ...r, opened: opened.ok, message: opened.message };
  });

  ipcMain.handle('cast:reopen', async () => {
    if (!cast.server) return { ok: false, message: 'Cast server is not running' };
    const opened = await openUrlOnTv(cast.url);
    return { ok: opened.ok, message: opened.message, url: cast.url };
  });

  ipcMain.handle('cast:stop', () => {
    stopCastServer();
    return { ok: true };
  });

  ipcMain.on('cast:frame', (_e, payload) => {
    let buf = null;
    if (Buffer.isBuffer(payload)) buf = payload;
    else if (payload instanceof ArrayBuffer) buf = Buffer.from(new Uint8Array(payload));
    else if (ArrayBuffer.isView(payload)) buf = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
    else if (Array.isArray(payload)) buf = Buffer.from(payload);
    if (!buf || !buf.length) return;
    cast.latest = buf;
    for (const res of cast.clients) writeCastFrame(res, buf);
  });
}

// ---------- window ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 1020,
    minHeight: 700,
    backgroundColor: '#0b0f17',
    title: 'TV Control',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => {
    stopScrcpy();
    stopCastServer();
    win = null;
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    const cfg = loadConfig();
    if (cfg.ip) serial = cfg.ip;

    session.defaultSession.setDisplayMediaRequestHandler(
      async (_request, callback) => {
        try {
          const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
          const src =
            sources.find((s) => s.id === castSourceId) ||
            sources.find((s) => s.id.startsWith('screen:')) ||
            sources[0];
          if (!src) return callback({});
          callback({ video: src });
        } catch (_) {
          callback({});
        }
      },
      { useSystemPicker: false }
    );

    registerIpc();
    createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
