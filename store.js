'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { app } = require('electron');

const INDEX_VERSION = 1;
const INDEX_FILE = 'media-index.json';
const SETTINGS_FILE = 'settings.json';

let customDataDir = null;

function dataDir() {
  if (customDataDir) return customDataDir;
  return app.getPath('userData');
}

function indexFile() {
  return path.join(dataDir(), INDEX_FILE);
}

function settingsFile() {
  return path.join(dataDir(), SETTINGS_FILE);
}

function emptyIndex() {
  return { version: INDEX_VERSION, updatedAt: null, roots: [], files: [] };
}

function defaultSettings() {
  return { roots: [], includeHidden: false, lastSort: 'name' };
}

async function readJson(file, fallback) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return fallback;
    throw error;
  }
}

async function atomicWrite(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(temporary, JSON.stringify(value, null, 2), 'utf8');
  await fsp.rename(temporary, file);
}

async function loadIndex() {
  const data = await readJson(indexFile(), emptyIndex());
  return {
    version: INDEX_VERSION,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
    roots: Array.isArray(data.roots) ? data.roots.filter((item) => typeof item === 'string') : [],
    files: Array.isArray(data.files) ? data.files.filter(isValidFile) : []
  };
}

function isValidFile(item) {
  return item && typeof item.id === 'string' && typeof item.path === 'string' &&
    typeof item.name === 'string' && typeof item.type === 'string' &&
    typeof item.size === 'number' && typeof item.mtime === 'number';
}

async function saveIndex({ roots, files }) {
  const payload = {
    version: INDEX_VERSION,
    updatedAt: new Date().toISOString(),
    roots: Array.isArray(roots) ? roots : [],
    files: Array.isArray(files) ? files.filter(isValidFile) : []
  };
  await atomicWrite(indexFile(), payload);
  return payload;
}

async function clearIndex() {
  await saveIndex({ roots: [], files: [] });
  return loadIndex();
}

async function loadSettings() {
  const data = await readJson(settingsFile(), defaultSettings());
  return {
    roots: Array.isArray(data.roots) ? data.roots.filter((item) => typeof item === 'string') : [],
    includeHidden: Boolean(data.includeHidden),
    lastSort: typeof data.lastSort === 'string' ? data.lastSort : 'name'
  };
}

async function saveSettings(settings = {}) {
  const payload = {
    ...defaultSettings(),
    ...settings,
    roots: Array.isArray(settings.roots) ? settings.roots : []
  };
  await atomicWrite(settingsFile(), payload);
  return payload;
}

function normalizeImported(payload) {
  if (!payload || !Array.isArray(payload.files)) {
    throw new Error('文件不是有效的媒体索引 JSON');
  }
  const files = payload.files.filter(isValidFile).map((item) => ({
    ...item,
    id: typeof item.id === 'string' ? item.id : item.path,
    dir: typeof item.dir === 'string' ? item.dir : path.dirname(item.path),
    ext: typeof item.ext === 'string' ? item.ext : path.extname(item.path).slice(1).toLowerCase()
  }));
  return {
    version: INDEX_VERSION,
    updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : new Date().toISOString(),
    roots: Array.isArray(payload.roots) ? payload.roots.filter((item) => typeof item === 'string') : [],
    files
  };
}

function setDataDir(dir) {
  customDataDir = dir;
}

module.exports = {
  INDEX_VERSION,
  emptyIndex,
  defaultSettings,
  loadIndex,
  saveIndex,
  clearIndex,
  loadSettings,
  saveSettings,
  normalizeImported,
  indexFile,
  setDataDir
};
