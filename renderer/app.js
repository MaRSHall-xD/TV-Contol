'use strict';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const state = {
  connected: false,
  info: null,
  apps: [],
  shotDataUrl: '',
  mirrorRunning: false,
  castRunning: false,
  castTimer: null,
  castStream: null,
  castUrl: '',
  lastSourceId: '',
  pollBusy: false,
};

// ---------- helpers ----------

let toastTimer = null;
function toast(msg, isErr) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = '';
  }, 3200);
}

function setStatus(dotClass, text) {
  const dot = $('#statusDot');
  dot.className = 'dot ' + dotClass;
  $('#statusText').textContent = text;
}

function setStatusLine(sel, text) {
  const el = $(sel);
  if (el) el.textContent = text;
}

// ---------- tabs ----------

$$('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    $$('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    const page = tab.dataset.page;
    $$('.page').forEach((p) => p.classList.toggle('active', p.id === 'page-' + page));
    if (page === 'apps' && state.connected) loadApps();
    if (page === 'cast' && !$('#castSource').options.length) refreshSources();
    if (page === 'tools') refreshInfo();
  });
});

// ---------- connection ----------

function applyInfo(info) {
  state.info = info || null;
  state.connected = !!(info && info.connected);
  if (state.connected) {
    setStatus('on', 'Connected');
    const parts = [info.model || 'TV', info.android ? 'Android ' + info.android : '', info.size || '']
      .filter(Boolean)
      .join(' · ');
    $('#deviceLine').textContent = parts + (info.foreground ? ' — ' + info.foreground : '');
    $('#btnConnect').textContent = 'Reconnect';
  } else {
    setStatus('off', 'Disconnected');
    $('#deviceLine').textContent = 'Google TV remote & screen share';
    $('#btnConnect').textContent = 'Connect';
  }
  renderInfo();
}

async function connect(ip) {
  const addr = String(ip || $('#ipInput').value || '').trim();
  setStatus('busy', 'Connecting…');
  try {
    const r = await tv.connect(addr);
    applyInfo(r.info);
    if (r.ok) {
      toast('Connected to ' + addr);
      loadApps();
    } else {
      toast(r.message || 'Connection failed', true);
    }
  } catch (e) {
    setStatus('off', 'Disconnected');
    toast('Connection error: ' + e.message, true);
  }
}

$('#btnConnect').addEventListener('click', () => connect());

$('#ipInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') connect();
});

async function pollInfo() {
  if (state.pollBusy) return;
  state.pollBusy = true;
  try {
    const info = await tv.info();
    applyInfo(info);
  } catch (_) {
    // ignore transient
  } finally {
    state.pollBusy = false;
  }
}

// ---------- remote ----------

$$('.rkey').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const code = Number(btn.dataset.key);
    if (!Number.isFinite(code)) return;
    const r = await tv.key(code);
    if (!r.ok && r.message) toast(r.message, true);
  });
});

$('#btnSendText').addEventListener('click', sendText);
$('#textInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendText();
});

async function sendText() {
  const input = $('#textInput');
  const text = input.value;
  if (!text.trim()) {
    toast('Type some text first', true);
    return;
  }
  const r = await tv.text(text);
  if (r.ok) {
    toast('Text sent');
    input.value = '';
  } else {
    toast(r.message || 'Failed to send text', true);
  }
}

document.addEventListener('keydown', (e) => {
  const remoteActive = $('#page-remote').classList.contains('active');
  if (!remoteActive || !$('#kbRemote').checked) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  const map = {
    ArrowUp: 19,
    ArrowDown: 20,
    ArrowLeft: 21,
    ArrowRight: 22,
    Enter: 23,
    Backspace: 4,
    Escape: 4,
  };
  const code = map[e.key];
  if (!code) return;
  e.preventDefault();
  tv.key(code);
});

// ---------- apps ----------

function badge(text, cls) {
  const span = document.createElement('span');
  span.className = 'badge ' + cls;
  span.textContent = text;
  return span;
}

