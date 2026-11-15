'use strict';
/**
 * 同步快照构建与应用 — 协议 v2（对应 Android SyncSnapshotProvider.kt 的 v2 版）。
 *
 * v2 结构（camelCase，两端字段完全对齐）：
 * {
 *   version: 2, deviceId, deviceName, timestamp,
 *   spaces: {
 *     MAIN:    { bookmarks[], history[], passwords[] },
 *     PRIVATE: { bookmarks[], history[], passwords[] }
 *   },
 *   scripts: []        // 油猴脚本两端全局共享，不分区
 * }
 *
 * 与 v1 的差别：
 * - 主空间/独立空间各自成块，两端都同步（空间各自有开关）
 * - 密码以明文字段进「加密信封」整体传输（v2 全通道 AES-256-GCM，配对码派生密钥），
 *   不再有独立口令 vault；落盘加密仍由各端 SecureStore（PC）/Keystore（Android）负责
 * - `since`（watermarks）缺省时为全量快照；传入水位则只带较新的条目（实时增量推送）
 */

const { SPACE_MAIN, SPACE_PRIVATE } = require('../store');
const { mergeBookmarks, mergeHistory, mergeScripts, mergePasswords } = require('./lww');
const { reportError } = require('../diag');

/** 各类别的「时间戳」字段：书签/密码/脚本按 updatedAt，历史按 visitedAt（重复访问会顶新） */
const KIND_FIELD = { bookmarks: 'updatedAt', history: 'visitedAt', passwords: 'updatedAt', scripts: 'updatedAt' };

/** 快照携带的历史条数上限（与 Android observeRecent(5000) 一致） */
const HISTORY_SYNC_LIMIT = 5000;

/** 本地数据 → 同步模型（Android SyncSnapshotProvider.toSync 的镜像） */
function bookmarkToSync(b) {
  return {
    id: b.id,
    title: b.title,
    url: b.url,
    folder: b.folder ?? null,
    createdAt: b.createdAt || 0,
    updatedAt: b.updatedAt || 0,
  };
}

function historyToSync(h) {
  return {
    id: h.id,
    url: h.url,
    title: h.title,
    visitedAt: h.visitedAt || 0,
    visitCount: h.visitCount ?? 1,
  };
}

function scriptToSync(s) {
  return {
    id: s.id,
    name: s.name,
    namespace: s.namespace ?? null,
    description: s.description ?? null,
    version: s.version ?? null,
    matches: s.matches || [],
    grants: s.grants || [],
    runAt: s.runAt || 'DOCUMENT_END',
    source: s.source || '',
    enabled: s.enabled !== false,
    updatedAt: s.updatedAt || 0,
  };
}

function passwordToSync(p) {
  return {
    id: p.id,
    origin: p.origin,
    title: p.title,
    username: p.username,
    password: p.password,
    createdAt: p.createdAt || 0,
    updatedAt: p.updatedAt || 0,
  };
}

/** 增量过滤：只留时间戳字段大于水位的条目（watermark=0 → 全量） */
function pickUpdated(list, kind, watermark) {
  const field = KIND_FIELD[kind];
  if (!watermark) return list;
  return list.filter((x) => (Number(x[field]) || 0) > watermark);
}

/** 单个空间的本地数据 → 同步块 */
function buildSpaceSnapshot(store, space, since) {
  const wm = (kind) => (since && since[`${space}:${kind}`]) || 0;
  const recentHistory = [...store.listHistory(0, space)]
    .sort((a, b) => b.visitedAt - a.visitedAt)
    .slice(0, HISTORY_SYNC_LIMIT);
  return {
    bookmarks: pickUpdated(store.listBookmarks(space), 'bookmarks', wm('bookmarks')).map(bookmarkToSync),
    history: pickUpdated(recentHistory, 'history', wm('history')).map(historyToSync),
    passwords: pickUpdated(store.listPasswords(space), 'passwords', wm('passwords')).map(passwordToSync),
  };
}

/**
 * 构建本地快照。
 * @param store DataStore
 * @param opts { deviceId, deviceName, spaces?: {MAIN, PRIVATE}, since?: {'MAIN:history': ts, ...} }
 */
function buildSnapshot(store, { deviceId, deviceName, spaces = { MAIN: true, PRIVATE: true }, since = null }) {
  const out = {};
  if (spaces.MAIN !== false) out.MAIN = buildSpaceSnapshot(store, SPACE_MAIN, since);
  if (spaces.PRIVATE !== false) out.PRIVATE = buildSpaceSnapshot(store, SPACE_PRIVATE, since);
  return {
    version: 2,
    deviceId,
    deviceName,
    timestamp: Date.now(),
    spaces: out,
    scripts: pickUpdated(store.listScripts(), 'scripts', (since && since.scripts) || 0).map(scriptToSync),
  };
}

const GRANT_NAMES = new Set([
  'GM_SET_VALUE', 'GM_GET_VALUE', 'GM_XMLHTTP_REQUEST', 'GM_NOTIFICATION',
  'GM_SET_CLIPBOARD', 'GM_OPEN_IN_TAB', 'GM_ADD_STYLE', 'GM_LOG', 'UNSAFE_WINDOW',
]);
const RUN_AT = new Set(['DOCUMENT_START', 'DOCUMENT_END', 'DOCUMENT_IDLE']);

