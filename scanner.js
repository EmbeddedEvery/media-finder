'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MEDIA_EXTENSIONS = {
  video: [
    'mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'mts', 'm2ts',
    'ts', 'mpg', 'mpeg', '3gp', 'rm', 'rmvb', 'vob', 'ogv', 'divx'
  ],
  image: [
    'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'svg',
    'heic', 'heif', 'avif', 'ico', 'psd', 'cr2', 'nef', 'arw', 'dng', 'raw'
  ],
  audio: [
    'mp3', 'wav', 'flac', 'aac', 'ogg', 'oga', 'm4a', 'wma', 'ape',
    'opus', 'aiff', 'aif', 'mid', 'midi', 'amr'
  ]
};

const EXT_TO_TYPE = new Map();
for (const [type, extensions] of Object.entries(MEDIA_EXTENSIONS)) {
  for (const ext of extensions) EXT_TO_TYPE.set(ext, type);
}

const SKIP_DIRS = new Set([
  'node_modules', 'System Volume Information', '$RECYCLE.BIN',
  '__pycache__', 'Library'
]);

function mediaType(fileName) {
  const ext = path.extname(fileName).slice(1).toLowerCase();
  return EXT_TO_TYPE.get(ext) || null;
}

function fileId(filePath) {
  return crypto.createHash('sha1').update(filePath).digest('hex');
}

function isInside(filePath, root) {
  const relative = path.relative(root, filePath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function findRoot(filePath, roots) {
  return roots.find((root) => isInside(filePath, root)) || path.dirname(filePath);
}

async function walk(root, options, state, onProgress, shouldCancel) {
  if (shouldCancel()) return;

  const stack = [root];
  while (stack.length) {
    if (shouldCancel()) return;
    const dir = stack.pop();
    state.dirs += 1;

    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      state.errors.push({ path: dir, message: error.message });
      continue;
    }

    for (const entry of entries) {
      if (!options.includeHidden && entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const type = mediaType(entry.name);
        if (type) {
          state.candidates.push({ path: fullPath, type });
        }
      }
      // 符号链接默认跳过，避免循环引用与误扫外部磁盘
    }

    onProgress({ phase: 'walk', dirs: state.dirs, files: state.candidates.length, total: 0 });
  }
}

/**
 * 扫描一个或多个目录，返回媒体文件索引。
 * existing 中 size 与 mtime 未变化的文件会直接复用，实现增量扫描。
 */
async function scanRoots(roots, existing = [], options = {}) {
  const {
    includeHidden = false,
    onProgress = () => {},
    shouldCancel = () => false
  } = options;

  const startedAt = Date.now();
  const oldById = new Map(existing.map((item) => [item.id, item]));
  const state = { dirs: 0, candidates: [], errors: [] };
  const cancelled = () => shouldCancel();

  for (const root of roots) {
    if (cancelled()) break;
    await walk(root, { includeHidden }, state, onProgress, cancelled);
  }

  const files = [];
  const batchSize = 128;

  for (let i = 0; i < state.candidates.length && !cancelled(); i += batchSize) {
    const batch = state.candidates.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (candidate) => {
        try {
          const stat = await fsp.stat(candidate.path);
          return { candidate, stat };
        } catch (error) {
          return { candidate, error };
        }
      })
    );

    for (const { candidate, stat, error } of results) {
      if (error) {
        state.errors.push({ path: candidate.path, message: error.message });
        continue;
      }
      const id = fileId(candidate.path);
      const previous = oldById.get(id);
      if (previous && previous.size === stat.size && previous.mtime === stat.mtimeMs) {
        files.push(previous);
      } else {
        files.push({
          id,
          name: path.basename(candidate.path),
          path: candidate.path,
          dir: path.dirname(candidate.path),
          root: findRoot(candidate.path, roots),
          ext: path.extname(candidate.path).slice(1).toLowerCase(),
          type: candidate.type,
          size: stat.size,
          mtime: stat.mtimeMs
        });
      }
    }

    onProgress({
      phase: 'stat',
      dirs: state.dirs,
      files: Math.min(i + batchSize, state.candidates.length),
      total: state.candidates.length,
      found: files.length
    });
  }

  // 清理已被移除的扫描目录中的记录
  const kept = cancelled() ? files : files.filter((file) => roots.some((root) => isInside(file.path, root)));

  return {
    files: kept,
    filesScanned: kept.length,
    errors: state.errors.slice(0, 200),
    errorCount: state.errors.length,
    dirsScanned: state.dirs,
    cancelled: cancelled(),
    durationMs: Date.now() - startedAt
  };
}

module.exports = { scanRoots, mediaType, MEDIA_EXTENSIONS };
