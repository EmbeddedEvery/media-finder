'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload);

contextBridge.exposeInMainWorld('mediaApp', {
  ready: () => invoke('app:ready'),
  chooseFolders: () => invoke('dialog:folders'),
  saveSettings: (settings) => invoke('settings:save', settings),
  startScan: (options) => invoke('scan:start', options),
  cancelScan: () => invoke('scan:cancel'),
  clearIndex: () => invoke('index:clear'),
  findDuplicates: () => invoke('duplicates:find'),
  exportIndex: () => invoke('index:export'),
  importIndex: () => invoke('index:import'),
  openFile: (filePath) => invoke('file:open', filePath),
  revealFile: (filePath) => invoke('file:reveal', filePath),
  fileUrl: (filePath) => invoke('file:url', filePath),
  trashFiles: (paths) => invoke('file:trash', paths),
  moveFiles: (paths) => invoke('file:move', paths),
  removeIndexedFiles: (paths) => invoke('index:removeFiles', paths),
  pathForFile: (file) => webUtils.getPathForFile(file),
  onScanProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('scan:progress', listener);
    return () => ipcRenderer.removeListener('scan:progress', listener);
  }
});
