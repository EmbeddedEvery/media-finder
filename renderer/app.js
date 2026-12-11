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
let frameCache = new Map();
let autoCompareToken = 0;
let autoCompareRunning = false;
let overlayMode = 'scan';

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

function formatDuration(ms) {
  const seconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`;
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

let activePlayerFile = null;
let playerToken = 0;

function updateSearchSelectionUI() {
  const files = filteredFiles();
  const count = selectedPaths.size;
  $('search-selected-count').textContent = `已选 ${count} 项`;
  $('search-move-selected').disabled = count === 0;
  $('search-trash-selected').disabled = count === 0;
  const selectAll = $('search-select-all');
  if (selectAll) {
    selectAll.checked = files.length > 0 && files.every((file) => selectedPaths.has(file.path));
    selectAll.indeterminate = count > 0 && !selectAll.checked;
  }
}

async function openSearchPlayer(file) {
  if (!file) return;
  activePlayerFile = file;
  const token = ++playerToken;
  $('search-player').classList.remove('hidden');
  $('player-resizer').classList.remove('hidden');
  $('player-title').textContent = file.name;
  $('player-subtitle').textContent = `${TYPE_LABEL[file.type] || file.type} · ${formatSize(file.size)}`;
  $('player-meta').textContent = `${file.path}\n修改于 ${formatDate(file.mtime)}`;

  document.querySelectorAll('#result-list .file-row').forEach((row) => {
    row.classList.toggle('active-playing', row.dataset.path === file.path);
  });

  const media = $('player-media');
  media.innerHTML = '<div class="preview-audio-art">正在加载…</div>';
  const url = await unwrap(mediaApp.fileUrl(file.path));
  if (!url || token !== playerToken || !activePlayerFile) return;

  if (file.type === 'video') {
    media.innerHTML = `<video controls autoplay preload="metadata" src="${escapeHtml(url)}"></video>`;
  } else if (file.type === 'image') {
    media.innerHTML = `<img src="${escapeHtml(url)}" alt="${escapeHtml(file.name)}">`;
  } else {
    media.innerHTML = `<audio controls autoplay src="${escapeHtml(url)}"></audio>`;
  }
}

function closeSearchPlayer() {
  activePlayerFile = null;
  playerToken += 1;
  $('search-player').classList.add('hidden');
  $('player-resizer').classList.add('hidden');
  $('player-media').innerHTML = '';
  document.querySelectorAll('#result-list .file-row.active-playing').forEach((row) => {
    row.classList.remove('active-playing');
  });
}

async function movePaths(paths) {
  if (!paths.length) return false;
  const result = await unwrap(mediaApp.moveFiles(paths));
  if (!result || result.canceled) return false;

  const movedFrom = result.moved.map((item) => item.from);
  if (movedFrom.length) {
    const index = await unwrap(mediaApp.removeIndexedFiles(movedFrom));
    if (index) {
      indexData = index;
      renderStats();
      renderResults();
    }
    const movedSet = new Set(movedFrom);
    selectedPaths = new Set([...selectedPaths].filter((p) => !movedSet.has(p)));
    if (activePlayerFile && movedSet.has(activePlayerFile.path)) closeSearchPlayer();
    updateSearchSelectionUI();
    await refreshDuplicates();
  }

  if (result.failed.length) {
    toast(`已移动 ${movedFrom.length} 个文件，${result.failed.length} 个失败`, true);
  } else if (movedFrom.length) {
    toast(`已移动 ${movedFrom.length} 个文件到 ${result.targetDir}`);
  }
  return movedFrom.length > 0;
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
  list.innerHTML = shown.map((file) => {
    const checked = selectedPaths.has(file.path) ? 'checked' : '';
    const active = activePlayerFile && activePlayerFile.path === file.path ? 'active-playing' : '';
    return `<div class="file-row ${active}" data-path="${escapeHtml(file.path)}">
    <span class="row-check"><input type="checkbox" class="row-check-input" ${checked} aria-label="选择文件" /></span>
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
  </div>`;
  }).join('');

  $('load-more-wrap').classList.toggle('hidden', files.length <= ui.visible);
  if (files.length > ui.visible) {
    $('load-more').textContent = `加载更多（已显示 ${shown.length} / ${files.length}）`;
  }
  updateSearchSelectionUI();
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
  overlayMode = 'scan';
  $('cancel-scan').textContent = '取消扫描';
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
  autoCompareToken += 1;
  const groups = await unwrap(mediaApp.findDuplicates());
  if (!groups) return;
  frameCache.clear();
  duplicateGroups = groups;
  $('dup-badge').textContent = groups.length;
  renderDuplicates();
  if (ui.view === 'duplicates') runAutoFrameComparison();
}

function updateDupStatus(text) {
  const node = $('dup-status');
  if (node) node.textContent = text;
}

function removeGroupFromUI(groupKey) {
  const section = Array.from(document.querySelectorAll('.dup-group')).find((el) => el.dataset.group === groupKey);
  if (section) section.remove();
  $('dup-badge').textContent = duplicateGroups.length;
  $('dup-summary').textContent = `${duplicateGroups.length} 组 · 点击任意文件直接打开`;
  if (!duplicateGroups.length) $('dup-empty').classList.add('show');
}

function updateGroupFrameUI(group) {
  const section = Array.from(document.querySelectorAll('.dup-group')).find((el) => el.dataset.group === group.key);
  if (!section) return;
  const frameInfo = frameCache.get(group.key);
  if (!frameInfo) return;

  const tagNode = section.querySelector('.dup-group-title .tag-frame, .dup-group-title .tag-frame-ok');
  if (tagNode) {
    tagNode.className = `tag ${frameInfo.similar.length ? 'tag-frame' : 'tag-frame-ok'}`;
    tagNode.textContent = frameInfo.similar.length ? `${frameInfo.similar.length} 组画面相似` : '画面均不同';
  }

  const descNode = section.querySelector('.dup-desc');
  if (descNode) {
    const frameDesc = ` · 帧比对 ${formatDuration(frameInfo.stats.durationMs)}${frameInfo.stats.errors ? `，${frameInfo.stats.errors} 个失败` : ''}`;
    descNode.textContent = `${group.count} 个文件 · 共 ${formatSize(group.totalSize)}${group.hasSegments ? ' · 含分段导出' : ''}${frameDesc}`;
  }

  const keepPaths = new Set(group.files.map((file) => file.path));
  let nextIndex = 0;
  section.querySelectorAll('.dup-row').forEach((row) => {
    if (!keepPaths.has(row.dataset.path)) {
      row.remove();
      return;
    }
    row.dataset.index = String(nextIndex);
    const file = group.files[nextIndex];
    const badge = row.querySelector('.frame-badge');
    if (file && badge) badge.outerHTML = frameBadge(group, file);
    nextIndex += 1;
  });
}

async function runAutoFrameComparison() {
  if (autoCompareRunning) return;
  autoCompareRunning = true;
  const token = autoCompareToken;
  const groupsToCheck = duplicateGroups.slice();
  let compared = 0;
  let similar = 0;

  try {
    for (const group of groupsToCheck) {
      if (token !== autoCompareToken || ui.view !== 'duplicates') return;
      const candidates = group.files.filter((file) => file.type === 'video' || file.type === 'image');
      if (!candidates.length) continue;

      updateDupStatus(`正在自动比对画面 ${compared + 1}/${groupsToCheck.length}…`);
      const result = await window.FrameCheck.compare(candidates, (progress) => {
        if (token === autoCompareToken) {
          updateDupStatus(`正在比对 ${group.label || group.id} · ${progress.files}/${progress.totalFiles}`);
        }
      });
      if (token !== autoCompareToken) return;

      compared += 1;
      if (!result.similar.length) {
        duplicateGroups = duplicateGroups.filter((item) => item.key !== group.key);
        removeGroupFromUI(group.key);
        continue;
      }

      const similarPaths = new Set(result.similar.flat());
      group.files = group.files.filter((file) => similarPaths.has(file.path));
      group.count = group.files.length;
      group.totalSize = group.files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);

      frameCache.set(group.key, result);
      similar += result.similar.length;
      updateGroupFrameUI(group);
    }
    updateDupStatus(`自动比对完成 · ${compared} 组已比对 · 保留 ${duplicateGroups.length} 组${similar ? `（${similar} 组画面相似）` : ''}`);
  } catch (error) {
    updateDupStatus(`自动比对失败：${error && error.message ? error.message : String(error)}`);
  } finally {
    autoCompareRunning = false;
  }
}

function frameBadge(group, file) {
  const info = frameCache.get(group.key);
  if (!info) return '<span class="frame-badge frame-skip">等待比对</span>';
  const error = info.errors[file.path];
  if (error) return `<span class="frame-badge frame-error" title="${escapeHtml(error)}">取帧失败</span>`;
  const hash = info.results[file.path];
  if (!hash) return '<span class="frame-badge frame-skip">未比对</span>';
  const isSimilar = info.similar.some((paths) => paths.includes(file.path));
  const title = `画面指纹：${escapeHtml(hash.slice(0, 32))}…`;
  return `<span class="frame-badge ${isSimilar ? 'frame-same' : ''}" title="${title}">${isSimilar ? '画面相似 · ' : ''}${escapeHtml(hash.slice(0, 8))}</span>`;
}

function renderDuplicates() {
  const list = $('dup-list');
  const empty = $('dup-empty');
  $('dup-summary').textContent = `${duplicateGroups.length} 组 · 点击任意文件直接打开`;

  if (!duplicateGroups.length) {
    list.innerHTML = '';
    empty.classList.add('show');
    return;
  }
  empty.classList.remove('show');

  list.innerHTML = duplicateGroups.map((group) => {
    const frameInfo = frameCache.get(group.key);
    const rows = group.files.map((file, index) => {
      const preview = file.type === 'video'
        ? `<video class="dup-preview-video" data-video-path="${escapeHtml(file.path)}" muted playsinline preload="metadata"></video>`
        : file.type === 'image'
          ? `<img class="dup-preview-image" data-image-path="${escapeHtml(file.path)}" alt="">`
          : `<div class="dup-preview-audio">${TYPE_CHAR[file.type] || '音'} 音频文件 · 无画面预览</div>`;

      return `<div class="dup-row" data-group="${escapeHtml(group.key)}" data-index="${index}" data-path="${escapeHtml(file.path)}" title="点击直接打开文件">
        <div class="dup-row-main">
          <div class="dup-info">
            <div class="dup-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
            <div class="dup-path" title="${escapeHtml(file.dir || '')}">${escapeHtml(file.dir || '')}</div>
            ${frameBadge(group, file)}
          </div>
          <span class="dup-size">${formatSize(file.size)}</span>
        </div>
        <div class="dup-media-preview">${preview}</div>
      </div>`;
    }).join('');

    const frameTag = frameInfo
      ? (frameInfo.similar.length
        ? `<span class="tag tag-frame">${frameInfo.similar.length} 组画面相似</span>`
        : '<span class="tag tag-frame-ok">画面均不同</span>')
      : '<span class="tag tag-frame-ok">正在比对…</span>';
    const frameDesc = frameInfo
      ? ` · 帧比对 ${formatDuration(frameInfo.stats.durationMs)}${frameInfo.stats.errors ? `，${frameInfo.stats.errors} 个失败` : ''}`
      : '';

    return `<section class="dup-group" data-group="${escapeHtml(group.key)}">
      <header class="dup-group-head">
        <div class="dup-group-title">
          <span class="dup-id">${escapeHtml(group.label || group.id)}</span>
          <span class="tag tag-dup">${TYPE_LABEL[group.type] || group.type}</span>
          <span class="tag ${group.reason === 'same-name' ? 'tag-name' : ''}">${group.reason === 'same-name' ? (group.sameSize ? '同名同大小' : '文件名相同') : '番号归并'}</span>
          ${frameTag}
          <span class="dup-desc">${group.count} 个文件 · 共 ${formatSize(group.totalSize)}${group.hasSegments ? ' · 含分段导出' : ''}${frameDesc}</span>
        </div>
      </header>
      ${rows}
    </section>`;
  }).join('');

  fillMediaPreviews();
}

let mediaPreviewObserver = null;

function loadPreviewNode(node) {
  if (!node.isConnected) return;
  if (node.dataset.videoPath) {
    const videoPath = node.dataset.videoPath;
    delete node.dataset.videoPath;
    node.src = `media://frame.local/?path=${encodeURIComponent(videoPath)}`;
    const seek = () => {
      if (!node.isConnected) return;
      const duration = node.duration;
      node.currentTime = Number.isFinite(duration) && duration > 0.2 ? Math.min(1, duration / 2) : 0.1;
    };
    if (node.readyState >= 1) seek();
    else node.addEventListener('loadedmetadata', seek, { once: true });
    node.addEventListener('error', () => {
      if (node.parentElement) node.parentElement.innerHTML = '<span class="preview-failed">预览失败</span>';
    }, { once: true });
  } else if (node.dataset.imagePath) {
    const imagePath = node.dataset.imagePath;
    delete node.dataset.imagePath;
    unwrap(mediaApp.fileUrl(imagePath)).then((url) => {
      if (url && node.isConnected) node.src = url;
    });
  }
}

