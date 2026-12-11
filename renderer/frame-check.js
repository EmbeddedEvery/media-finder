'use strict';

/**
 * 画面相似度校验：视频取中间一帧、图片直接取画面，计算感知哈希（dHash），
 * 再用海明距离判断是否为同一画面。只读取解码所需的数据，不做整文件哈希。
 */
(() => {
  const SAMPLE_W = 16;
  const SAMPLE_H = 9;
  const SIMILARITY_THRESHOLD = 0.12;
  const TIMEOUT_MS = 12000;
  const CONCURRENCY = 6;

  let cancelled = false;
  let sharedCanvas = null;
  let sharedContext = null;

  function waitForEvent(target, event, label) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => finish(new Error(`${label}超时`)), TIMEOUT_MS);
      const onSuccess = () => finish(null);
      const onError = () => finish(new Error(`${label}失败`));

      function finish(error) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        target.removeEventListener(event, onSuccess);
        target.removeEventListener('error', onError);
        if (error) reject(error);
        else resolve();
      }

      target.addEventListener(event, onSuccess, { once: true });
      target.addEventListener('error', onError, { once: true });
    });
  }

  function perceptualHash(source) {
    if (!sharedCanvas) {
      sharedCanvas = document.createElement('canvas');
      sharedCanvas.width = SAMPLE_W;
      sharedCanvas.height = SAMPLE_H;
      sharedContext = sharedCanvas.getContext('2d', { willReadFrequently: true });
    }
    sharedContext.drawImage(source, 0, 0, SAMPLE_W, SAMPLE_H);
    const pixels = sharedContext.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
    const gray = new Uint8Array(SAMPLE_W * SAMPLE_H);
    for (let i = 0; i < gray.length; i += 1) {
      const offset = i * 4;
      gray[i] = Math.round(pixels[offset] * 0.299 + pixels[offset + 1] * 0.587 + pixels[offset + 2] * 0.114);
    }

    let hex = '';
    let nibble = 0;
    let bitCount = 0;
    const pushBit = (bit) => {
      nibble = (nibble << 1) | bit;
      bitCount += 1;
      if (bitCount === 4) {
        hex += nibble.toString(16);
        nibble = 0;
        bitCount = 0;
      }
    };

    for (let y = 0; y < SAMPLE_H; y += 1) {
      for (let x = 0; x < SAMPLE_W - 1; x += 1) {
        const index = y * SAMPLE_W + x;
        pushBit(gray[index] > gray[index + 1] ? 1 : 0);
      }
    }
    for (let y = 0; y < SAMPLE_H - 1; y += 1) {
      for (let x = 0; x < SAMPLE_W; x += 1) {
        const index = y * SAMPLE_W + x;
        pushBit(gray[index] > gray[index + SAMPLE_W] ? 1 : 0);
      }
    }
    if (bitCount > 0) hex += (nibble << (4 - bitCount)).toString(16);
    return hex;
  }

  function frameUrl(filePath) {
    return `media://frame.local/?path=${encodeURIComponent(filePath)}`;
  }

  async function videoFrameHash(url) {
    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    try {
      const metadata = waitForEvent(video, 'loadedmetadata', '读取视频信息');
      video.src = url;
      await metadata;

      const duration = video.duration;
      if (!Number.isFinite(duration) || duration <= 0) {
        throw new Error('无法获取视频时长');
      }
      const target = Math.min(Math.max(0.1, duration / 2), Math.max(0.1, duration - 0.1));

      const seeked = waitForEvent(video, 'seeked', '定位中间帧');
      video.currentTime = target;
      await seeked;

      return perceptualHash(video);
    } finally {
      video.src = '';
    }
  }

  async function imageHash(url) {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    const loaded = waitForEvent(image, 'load', '读取图片');
    image.src = url;
    await loaded;
    return perceptualHash(image);
  }

  const POPCOUNT_4 = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

  function hashDistance(left, right) {
    if (!left || !right || left.length !== right.length) return 1;
    let diff = 0;
    for (let i = 0; i < left.length; i += 1) {
      const xor = parseInt(left[i], 16) ^ parseInt(right[i], 16);
      diff += POPCOUNT_4[xor];
    }
    return diff / (left.length * 4);
  }

  async function compare(files, onProgress) {
    cancelled = false;
    const started = Date.now();
    const list = Array.isArray(files) ? files : [];
    const results = {};
    const errors = {};

    let nextIndex = 0;
    let completed = 0;

    async function worker() {
      while (nextIndex < list.length) {
        if (cancelled) {
          const error = new Error('已取消画面比对');
          error.code = 'FRAME_CANCELLED';
          throw error;
        }
        const index = nextIndex;
        nextIndex += 1;
        const file = list[index];
        try {
          const url = frameUrl(file.path);
          results[file.path] = file.type === 'video'
            ? await videoFrameHash(url)
            : await imageHash(url);
        } catch (error) {
          results[file.path] = null;
          errors[file.path] = error && error.message ? error.message : String(error);
        }
        completed += 1;
        if (onProgress) {
          onProgress({ files: completed, totalFiles: list.length, path: file.path });
        }
      }
    }

    const workerCount = Math.min(CONCURRENCY, list.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const paths = Object.keys(results).filter((path) => Boolean(results[path]));
    const used = new Set();
    const similar = [];
    for (let i = 0; i < paths.length; i += 1) {
      if (used.has(paths[i])) continue;
      const group = [paths[i]];
      for (let j = i + 1; j < paths.length; j += 1) {
        if (used.has(paths[j])) continue;
        if (hashDistance(results[paths[i]], results[paths[j]]) <= SIMILARITY_THRESHOLD) {
          group.push(paths[j]);
          used.add(paths[j]);
        }
      }
      if (group.length >= 2) similar.push(group);
    }

    return {
      results,
      errors,
      similar,
      stats: {
        files: list.length,
        compared: paths.length,
        errors: Object.keys(errors).length,
        durationMs: Date.now() - started
      }
    };
  }

  window.FrameCheck = {
    compare,
    cancel: () => { cancelled = true; },
    threshold: SIMILARITY_THRESHOLD
  };
})();