function renderApps() {
  const list = $('#appsList');
  const filter = ($('#appSearch').value || '').trim().toLowerCase();
  const apps = state.apps.filter((a) => !filter || a.pkg.toLowerCase().includes(filter));
  list.textContent = '';
  if (!state.connected) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Connect to the TV to load apps.';
    list.appendChild(empty);
    return;
  }
  if (!apps.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = state.apps.length ? 'No apps match the filter.' : 'No third-party apps found.';
    list.appendChild(empty);
    return;
  }
  for (const app of apps) {
    const row = document.createElement('div');
    row.className = 'app-row';

    const name = document.createElement('div');
    name.className = 'app-name mono';
    name.textContent = app.pkg;
    if (app.running) name.appendChild(document.createTextNode(' '));
    if (app.running) name.appendChild(badge('running', 'run'));
    if (app.disabled) {
      name.appendChild(document.createTextNode(' '));
      name.appendChild(badge('disabled', 'off'));
    }

    const actions = document.createElement('div');
    actions.className = 'app-actions';

    if (!app.disabled) {
      const launch = document.createElement('button');
      launch.className = 'btn sm primary';
      launch.textContent = 'Launch';
      launch.addEventListener('click', async () => {
        const r = await tv.launch(app.pkg);
        toast(r.ok ? 'Launched ' + app.pkg : 'Launch failed: ' + (r.message || 'unknown'), !r.ok);
      });
      actions.appendChild(launch);

      const stop = document.createElement('button');
      stop.className = 'btn sm ghost';
      stop.textContent = 'Stop';
      stop.addEventListener('click', async () => {
        const r = await tv.stopApp(app.pkg);
        toast(r.ok ? 'Stopped ' + app.pkg : 'Stop failed', !r.ok);
        loadApps();
      });
      actions.appendChild(stop);
    }

    if (app.disabled) {
      const enable = document.createElement('button');
      enable.className = 'btn sm ghost';
      enable.textContent = 'Enable';
      enable.addEventListener('click', async () => {
        const r = await tv.enableApp(app.pkg);
        toast((r.ok ? 'Enabled ' : 'Failed: ') + (r.message || app.pkg), !r.ok);
        loadApps();
      });
      actions.appendChild(enable);
    } else {
      const disable = document.createElement('button');
      disable.className = 'btn sm ghost';
      disable.textContent = 'Disable';
      disable.addEventListener('click', async () => {
        if (!confirm('Disable ' + app.pkg + '?\n\nThis hides the app for the current user. You can re-enable it from this list later.')) return;
        const r = await tv.disableApp(app.pkg);
        toast((r.ok ? 'Disabled ' : 'Failed: ') + (r.message || app.pkg), !r.ok);
        loadApps();
      });
      actions.appendChild(disable);
    }

    row.appendChild(name);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

async function loadApps() {
  if (!state.connected) {
    renderApps();
    return;
  }
  const r = await tv.apps();
  state.apps = r.apps || [];
  renderApps();
}

$('#btnRefreshApps').addEventListener('click', loadApps);
$('#appSearch').addEventListener('input', renderApps);

$('#btnInstallApk').addEventListener('click', async () => {
  const r = await tv.installApk();
  if (r.canceled) return;
  toast(r.ok ? 'APK installed' : 'Install failed: ' + (r.message || 'unknown'), !r.ok);
  loadApps();
});

// ---------- screenshot ----------

$('#btnScreenshot').addEventListener('click', async () => {
  setStatusLine('#shotStatus', 'Capturing…');
  const r = await tv.screenshot();
  if (r.ok) {
    state.shotDataUrl = r.dataUrl;
    $('#shotImg').src = r.dataUrl;
    $('#btnSavePng').disabled = false;
    setStatusLine('#shotStatus', 'Captured ' + r.bytes + ' bytes');
  } else {
    setStatusLine('#shotStatus', 'Error: ' + (r.message || 'capture failed'));
    toast('Screenshot failed', true);
  }
});

$('#btnSavePng').addEventListener('click', async () => {
  if (!state.shotDataUrl) return;
  const r = await tv.savePng(state.shotDataUrl);
  if (r.canceled) return;
  toast(r.ok ? 'Saved to ' + r.path : 'Save failed', !r.ok);
});

// ---------- TV -> PC mirror (scrcpy) ----------

$('#btnMirrorStart').addEventListener('click', async () => {
  const opts = {
    maxSize: Number($('#mirrorSize').value),
    maxFps: Number($('#mirrorFps').value),
    bitrate: Number($('#mirrorBitrate').value),
    audio: $('#mirrorAudio').checked,
  };
  setStatusLine('#mirrorStatus', 'Starting scrcpy…');
  const r = await tv.scrcpyStart(opts);
  if (r.ok) {
    state.mirrorRunning = true;
    $('#btnMirrorStart').disabled = true;
    $('#btnMirrorStop').disabled = false;
    setStatusLine('#mirrorStatus', 'Running — ' + (r.message || 'TV Mirror window opened'));
  } else {
    setStatusLine('#mirrorStatus', 'Failed: ' + (r.message || 'scrcpy did not start'));
    toast('Mirror failed', true);
  }
});

$('#btnMirrorStop').addEventListener('click', async () => {
  await tv.scrcpyStop();
  resetMirror('Stopped');
});

tv.onScrcpyExit((code, log) => {
  if (!state.mirrorRunning) return;
  resetMirror('Mirror closed (exit ' + code + ')' + (code ? ' — ' + String(log || '').trim().split(/\r?\n/).slice(-1) : ''));
});

function resetMirror(text) {
  state.mirrorRunning = false;
  $('#btnMirrorStart').disabled = false;
  $('#btnMirrorStop').disabled = true;
  setStatusLine('#mirrorStatus', text || 'Not running');
}

// ---------- PC -> TV cast ----------

async function refreshSources() {
  const sel = $('#castSource');
  setStatusLine('#castStatus', 'Loading capture sources…');
  const r = await tv.castSources();
  if (!r.ok) {
    setStatusLine('#castStatus', 'Error: ' + (r.message || 'could not list sources'));
    return;
  }
  sel.textContent = '';
  if (!r.sources.length) {
    setStatusLine('#castStatus', 'No screens or windows found');
    return;
  }
  for (const s of r.sources) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = (s.type === 'screen' ? '[Screen] ' : '[Window] ') + s.name;
    sel.appendChild(opt);
  }
  await selectSource(sel.value);
  setStatusLine('#castStatus', 'Ready — pick a source and press Start Cast');
}

