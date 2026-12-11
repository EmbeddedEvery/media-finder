'use strict';

const { app, BrowserWindow, dialog, ipcMain, protocol, net, shell } = require('electron');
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

// 自定义协议必须在 app.ready 之前声明为特权 scheme，否则渲染进程无法 fetch/加载媒体
protocol.registerSchemesAsPrivileged([{
  scheme: 'media',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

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
  // 渲染进程用 <video> 取中间帧时，需要一个带 CORS 头的同源通道，
  // 否则 canvas 会被 file:// 媒体污染，无法读取像素。
  protocol.handle('media', async (request) => {
    const filePath = new URL(request.url).searchParams.get('path');
    if (!filePath) return new Response('缺少 path 参数', { status: 400 });
    try {
      const headers = new Headers();
      const range = request.headers.get('range');
      if (range) headers.set('Range', range);
      const response = await net.fetch(pathToFileURL(filePath).href, { headers });
      const responseHeaders = new Headers(response.headers);
      responseHeaders.set('Access-Control-Allow-Origin', '*');
      responseHeaders.set('Accept-Ranges', 'bytes');
      return new Response(response.body, { status: response.status, headers: responseHeaders });
    } catch (error) {
      return new Response(error && error.message ? error.message : String(error), { status: 500 });
    }
  });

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

ipcMain.handle('file:move', reply(async (_event, paths) => {
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : [];
  if (!list.length) return { canceled: true, moved: [], failed: [] };

  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: '选择移动目标文件夹',
    properties: ['openDirectory', 'createDirectory']
  });
  if (canceled || !filePaths.length) return { canceled: true, moved: [], failed: [] };

  const targetDir = filePaths[0];
  const moved = [];
  const failed = [];

  for (const filePath of list) {
    const destPath = path.join(targetDir, path.basename(filePath));
    if (destPath === filePath) {
      moved.push({ from: filePath, to: destPath });
      continue;
    }
    try {
      if (fs.existsSync(destPath)) {
        failed.push({ path: filePath, error: '目标目录已存在同名文件' });
        continue;
      }
      try {
        await fs.promises.rename(filePath, destPath);
      } catch (err) {
        if (err && err.code === 'EXDEV') {
          await fs.promises.copyFile(filePath, destPath);
          await fs.promises.unlink(filePath);
        } else {
          throw err;
        }
      }
      moved.push({ from: filePath, to: destPath });
    } catch (error) {
      failed.push({ path: filePath, error: error && error.message ? error.message : String(error) });
    }
  }

  return { canceled: false, targetDir, moved, failed };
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
