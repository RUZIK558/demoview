'use strict';

const { contextBridge, ipcRenderer, webUtils, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');

let mapsCache = null;

function readMaps() {
  if (!mapsCache) {
    try {
      mapsCache = JSON.parse(fs.readFileSync(path.join(__dirname, 'maps.json'), 'utf8'));
    } catch (e) {
      mapsCache = {};
    }
  }
  return mapsCache;
}

contextBridge.exposeInMainWorld('api', {
  init: () => ipcRenderer.invoke('app:init'),
  getMaps: () => readMaps(),
  pickDemo: () => ipcRenderer.invoke('demo:pick'),
  loadDemo: demoPath => ipcRenderer.invoke('demo:load', demoPath),
  loadGrenades: demoPath => ipcRenderer.invoke('demo:grenades', demoPath),
  cancel: () => ipcRenderer.invoke('demo:cancel'),
  clearRecents: () => ipcRenderer.invoke('recents:clear'),
  addRecent: demoPath => ipcRenderer.invoke('recents:add', demoPath),
  loadBookmarks: demoPath => ipcRenderer.invoke('bookmarks:load', demoPath),
  saveBookmarks: (demoPath, items) => ipcRenderer.invoke('bookmarks:save', demoPath, items),
  openPath: target => ipcRenderer.invoke('shell:openPath', target),
  showItem: target => ipcRenderer.invoke('shell:showItem', target),
  detectCS2: () => ipcRenderer.invoke('cs2:detect'),
  watchInCS2: (demoPath, opts) => ipcRenderer.invoke('cs2:watch', demoPath, opts || {}),
  copyText: text => {
    try {
      clipboard.writeText(String(text == null ? '' : text));
      return true;
    } catch (e) {
      return false;
    }
  },
  onProgress: cb => {
    const handler = (_ev, msg) => cb(msg);
    ipcRenderer.on('parse:progress', handler);
    return () => ipcRenderer.removeListener('parse:progress', handler);
  },
  pathForFile: file => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch (e) {
      return '';
    }
  },
});