async function selectSource(id) {
  state.lastSourceId = id;
  if (id) await tv.castSetSource(id);
}

$('#castSource').addEventListener('change', async (e) => {
  await selectSource(e.target.value);
  setStatusLine('#castStatus', 'Source selected');
});

$('#btnRefreshSources').addEventListener('click', refreshSources);

function stopCastLoop() {
  state.castRunning = false;
  if (state.castTimer) {
    clearTimeout(state.castTimer);
    state.castTimer = null;
  }
  if (state.castStream) {
    for (const t of state.castStream.getTracks()) {
      try {
        t.stop();
      } catch (_) {}
    }
    state.castStream = null;
  }
  const video = $('#castPreview');
  try {
    video.pause();
  } catch (_) {}
  video.srcObject = null;
}

function castButtons(running) {
  $('#btnCastStart').disabled = running;
  $('#btnCastStop').disabled = !running;
  $('#btnCastReopen').disabled = !running;
}

function startFrameLoop(video) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  const targetWidth = Number($('#castWidth').value) || 1280;
  const fps = Number($('#castFps').value) || 10;
  const quality = Number($('#castQuality').value) || 0.65;
  const interval = Math.round(1000 / fps);

  state.castRunning = true;

  const tick = async () => {
    if (!state.castRunning) return;
    const started = Date.now();
    try {
      const vw = video.videoWidth || 16;
      const vh = video.videoHeight || 9;
      const w = Math.min(targetWidth, vw);
      const h = Math.max(2, Math.round((w * vh) / vw));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && state.castRunning) {
        const bytes = await blob.arrayBuffer();
        tv.castFrame(bytes);
      }
    } catch (_) {
      // skip frame
    }
    if (!state.castRunning) return;
    const elapsed = Date.now() - started;
    state.castTimer = setTimeout(tick, Math.max(0, interval - elapsed));
  };
  tick();
}