function fillMediaPreviews() {
  if (mediaPreviewObserver) mediaPreviewObserver.disconnect();
  const nodes = document.querySelectorAll('.dup-preview-video[data-video-path], .dup-preview-image[data-image-path]');
  if (!nodes.length) return;

  if (typeof IntersectionObserver === 'undefined') {
    nodes.forEach(loadPreviewNode);
    return;
  }

  mediaPreviewObserver = new IntersectionObserver((entries, observer) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      loadPreviewNode(entry.target);
    }
  }, { rootMargin: '200px 0px' });

  nodes.forEach((node) => mediaPreviewObserver.observe(node));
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
  $('cancel-scan').addEventListener('click', () => {
    if (overlayMode === 'frame') window.FrameCheck.cancel();
    else mediaApp.cancelScan().catch(() => {});
  });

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
    if (event.target.classList.contains('row-check-input')) {
      if (event.target.checked) selectedPaths.add(filePath);
      else selectedPaths.delete(filePath);
      updateSearchSelectionUI();
      return;
    }
    if (event.target.closest('[data-action="reveal"]')) {
      await unwrap(mediaApp.revealFile(filePath));
      return;
    }
    const file = indexData.files.find((item) => item.path === filePath);
    if (file) openSearchPlayer(file);
  });

  $('search-select-all').addEventListener('change', (event) => {
    const files = filteredFiles();
    if (event.target.checked) {
      files.forEach((file) => selectedPaths.add(file.path));
    } else {
      selectedPaths.clear();
    }
    renderResults();
  });

  $('search-move-selected').addEventListener('click', async () => {
    await movePaths([...selectedPaths]);
  });

  $('search-trash-selected').addEventListener('click', async () => {
    const paths = [...selectedPaths];
    if (!paths.length) return;
    if (!window.confirm(`确定将选中的 ${paths.length} 个文件移到废纸篓吗？`)) return;
    await trashPaths(paths);
    if (activePlayerFile && !indexData.files.some((f) => f.path === activePlayerFile.path)) {
      closeSearchPlayer();
    }
    updateSearchSelectionUI();
  });

  $('player-close').addEventListener('click', closeSearchPlayer);

  (() => {
    const resizer = $('player-resizer');
    const player = $('search-player');
    const workspace = document.querySelector('.search-workspace');
    if (!resizer || !player || !workspace) return;
    let dragging = false;
    let startX = 0;
    let startWidth = 0;

    resizer.addEventListener('mousedown', (event) => {
      event.preventDefault();
      dragging = true;
      startX = event.clientX;
      startWidth = player.getBoundingClientRect().width;
      resizer.classList.add('dragging');
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'col-resize';
    });

    document.addEventListener('mousemove', (event) => {
      if (!dragging) return;
      const maxW = workspace.getBoundingClientRect().width * 0.75;
      const nextW = Math.max(260, Math.min(maxW, startWidth - (event.clientX - startX)));
      player.style.width = `${Math.round(nextW)}px`;
    });

    document.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('dragging');
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    });
  })();
  $('player-open').addEventListener('click', async () => {
    if (activePlayerFile) await unwrap(mediaApp.openFile(activePlayerFile.path));
  });
  $('player-reveal').addEventListener('click', async () => {
    if (activePlayerFile) await unwrap(mediaApp.revealFile(activePlayerFile.path));
  });
  $('player-move').addEventListener('click', async () => {
    if (activePlayerFile) await movePaths([activePlayerFile.path]);
  });
  $('player-trash').addEventListener('click', async () => {
    if (!activePlayerFile) return;
    if (!window.confirm(`确定将「${activePlayerFile.name}」移到废纸篓吗？`)) return;
    await trashPaths([activePlayerFile.path]);
    closeSearchPlayer();
  });

  $('load-more').addEventListener('click', () => {
    ui.visible += PAGE_SIZE;
    renderResults();
  });

  $('dup-list').addEventListener('click', async (event) => {
    const row = event.target.closest('.dup-row');
    if (!row || !row.dataset.path) return;
    await unwrap(mediaApp.openFile(row.dataset.path));
  });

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
    if (previewState) {
      if (event.key === 'Escape') {
        closePreview();
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        previewStep(-1);
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        previewStep(1);
        return;
      }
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
