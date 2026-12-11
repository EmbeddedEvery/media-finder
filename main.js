'use strict';

const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { pathToFileURL } = require('node:url');

const { scanRoots } = require('./scanner');
const { findDuplicates } = require('./duplicates');
const store = require('./store');

let mainWindow = null;
let activeScanToken = 0;

// 可选：通过环境变量指定数据目录，便于便携使用或多实例测试
if (process.env.MEDIA_FINDER_USER_DATA) {
  app.setPath('userData', process.env.MEDIA_FINDER_USER_DATA);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: '媒体文件管理器',
    backgroundColor: '#f5f7fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

function reply(handler) {
  return async (event, ...args) => {
    try {
      const data = await handler(event, ...args);
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
  };
}

ipcMain.handle('app:ready', reply(async () => ({
  index: await store.loadIndex(),
  settings: await store.loadSettings(),
  dataDir: store.indexFile(),
  platform: process.platform
})));

ipcMain.handle('dialog:folders', reply(async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择要扫描的文件夹',
    properties: ['openDirectory', 'multiSelections', 'showHiddenFiles']
  });
  return result.canceled ? [] : result.filePaths;
}));

ipcMain.handle('settings:save', reply(async (_event, settings) => store.saveSettings(settings)));

ipcMain.handle('scan:start', reply(async (_event, { roots, includeHidden }) => {
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new Error('请先添加至少一个扫描目录');
  }

  const token = ++activeScanToken;
  const existing = (await store.loadIndex()).files;
  let lastProgress = 0;

  const result = await scanRoots(roots, existing, {
    includeHidden: Boolean(includeHidden),
    shouldCancel: () => token !== activeScanToken,
    onProgress: (progress) => {
      const now = Date.now();
      if (now - lastProgress < 80) return;
      lastProgress = now;
      if (token === activeScanToken && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('scan:progress', progress);
      }
    }
  });

  if (result.cancelled || token !== activeScanToken) {
    return { cancelled: true };
  }

  const index = await store.saveIndex({ roots, files: result.files });
  await store.saveSettings({ roots, includeHidden: Boolean(includeHidden) });
  return { index, stats: result };
}));

ipcMain.handle('scan:cancel', reply(async () => {
  activeScanToken += 1;
  return true;
}));

ipcMain.handle('index:clear', reply(async () => store.clearIndex()));

ipcMain.handle('index:export', reply(async () => {
  const index = await store.loadIndex();
  const stamp = new Date().toISOString().slice(0, 10);
  const result = await dialog.showSaveDialog(mainWindow, {
    title: '导出离线索引',
    defaultPath: `media-index-${stamp}.json`,
    filters: [{ name: 'JSON 索引', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  await fsp.writeFile(result.filePath, JSON.stringify(index, null, 2), 'utf8');
  return { filePath: result.filePath, count: index.files.length };
}));

ipcMain.handle('index:import', reply(async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '导入离线索引',
    properties: ['openFile'],
    filters: [{ name: 'JSON 索引', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePaths.length) return { canceled: true };

  const raw = await fsp.readFile(result.filePaths[0], 'utf8');
  const index = store.normalizeImported(JSON.parse(raw));
  await store.saveIndex(index);
  if (index.roots.length) {
    const settings = await store.loadSettings();
    await store.saveSettings({ ...settings, roots: index.roots });
  }
  return { index };
}));

ipcMain.handle('file:open', reply(async (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) throw new Error('无效的文件路径');
  const error = await shell.openPath(filePath);
  if (error) throw new Error(error);
  return true;
}));

ipcMain.handle('file:reveal', reply(async (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) throw new Error('无效的文件路径');
  await shell.showItemInFolder(filePath);
  return true;
}));

ipcMain.handle('file:url', reply(async (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) throw new Error('无效的文件路径');
  return pathToFileURL(filePath).href;
}));

// 只移入系统废纸篓，不做永久删除；失败项单独返回，避免中断整批操作
ipcMain.handle('file:trash', reply(async (_event, paths) => {
  if (!Array.isArray(paths) || !paths.length) throw new Error('没有选中的文件');
  const trashed = [];
  const errors = [];
  for (const filePath of paths) {
    if (typeof filePath !== 'string' || !filePath) continue;
    try {
      await shell.trashItem(filePath);
      trashed.push(filePath);
    } catch (error) {
      errors.push({ path: filePath, message: error && error.message ? error.message : String(error) });
    }
  }
  return { trashed, errors };
}));

ipcMain.handle('duplicates:find', reply(async () => {
  const index = await store.loadIndex();
  return findDuplicates(index.files);
}));

ipcMain.handle('index:removeFiles', reply(async (_event, paths) => {
  const removed = new Set(Array.isArray(paths) ? paths : []);
  const current = await store.loadIndex();
  const files = current.files.filter((file) => !removed.has(file.path));
  return store.saveIndex({ roots: current.roots, files });
}));
