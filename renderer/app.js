'use strict';

const $ = (id) => document.getElementById(id);
const PAGE_SIZE = 150;
const TYPE_LABEL = { video: '视频', image: '图片', audio: '音频' };
const TYPE_CHAR = { video: '视', image: '图', audio: '音' };

let indexData = { files: [], roots: [], updatedAt: null };
let settings = { roots: [], includeHidden: false, lastSort: 'name' };
let ui = { view: 'files', query: '', type: 'all', sort: 'name', visible: PAGE_SIZE };
let scanning = false;
let duplicateGroups = [];
let selectedPaths = new Set();
let previewState = null;
let previewToken = 0;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSize(bytes) {
  if (typeof bytes !== 'number' || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function formatDate(ms) {
  if (!ms) return '—';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

let toastTimer = null;
function toast(message, isError = false) {
  const element = $('toast');
  element.textContent = message;
  element.classList.toggle('error', isError);
  element.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.add('hidden'), 3200);
}

async function unwrap(promise) {
  try {
    const result = await promise;
    if (!result || !result.ok) {
      toast((result && result.error) || '操作失败', true);
      return null;
    }
    return result.data;
  } catch (error) {
    toast(error.message || '操作失败', true);
    return null;
  }
}

function persistSettings() {
  mediaApp.saveSettings(settings).catch(() => {});
}

function renderFolders() {
  const list = $('folder-list');
  if (!settings.roots.length) {
    list.innerHTML = '<div class="folder-empty">未添加扫描目录<br />点击 ＋ 或将文件夹拖入窗口</div>';
    return;
  }
  list.innerHTML = settings.roots.map((root, index) => {
    const parts = root.split(/[\\/]/).filter(Boolean);
    const name = parts[parts.length - 1] || root;
    return `<div class="folder-item" data-index="${index}">
      <span class="folder-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h5l2 2h9v10H4z" /></svg></span>
      <span class="folder-info">
        <span class="folder-name" title="${escapeHtml(root)}">${escapeHtml(name)}</span>
        <span class="folder-path" title="${escapeHtml(root)}">${escapeHtml(root)}</span>
      </span>
      <button class="folder-remove" data-remove="${index}" title="移除目录">×</button>
    </div>`;
  }).join('');
}

function renderStats() {
  const counts = { video: 0, image: 0, audio: 0 };
  for (const file of indexData.files) {
    if (counts[file.type] !== undefined) counts[file.type] += 1;
  }
  $('stat-total').textContent = indexData.files.length.toLocaleString('zh-CN');
  $('stat-video').textContent = counts.video.toLocaleString('zh-CN');
  $('stat-image').textContent = counts.image.toLocaleString('zh-CN');
  $('stat-audio').textContent = counts.audio.toLocaleString('zh-CN');
  $('scan-time').textContent = indexData.updatedAt
    ? `上次更新：${formatDate(new Date(indexData.updatedAt).getTime())}`
    : '尚未扫描';
  $('index-path').textContent = `索引文件：${window.__indexFile || ''}`;
  $('index-path').title = window.__indexFile || '';
}

function highlight(text, terms) {
  let result = escapeHtml(text);
  for (const term of terms) {
    const pattern = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(pattern, 'gi'), (match) => `<mark>${match}</mark>`);
  }
  return result;
}

function filteredFiles() {
  const terms = ui.query.toLowerCase().split(/\s+/).filter(Boolean);
  const files = indexData.files.filter((file) => {
    if (ui.type !== 'all' && file.type !== ui.type) return false;
    if (!terms.length) return true;
    const haystack = `${file.name} ${file.path}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });

  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
  if (ui.sort === 'mtime') {
    files.sort((a, b) => b.mtime - a.mtime || collator.compare(a.name, b.name));
  } else if (ui.sort === 'size') {
    files.sort((a, b) => b.size - a.size || collator.compare(a.name, b.name));
  } else if (ui.sort === 'path') {
    files.sort((a, b) => collator.compare(a.path, b.path));
  } else {
    files.sort((a, b) => collator.compare(a.name, b.name));
  }
  return files;
}

function renderResults() {
  const files = filteredFiles();
  const list = $('result-list');
  const empty = $('empty');
  $('result-count').innerHTML = `共 <strong>${files.length.toLocaleString('zh-CN')}</strong> 个结果 · 索引总计 ${indexData.files.length.toLocaleString('zh-CN')} 个文件`;

  if (!files.length) {
    list.innerHTML = '';
    empty.classList.add('show');
    const hasQuery = Boolean(ui.query.trim()) || ui.type !== 'all';
    $('empty-title').textContent = hasQuery ? '没有匹配的文件' : '还没有索引数据';
    $('empty-desc').textContent = hasQuery
      ? '换个关键词或类型筛选试试'
      : '在左侧添加文件夹，然后点击「扫描并更新索引」';
    $('load-more-wrap').classList.add('hidden');
    return;
  }

  empty.classList.remove('show');
  const terms = ui.query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = files.slice(0, ui.visible);
  list.innerHTML = shown.map((file) => `<div class="file-row" data-path="${escapeHtml(file.path)}">
    <div class="file-main">
      <span class="type-badge type-${escapeHtml(file.type)}">${TYPE_CHAR[file.type] || '文'}</span>
      <span class="file-text">
        <span class="file-name" title="${escapeHtml(file.name)}">${highlight(file.name, terms)}</span>
        <span class="file-path" title="${escapeHtml(file.dir || '')}">${escapeHtml(file.dir || '')}</span>
      </span>
    </div>
    <span class="file-type">${TYPE_LABEL[file.type] || file.type}</span>
    <span class="cell-muted">${formatSize(file.size)}</span>
    <span class="cell-muted">${formatDate(file.mtime)}</span>
    <span class="row-actions">
      <button class="row-btn" data-action="reveal" title="在文件夹中显示">定位</button>
    </span>
  </div>`).join('');

  $('load-more-wrap').classList.toggle('hidden', files.length <= ui.visible);
  if (files.length > ui.visible) {
    $('load-more').textContent = `加载更多（已显示 ${shown.length} / ${files.length}）`;
  }
}

function onProgress(progress) {
  if (progress.phase === 'walk') {
    $('scan-phase').textContent = '正在遍历目录…';
    $('scan-detail').textContent = `已遍历 ${progress.dirs || 0} 个目录`;
    $('scan-found').textContent = `已找到 ${progress.files || 0} 个媒体文件`;
    $('progress-fill').classList.add('indeterminate');
  } else {
    $('scan-phase').textContent = '正在读取文件信息…';
    const percent = progress.total ? Math.round((progress.files / progress.total) * 100) : 0;
    $('scan-detail').textContent = `已处理 ${progress.files || 0} / ${progress.total || 0} 个文件`;
    $('scan-found').textContent = `已找到 ${progress.found || 0} 个媒体文件`;
    $('progress-fill').classList.remove('indeterminate');
    $('progress-fill').style.width = `${Math.max(4, Math.min(100, percent))}%`;
  }
}

async function startScan() {
  if (scanning) return;
  if (!settings.roots.length) {
    toast('请先添加至少一个扫描目录', true);
    return;
  }
  scanning = true;
  $('scan-overlay').classList.remove('hidden');
  $('progress-fill').style.width = '12%';
  $('progress-fill').classList.add('indeterminate');
  $('scan-phase').textContent = '正在准备扫描…';
  $('scan-detail').textContent = '';
  $('scan-found').textContent = '';
  $('scan-btn').disabled = true;

  const data = await unwrap(mediaApp.startScan({
    roots: settings.roots,
    includeHidden: settings.includeHidden
  }));

  scanning = false;
  $('scan-overlay').classList.add('hidden');
  $('scan-btn').disabled = false;

  if (!data) return;
  if (data.cancelled) {
    toast('扫描已取消，索引未改动');
    return;
  }
  indexData = data.index;
  ui.visible = PAGE_SIZE;
  settings.roots = data.index.roots || settings.roots;
  renderFolders();
  renderStats();
  renderResults();
  await refreshDuplicates();
  const stats = data.stats || {};
  toast(`扫描完成：${stats.filesScanned !== undefined ? stats.filesScanned : indexData.files.length} 个文件，用时 ${((stats.durationMs || 0) / 1000).toFixed(1)} 秒`);
}

/* ---------------- 重复检查与预览 ---------------- */

async function refreshDuplicates() {
  const groups = await unwrap(mediaApp.findDuplicates());
  if (!groups) return;
  duplicateGroups = groups;
  const valid = new Set(groups.flatMap((group) => group.files.map((file) => file.path)));
  selectedPaths = new Set([...selectedPaths].filter((path) => valid.has(path)));
  $('dup-badge').textContent = groups.length;
  renderDuplicates();
}

function renderDuplicates() {
  const list = $('dup-list');
  const empty = $('dup-empty');
  $('dup-summary').textContent = `${duplicateGroups.length} 组 · 已选 ${selectedPaths.size} 个文件`;
  $('dup-delete').disabled = selectedPaths.size === 0;

  if (!duplicateGroups.length) {
    list.innerHTML = '';
    empty.classList.add('show');
    return;
  }
  empty.classList.remove('show');

  list.innerHTML = duplicateGroups.map((group) => {
    const selectedCount = group.files.filter((file) => selectedPaths.has(file.path)).length;
    const rows = group.files.map((file, index) => {
      const isSelected = selectedPaths.has(file.path);
      const thumb = file.type === 'image'
        ? `<div class="dup-thumb" data-image-path="${escapeHtml(file.path)}"></div>`
        : `<div class="dup-thumb"><span class="type-badge type-${escapeHtml(file.type)}" style="width:28px;height:28px">${TYPE_CHAR[file.type] || '文'}</span></div>`;
      return `<div class="dup-row ${isSelected ? 'selected' : ''}" data-group="${escapeHtml(group.key)}" data-index="${index}" data-path="${escapeHtml(file.path)}">
        <input type="checkbox" class="dup-check" ${isSelected ? 'checked' : ''} />
        ${thumb}
        <div class="dup-info">
          <div class="dup-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
          <div class="dup-path" title="${escapeHtml(file.dir || '')}">${escapeHtml(file.dir || '')}</div>
        </div>
        <span class="dup-size">${formatSize(file.size)}</span>
        <span class="dup-row-actions">
          <button class="btn btn-ghost" data-row-action="preview">预览</button>
          <button class="btn btn-ghost" data-row-action="open">打开</button>
          <button class="btn btn-ghost" data-row-action="reveal">定位</button>
        </span>
      </div>`;
    }).join('');

    return `<section class="dup-group" data-group="${escapeHtml(group.key)}">
      <header class="dup-group-head">
        <div class="dup-group-title">
          <span class="dup-id">${escapeHtml(group.label || group.id)}</span>
          <span class="tag tag-dup">${TYPE_LABEL[group.type] || group.type}</span>
          <span class="tag ${group.reason === 'same-name' ? 'tag-name' : ''}">${group.reason === 'same-name' ? (group.sameSize ? '同名同大小' : '文件名相同') : '番号归并'}</span>
          <span class="dup-desc">${group.count} 个文件 · 共 ${formatSize(group.totalSize)}${group.hasSegments ? ' · 含分段导出' : ''}</span>
        </div>
        <div class="dup-group-actions">
          <button class="btn btn-ghost" data-group-action="keep-first">保留第一个，选中其余</button>
          <button class="btn btn-ghost" data-group-action="clear">取消选择</button>
          <span class="dup-selected">已选 ${selectedCount}</span>
        </div>
      </header>
      ${rows}
    </section>`;
  }).join('');

  fillImageThumbs();
}

async function fillImageThumbs() {
  const nodes = Array.from(document.querySelectorAll('.dup-thumb[data-image-path]')).slice(0, 120);
  for (const node of nodes) {
    const url = await unwrap(mediaApp.fileUrl(node.dataset.imagePath));
    if (url && node.isConnected) node.innerHTML = `<img src="${escapeHtml(url)}" alt="">`;
  }
}

function refreshDupSelectionUI() {
  $('dup-summary').textContent = `${duplicateGroups.length} 组 · 已选 ${selectedPaths.size} 个文件`;
  $('dup-delete').disabled = selectedPaths.size === 0;

  document.querySelectorAll('.dup-group').forEach((section) => {
    const group = duplicateGroups.find((item) => item.key === section.dataset.group);
    if (!group) return;
    const count = group.files.filter((file) => selectedPaths.has(file.path)).length;
    const label = section.querySelector('.dup-selected');
    if (label) label.textContent = `已选 ${count}`;
  });

  document.querySelectorAll('.dup-row').forEach((row) => {
    const isSelected = selectedPaths.has(row.dataset.path);
    row.classList.toggle('selected', isSelected);
    const checkbox = row.querySelector('.dup-check');
    if (checkbox) checkbox.checked = isSelected;
  });
}

function shortNames(paths, limit = 8) {
  const names = paths.slice(0, limit).map((path) => path.split(/[\\/]/).pop());
  if (paths.length > limit) names.push(`…等共 ${paths.length} 个文件`);
  return names.join('\n');
}

async function trashPaths(paths) {
  if (!paths.length) return false;
  const result = await unwrap(mediaApp.trashFiles(paths));
  if (!result) return false;

  if (result.trashed.length) {
    const index = await unwrap(mediaApp.removeIndexedFiles(result.trashed));
    if (index) {
      indexData = index;
      renderStats();
      renderResults();
    }
    const trashed = new Set(result.trashed);
    selectedPaths = new Set([...selectedPaths].filter((path) => !trashed.has(path)));
    await refreshDuplicates();
  }

  if (result.errors.length) {
    toast(`${result.trashed.length} 个已移入废纸篓，${result.errors.length} 个失败：${result.errors[0].message}`, true);
  } else {
    toast(`已将 ${result.trashed.length} 个文件移到系统废纸篓（可恢复）`);
  }
  return result.trashed.length > 0;
}

async function deleteSelected() {
  const paths = [...selectedPaths];
  if (!paths.length) return;
  if (!window.confirm(`确定将选中的 ${paths.length} 个文件移到系统废纸篓吗？\n\n${shortNames(paths)}\n\n文件不会永久删除，仍可从废纸篓恢复。`)) return;
  await trashPaths(paths);
}

function currentPreviewFile() {
  if (!previewState) return null;
  const group = duplicateGroups.find((item) => item.key === previewState.groupKey);
  return group && group.files[previewState.index] ? group.files[previewState.index] : null;
}

function openPreview(groupKey, index) {
  previewState = { groupKey, index };
  $('preview-overlay').classList.remove('hidden');
  renderPreview();
}

function closePreview() {
  previewState = null;
  previewToken += 1;
  $('preview-overlay').classList.add('hidden');
  $('preview-media').innerHTML = '';
}

async function renderPreview() {
  if (!previewState) return;
  const group = duplicateGroups.find((item) => item.key === previewState.groupKey);
  if (!group) return closePreview();
  const file = group.files[previewState.index];
  if (!file) return closePreview();

  const token = ++previewToken;
  $('preview-title').textContent = file.name;
  $('preview-subtitle').textContent = `${TYPE_LABEL[file.type] || file.type} · ${group.label || group.id} · 第 ${previewState.index + 1}/${group.count} 项`;
  $('preview-meta').textContent = `${file.path} · ${formatSize(file.size)} · 修改于 ${formatDate(file.mtime)}`;

  const media = $('preview-media');
  media.innerHTML = '<div class="preview-audio-art">正在加载预览…</div>';
  const url = await unwrap(mediaApp.fileUrl(file.path));
  if (!url || token !== previewToken || !previewState) return;

  if (file.type === 'image') {
    media.innerHTML = `<img src="${escapeHtml(url)}" alt="${escapeHtml(file.name)}">`;
  } else if (file.type === 'video') {
    media.innerHTML = `<video controls preload="metadata" src="${escapeHtml(url)}"></video>`;
  } else {
    media.innerHTML = `<div class="preview-audio-art">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 18V5l11-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="17" cy="16" r="3" />
      </svg>
      <span>${escapeHtml(file.name)}</span>
      <audio controls src="${escapeHtml(url)}"></audio>
    </div>`;
  }
}

function previewStep(delta) {
  if (!previewState) return;
  const group = duplicateGroups.find((item) => item.key === previewState.groupKey);
  if (!group || !group.count) return;
  previewState.index = (previewState.index + delta + group.count) % group.count;
  renderPreview();
}

function addFolders(paths) {
  const added = [];
  for (const folder of paths) {
    if (typeof folder !== 'string' || !folder) continue;
    if (!settings.roots.includes(folder)) {
      settings.roots.push(folder);
      added.push(folder);
    }
  }
  if (added.length) {
    persistSettings();
    renderFolders();
    toast(`已添加 ${added.length} 个目录，点击扫描开始建立索引`);
  } else if (paths.length) {
    toast('这些目录已在扫描列表中');
  }
  return added;
}

function parentOf(filePath) {
  const trimmed = String(filePath).replace(/[\\/]+$/, '');
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return index > 0 ? trimmed.slice(0, index) : trimmed;
}

function safePathForFile(file) {
  if (!file) return '';
  try { return mediaApp.pathForFile(file) || ''; } catch (_) { return ''; }
}

// 兜底：若目录本身拿不到路径，则用目录内第一个文件的路径反推父目录
function pathFromDirectoryEntry(entry) {
  return new Promise((resolve) => {
    try {
      entry.createReader().readEntries(async (children) => {
        for (const child of children || []) {
          if (!child.isFile) continue;
          const childFile = await new Promise((done) => {
            try { child.file(done, () => done(null)); } catch (_) { done(null); }
          });
          const childPath = safePathForFile(childFile);
          if (childPath) {
            resolve(parentOf(childPath));
            return;
          }
        }
        resolve('');
      }, () => resolve(''));
    } catch (_) {
      resolve('');
    }
  });
}

async function pathsFromDataTransfer(dataTransfer) {
  const paths = [];
  const items = Array.from(dataTransfer.items || []);

  for (const item of items) {
    if (!item || item.kind !== 'file') continue;

    let file = null;
    let entry = null;
    try { file = item.getAsFile && item.getAsFile(); } catch (_) { /* ignore */ }
    try { entry = item.webkitGetAsEntry && item.webkitGetAsEntry(); } catch (_) { /* ignore */ }

    let filePath = safePathForFile(file);
    if (!filePath && file && file.path) filePath = file.path;

    if (entry && entry.isDirectory) {
      const directoryPath = filePath || await pathFromDirectoryEntry(entry);
      if (directoryPath) paths.push(directoryPath);
      continue;
    }

    if (!entry && file && !file.name.includes('.') && file.size === 0) {
      // 某些平台不会返回目录 entry，按无扩展名的空 File 识别为目录
      if (filePath) paths.push(filePath);
      continue;
    }

    // 拖入媒体文件时，添加它所在的目录
    if (filePath) paths.push(parentOf(filePath));
  }

  return Array.from(new Set(paths));
}

function setupDragAndDrop() {
  let dragDepth = 0;
  const hasFiles = (event) => Array.from((event.dataTransfer && event.dataTransfer.types) || []).includes('Files');

  document.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    $('drop-overlay').classList.remove('hidden');
  });

  document.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });

  document.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) $('drop-overlay').classList.add('hidden');
  });

  document.addEventListener('drop', async (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    $('drop-overlay').classList.add('hidden');
    const paths = await pathsFromDataTransfer(event.dataTransfer);
    if (paths.length) addFolders(paths);
    else toast('无法读取拖入项的路径，请改用左上角 ＋ 添加目录', true);
  });
}

async function init() {
  const data = await unwrap(mediaApp.ready());
  if (!data) return;
  indexData = data.index || indexData;
  settings = data.settings || settings;
  window.__indexFile = data.dataDir || '';
  ui.sort = settings.lastSort || 'name';
  $('sort').value = ui.sort;
  $('hidden-toggle').checked = Boolean(settings.includeHidden);
  if (/Mac/i.test(navigator.platform)) $('search-shortcut').textContent = '⌘F';
  else $('search-shortcut').textContent = 'Ctrl F';

  mediaApp.onScanProgress(onProgress);
  renderFolders();
  renderStats();
  renderResults();
  await refreshDuplicates();

  document.querySelector('.view-tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('.view-tab');
    if (!tab) return;
    ui.view = tab.dataset.view;
    document.querySelectorAll('.view-tab').forEach((node) => node.classList.toggle('active', node === tab));
    $('files-view').classList.toggle('hidden', ui.view !== 'files');
    $('duplicates-view').classList.toggle('hidden', ui.view !== 'duplicates');
    if (ui.view === 'duplicates') refreshDuplicates();
  });

  $('add-folder').addEventListener('click', async () => {
    const folders = (await unwrap(mediaApp.chooseFolders())) || [];
    if (folders.length) addFolders(folders);
  });

  setupDragAndDrop();

  $('folder-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-remove]');
    if (!button) return;
    const index = Number(button.dataset.remove);
    settings.roots.splice(index, 1);
    persistSettings();
    renderFolders();
  });

  $('scan-btn').addEventListener('click', startScan);
  $('cancel-scan').addEventListener('click', () => mediaApp.cancelScan().catch(() => {}));

  $('hidden-toggle').addEventListener('change', (event) => {
    settings.includeHidden = event.target.checked;
    persistSettings();
  });

  let searchTimer = null;
  $('search').addEventListener('input', (event) => {
    clearTimeout(searchTimer);
    const value = event.target.value;
    searchTimer = setTimeout(() => {
      ui.query = value;
      ui.visible = PAGE_SIZE;
      renderResults();
    }, 100);
  });

  $('type-filters').addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    ui.type = chip.dataset.type;
    ui.visible = PAGE_SIZE;
    document.querySelectorAll('.chip').forEach((node) => node.classList.toggle('active', node === chip));
    renderResults();
  });

  $('sort').addEventListener('change', (event) => {
    ui.sort = event.target.value;
    settings.lastSort = ui.sort;
    persistSettings();
    renderResults();
  });

  $('result-list').addEventListener('click', async (event) => {
    const row = event.target.closest('.file-row');
    if (!row) return;
    const filePath = row.dataset.path;
    if (event.target.closest('[data-action="reveal"]')) {
      await unwrap(mediaApp.revealFile(filePath));
      return;
    }
    await unwrap(mediaApp.openFile(filePath));
  });

  $('load-more').addEventListener('click', () => {
    ui.visible += PAGE_SIZE;
    renderResults();
  });

  $('dup-list').addEventListener('change', (event) => {
    if (!event.target.matches('.dup-check')) return;
    const row = event.target.closest('.dup-row');
    if (!row) return;
    if (event.target.checked) selectedPaths.add(row.dataset.path);
    else selectedPaths.delete(row.dataset.path);
    refreshDupSelectionUI();
  });

  $('dup-list').addEventListener('click', async (event) => {
    const groupButton = event.target.closest('[data-group-action]');
    if (groupButton) {
      const section = groupButton.closest('.dup-group');
      const group = duplicateGroups.find((item) => item.key === section.dataset.group);
      if (!group) return;
      if (groupButton.dataset.groupAction === 'keep-first') {
        group.files.slice(1).forEach((file) => selectedPaths.add(file.path));
      } else {
        group.files.forEach((file) => selectedPaths.delete(file.path));
      }
      refreshDupSelectionUI();
      return;
    }

    const rowButton = event.target.closest('[data-row-action]');
    if (rowButton) {
      const row = rowButton.closest('.dup-row');
      const group = duplicateGroups.find((item) => item.key === row.dataset.group);
      const file = group && group.files[Number(row.dataset.index)];
      if (!file) return;
      if (rowButton.dataset.rowAction === 'preview') openPreview(group.key, Number(row.dataset.index));
      else if (rowButton.dataset.rowAction === 'open') await unwrap(mediaApp.openFile(file.path));
      else if (rowButton.dataset.rowAction === 'reveal') await unwrap(mediaApp.revealFile(file.path));
      return;
    }

    if (event.target.closest('.dup-check')) return;
    const row = event.target.closest('.dup-row');
    if (!row) return;
    if (selectedPaths.has(row.dataset.path)) selectedPaths.delete(row.dataset.path);
    else selectedPaths.add(row.dataset.path);
    refreshDupSelectionUI();
  });

  $('dup-delete').addEventListener('click', deleteSelected);

  $('preview-close').addEventListener('click', closePreview);
  $('preview-prev').addEventListener('click', () => previewStep(-1));
  $('preview-next').addEventListener('click', () => previewStep(1));
  $('preview-open').addEventListener('click', async () => {
    const file = currentPreviewFile();
    if (file) await unwrap(mediaApp.openFile(file.path));
  });
  $('preview-reveal').addEventListener('click', async () => {
    const file = currentPreviewFile();
    if (file) await unwrap(mediaApp.revealFile(file.path));
  });
  $('preview-trash').addEventListener('click', async () => {
    const file = currentPreviewFile();
    if (!file) return;
    if (!window.confirm(`确定将「${file.name}」移到系统废纸篓吗？可从废纸篓恢复。`)) return;
    const done = await trashPaths([file.path]);
    if (done) closePreview();
  });
  $('preview-overlay').addEventListener('click', (event) => {
    if (event.target === $('preview-overlay')) closePreview();
  });

  $('export-btn').addEventListener('click', async () => {
    const data = await unwrap(mediaApp.exportIndex());
    if (data && !data.canceled) toast(`已导出 ${data.count} 条记录到 ${data.filePath}`);
  });

  $('import-btn').addEventListener('click', async () => {
    const data = await unwrap(mediaApp.importIndex());
    if (!data || data.canceled) return;
    indexData = data.index;
    settings.roots = indexData.roots || settings.roots;
    persistSettings();
    renderFolders();
    renderStats();
    renderResults();
    await refreshDuplicates();
    toast(`已导入 ${indexData.files.length} 条记录`);
  });

  $('clear-btn').addEventListener('click', async () => {
    if (!indexData.files.length) return;
    if (!window.confirm(`确定清空当前 ${indexData.files.length} 条索引记录吗？此操作不会删除磁盘上的文件。`)) return;
    const data = await unwrap(mediaApp.clearIndex());
    if (!data) return;
    indexData = data;
    renderStats();
    renderResults();
    await refreshDuplicates();
    toast('索引已清空');
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && previewState) {
      closePreview();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      $('search').focus();
      $('search').select();
    }
    if (event.key === 'Escape' && document.activeElement === $('search')) {
      $('search').value = '';
      ui.query = '';
      ui.visible = PAGE_SIZE;
      renderResults();
      $('search').blur();
    }
  });
}

init();