$('#btnCastStart').addEventListener('click', async () => {
  const sourceId = $('#castSource').value;
  if (!sourceId) {
    toast('Refresh sources and choose a screen or window first', true);
    return;
  }
  if (sourceId !== state.lastSourceId) await selectSource(sourceId);

  // Call getDisplayMedia synchronously in the click handler so the user gesture is preserved.
  let streamPromise;
  try {
    streamPromise = navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  } catch (e) {
    setStatusLine('#castStatus', 'Capture error: ' + e.message);
    toast('Screen capture failed', true);
    return;
  }

  setStatusLine('#castStatus', 'Starting cast server…');
  const started = await tv.castStart();
  if (!started.ok) {
    setStatusLine('#castStatus', 'Server error: ' + (started.message || started.error || 'unknown'));
    toast('Could not start cast server', true);
    return;
  }
  state.castUrl = started.url || '';

  let stream;
  try {
    stream = await streamPromise;
  } catch (e) {
    setStatusLine('#castStatus', 'Capture error: ' + e.message);
    toast('Screen capture permission denied', true);
    await tv.castStop();
    return;
  }

  state.castStream = stream;
  const video = $('#castPreview');
  video.srcObject = stream;
  try {
    await video.play();
  } catch (_) {}
  startFrameLoop(video);
  castButtons(true);

  const openNote = started.opened
    ? 'Opened on TV'
    : 'Open the URL below on the TV (press "Reopen on TV")';
  setStatusLine('#castStatus', 'Casting — ' + state.castUrl + ' — ' + openNote);
  if (!started.opened) toast('Cast started, but TV browser did not open automatically', true);
});

$('#btnCastStop').addEventListener('click', async () => {
  stopCastLoop();
  await tv.castStop();
  castButtons(false);
  setStatusLine('#castStatus', 'Stopped');
});

$('#btnCastReopen').addEventListener('click', async () => {
  const r = await tv.castReopen();
  if (r.ok) toast('Reopened on TV');
  else toast('Could not open on TV: ' + (r.message || 'unknown'), true);
});

// ---------- tools ----------

function renderInfo() {
  const box = $('#infoGrid');
  if (!box) return;
  box.textContent = '';
  const info = state.info || {};
  const rows = [
    ['Status', state.connected ? 'Connected' : 'Disconnected'],
    ['Address', info.serial || $('#ipInput').value || '—'],
    ['Model', info.model || '—'],
    ['Brand', info.brand || '—'],
    ['Android', info.android || '—'],
    ['SDK', info.sdk || '—'],
    ['Display', info.size || '—'],
    ['Foreground', info.foreground || '—'],
  ];
  for (const [k, v] of rows) {
    const kd = document.createElement('div');
    kd.className = 'k';
    kd.textContent = k;
    const vd = document.createElement('div');
    vd.className = 'v';
    vd.textContent = v;
    box.appendChild(kd);
    box.appendChild(vd);
  }
}

async function refreshInfo() {
  await pollInfo();
}

$('#btnRefreshInfo').addEventListener('click', refreshInfo);

$('#btnPushFile').addEventListener('click', async () => {
  const r = await tv.pushFile();
  if (r.canceled) return;
  toast(r.ok ? 'File sent to TV: ' + (r.message || '/sdcard/Download') : 'Send failed: ' + (r.message || 'unknown'), !r.ok);
});

$('#btnReboot').addEventListener('click', async () => {
  if (!confirm('Reboot the TV now?')) return;
  const r = await tv.reboot('normal');
  if (r.ok) {
    toast('TV is rebooting — reconnect after it restarts');
    setStatus('busy', 'Rebooting…');
  } else {
    toast('Reboot failed: ' + (r.message || 'unknown'), true);
  }
});

$('#btnRecovery').addEventListener('click', async () => {
  if (!confirm('Reboot the TV into recovery mode?\n\nUse the TV remote/buttons to exit recovery. Only do this if you know why.')) return;
  const r = await tv.reboot('recovery');
  if (r.ok) {
    toast('TV rebooting into recovery');
    setStatus('busy', 'Rebooting to recovery…');
  } else {
    toast('Reboot failed: ' + (r.message || 'unknown'), true);
  }
});

$('#btnDisconnect').addEventListener('click', async () => {
  const r = await tv.disconnect();
  await pollInfo();
  toast('Disconnected' + (r.message ? ': ' + r.message : ''));
});

// ---------- init ----------

(async function init() {
  try {
    const cfg = await tv.getConfig();
    $('#ipInput').value = cfg.ip || '192.168.1.12:5555';
  } catch (_) {
    $('#ipInput').value = '192.168.1.12:5555';
  }
  renderApps();
  renderInfo();
  await pollInfo();
  if (state.connected) {
    loadApps();
  } else {
    // Try connecting once to the saved address.
    connect($('#ipInput').value);
  }
  setInterval(pollInfo, 5000);
})();