/**
 * 远端快照里的列表字段：局域网那头是**外部输入**（就算有配对码，也可能是被改过的包）。
 * 字段类型不对、条目不是对象、id 缺失都可能，一律先归一化再用 —— 否则一句 mergeHistory(…, "abc") 就把主进程砸了。
 */
function remoteList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => item && typeof item === 'object' && item.id);
}

/** @matches / @grant 这类是字符串数组，按对象筛会把它们全滤掉 */
function remoteStrings(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((v) => typeof v === 'string');
}

function numberTo(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 条目 → 本地写入形状：数字字段兜底 */
function normalizeTimes(item) {
  return { ...item, createdAt: numberTo(item.createdAt), updatedAt: numberTo(item.updatedAt) };
}

/**
 * 应用远端快照（LWW 合并进本地存储）。
 * @param opts { spaces?: {MAIN, PRIVATE}, secureStore?: SecureStore }
 * @returns { bookmarks, history, passwords, scripts, appliedSpaces, passwordSpaces, errors }
 *
 * 每一类各自成段：远端书签坏了不能连累历史一起不合并。
 */
function applySnapshot(store, snapshot, { spaces = { MAIN: true, PRIVATE: true }, secureStore = null } = {}) {
  const stats = { bookmarks: 0, history: 0, passwords: 0, scripts: 0, appliedSpaces: [], passwordSpaces: [], errors: [] };
  if (!snapshot || typeof snapshot !== 'object') return stats;

  const note = (section, e) => {
    reportError(`sync-apply-${section}`, e);
    stats.errors.push(`${section}: ${e.message}`);
  };

  for (const space of [SPACE_MAIN, SPACE_PRIVATE]) {
    const remote = snapshot.spaces && snapshot.spaces[space];
    if (!remote || typeof remote !== 'object') continue;
    if (spaces[space] === false) continue; // 本端关了这个空间的同步 → 对端推来也不落库
    stats.appliedSpaces.push(space);

    // 书签
    try {
      const bm = mergeBookmarks(store.listBookmarks(space).map(bookmarkToSync), remoteList(remote.bookmarks).map(normalizeTimes));
      for (const b of [...bm.toAddLocally, ...bm.toUpdateLocally]) {
        if (!b.url) continue;
        store.upsertBookmark({
          id: b.id,
          title: b.title,
          url: b.url,
          folder: b.folder ?? null,
          faviconUrl: null,
          createdAt: b.createdAt,
          updatedAt: b.updatedAt,
        }, space);
        stats.bookmarks++;
      }
    } catch (e) {
      note(`书签(${space})`, e);
    }

    // 历史
    try {
      const remoteHistory = remoteList(remote.history).map((h) => ({
        ...h,
        visitedAt: numberTo(h.visitedAt),
        visitCount: numberTo(h.visitCount, 1),
      }));
      const [historyToLocal] = mergeHistory(store.listHistory(0, space), remoteHistory);
      for (const h of historyToLocal) {
        if (!h.url) continue;
        store.upsertHistoryItem(h, space);
        stats.history++;
      }
      if (historyToLocal.length) {
        store.pruneHistory(space);
        store.historyStore(space).saveSoon();
      }
    } catch (e) {
      note(`历史(${space})`, e);
    }

    // 密码：v2 起明文在加密信封里，直接合并
    try {
      const toApply = mergePasswords(store.listPasswords(space), remoteList(remote.passwords).map(normalizeTimes));
      for (const p of toApply) {
        if (!p.origin) continue;
        store.upsertPassword({
          id: p.id,
          origin: p.origin,
          title: p.title,
          username: p.username,
          password: p.password,
          createdAt: numberTo(p.createdAt),
          updatedAt: numberTo(p.updatedAt),
        }, space);
        stats.passwords++;
      }
      if (toApply.length) stats.passwordSpaces.push(space);
    } catch (e) {
      note(`密码(${space})`, e);
    }
  }

  // 脚本（全局，不分区）
  try {
    const remoteScripts = remoteList(snapshot.scripts).map((s) => ({
      ...s,
      matches: remoteStrings(s.matches),
      grants: remoteStrings(s.grants),
      source: typeof s.source === 'string' ? s.source : '',
      updatedAt: numberTo(s.updatedAt),
    }));
    const [scriptsToLocal] = mergeScripts(store.listScripts().map(scriptToSync), remoteScripts);
    for (const s of scriptsToLocal) {
      store.upsertScript({
        id: s.id,
        name: s.name,
        namespace: s.namespace ?? null,
        description: s.description ?? null,
        version: s.version ?? null,
        matches: s.matches || [],
        includes: [],
        excludes: [],
        grants: (s.grants || []).filter((g) => GRANT_NAMES.has(g)),
        runAt: RUN_AT.has(s.runAt) ? s.runAt : 'DOCUMENT_END',
        source: s.source || '',
        enabled: s.enabled !== false,
        updatedAt: s.updatedAt || 0,
      });
      stats.scripts++;
    }
  } catch (e) {
    note('脚本', e);
  }

  return stats;
}

module.exports = { buildSnapshot, applySnapshot, buildSpaceSnapshot, KIND_FIELD, HISTORY_SYNC_LIMIT };
