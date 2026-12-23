'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tv', {
  // config
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),

  // connection / device
  connect: (ip) => ipcRenderer.invoke('tv:connect', ip),
  disconnect: () => ipcRenderer.invoke('tv:disconnect'),
  info: () => ipcRenderer.invoke('tv:info'),

  // remote
  key: (code) => ipcRenderer.invoke('tv:key', code),
  text: (text) => ipcRenderer.invoke('tv:text', text),

  // apps
  apps: () => ipcRenderer.invoke('tv:apps'),
  launch: (pkg) => ipcRenderer.invoke('tv:launch', pkg),
  stopApp: (pkg) => ipcRenderer.invoke('tv:stop', pkg),
  disableApp: (pkg) => ipcRenderer.invoke('tv:disable', pkg),
  enableApp: (pkg) => ipcRenderer.invoke('tv:enable', pkg),
  installApk: () => ipcRenderer.invoke('tv:installApk'),

  // tools
  pushFile: () => ipcRenderer.invoke('tv:pushFile'),
  screenshot: () => ipcRenderer.invoke('tv:screenshot'),
  savePng: (dataUrl) => ipcRenderer.invoke('screenshot:save', { dataUrl }),
  reboot: (mode) => ipcRenderer.invoke('tv:reboot', mode),

  // TV -> PC (scrcpy)
  scrcpyStart: (opts) => ipcRenderer.invoke('scrcpy:start', opts),
  scrcpyStop: () => ipcRenderer.invoke('scrcpy:stop'),
  onScrcpyExit: (cb) => ipcRenderer.on('scrcpy:exit', (_e, code, log) => cb(code, log)),

  // PC -> TV (cast)
  castSources: () => ipcRenderer.invoke('cast:sources'),
  castSetSource: (id) => ipcRenderer.invoke('cast:setSource', id),
  castStart: () => ipcRenderer.invoke('cast:start'),
  castStop: () => ipcRenderer.invoke('cast:stop'),
  castReopen: () => ipcRenderer.invoke('cast:reopen'),
  castFrame: (bytes) => ipcRenderer.send('cast:frame', bytes),
});
