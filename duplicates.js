'use strict';

/**
 * 从文件名中提取「影片 ID / 番号」。
 *
 * 支持的形式：
 *   4k688.com@FC2-PPV-4986940_1.mp4                  -> FC2-PPV-4986940
 *   4k688.com@IPZZ-980-01.03.37.281-01.08.31.122-seg08.mp4 -> IPZZ-980
 *   ABC-1234.mp4                                      -> ABC-1234
 *
 * 规则：
 *   1. 去掉扩展名；
 *   2. 去掉 `站点域名@` 前缀（如 4k688.com@）；
 *   3. 匹配「字母开头 + 至少一段 -字母数字」的番号，后续段至少 3 位，
 *      避免把 -01、-seg08、时间戳段误并入番号。
 */
function extractWorkId(rawName) {
  if (typeof rawName !== 'string' || !rawName) return null;

  let name = rawName.replace(/\.[^.\\/]+$/, '');
  name = name.replace(/^[^@\\/]{1,40}[@＠]/, '');

  // 不使用 i 标志：避免把 -cover、-seg08 等小写后缀并进番号
  const match = name.match(/[A-Z][A-Z0-9]{1,7}(?:-[A-Z0-9]{3,10}){1,2}/);
  if (!match) return null;

  const candidate = match[0].toUpperCase();
  // 至少包含一段数字，排除纯字母的普通英文单词
  if (!/\d/.test(candidate)) return null;
  return candidate;
}

function isSegmentName(rawName) {
  if (typeof rawName !== 'string') return false;
  const name = rawName.replace(/\.[^.\\/]+$/, '');
  return /(?:-|\b)seg\s*\d+|_\d+$|\d{2}\.\d{2}\.\d{2}\.\d{3}/i.test(name);
}

const nameCollator = new Intl.Collator('zh-CN', { numeric: true });

function makeGroup(key, label, type, groupFiles, extra = {}) {
  const sorted = groupFiles.slice().sort((a, b) => nameCollator.compare(a.name, b.name));
  const totalSize = sorted.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
  const maxSize = sorted.reduce((max, file) => Math.max(max, Number(file.size) || 0), 0);
  return {
    key,
    id: label,
    label,
    type,
    files: sorted,
    count: sorted.length,
    totalSize,
    reclaimable: Math.max(0, totalSize - maxSize),
    hasSegments: sorted.some((file) => isSegmentName(file.name)),
    reason: 'work-id',
    ...extra
  };
}

/**
 * 找出重复项，只返回数量 >= 2 的组。两种规则：
 *   1. 同类型 + 同影片 ID（含分段导出）
 *   2. 同类型 + 完全相同的文件名（忽略大小写，可位于不同目录）
 *
 * 若一组同名文件已经全部被某个番号组覆盖，就不再重复展示，避免同一批文件出现两次。
 */
function findDuplicates(files) {
  const list = Array.isArray(files) ? files : [];
  const supported = (file) => file && ['video', 'audio', 'image'].includes(file.type);
  const fileKey = (file) => file.id || file.path;

  const idBuckets = new Map();
  const nameBuckets = new Map();
  const idByFile = new Map();

  for (const file of list) {
    if (!supported(file)) continue;

    const workId = extractWorkId(file.name);
    if (workId) {
      idByFile.set(fileKey(file), workId);
      const idKey = `${file.type}|${workId}`;
      if (!idBuckets.has(idKey)) idBuckets.set(idKey, []);
      idBuckets.get(idKey).push(file);
    }

    const name = String(file.name || '');
    const nameKey = `${file.type}|${name.toLowerCase()}`;
    if (!nameBuckets.has(nameKey)) nameBuckets.set(nameKey, []);
    nameBuckets.get(nameKey).push(file);
  }

  const groups = [];
  const idSetByKey = new Map();
  for (const [key, groupFiles] of idBuckets.entries()) {
    if (groupFiles.length < 2) continue;
    const sep = key.indexOf('|');
    groups.push(makeGroup(key, key.slice(sep + 1), key.slice(0, sep), groupFiles));
    idSetByKey.set(key, new Set(groupFiles.map(fileKey)));
  }

  for (const [nameKey, groupFiles] of nameBuckets.entries()) {
    if (groupFiles.length < 2) continue;

    // 同名且已全部落在同一个番号组里，跳过，避免重复展示
    let onlyWorkId = null;
    let sameWorkId = true;
    for (const file of groupFiles) {
      const workId = idByFile.get(fileKey(file));
      if (!workId) continue;
      if (onlyWorkId === null) onlyWorkId = workId;
      else if (onlyWorkId !== workId) {
        sameWorkId = false;
        break;
      }
    }
    if (sameWorkId && onlyWorkId !== null) {
      const idSet = idSetByKey.get(`${groupFiles[0].type}|${onlyWorkId}`);
      if (idSet && groupFiles.every((file) => idSet.has(fileKey(file)))) continue;
    }

    const sizes = new Set(groupFiles.map((file) => Number(file.size) || 0));
    const nameCounts = new Map();
    for (const file of groupFiles) {
      nameCounts.set(file.name, (nameCounts.get(file.name) || 0) + 1);
    }
    const displayName = [...nameCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    groups.push(makeGroup(
      `name|${nameKey}`,
      displayName,
      groupFiles[0].type,
      groupFiles,
      { reason: 'same-name', sameSize: sizes.size === 1 }
    ));
  }

  groups.sort((a, b) => b.count - a.count || b.totalSize - a.totalSize || String(a.label).localeCompare(String(b.label), 'zh-CN'));
  return groups;
}

module.exports = { extractWorkId, isSegmentName, findDuplicates };
