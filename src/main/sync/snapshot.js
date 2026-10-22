'use strict';
/**
 * 同步快照构建与应用 — 对应 SyncSnapshotProvider.kt / RealSyncController.applyRemoteSnapshot。
 *
 * 快照结构与 Android kotlinx.serialization 模型字段完全一致（camelCase）：
 * { version, deviceId, deviceName, timestamp, bookmarks[], history[], scripts[], settings{}, vault? }
 *
 * 同步固定读写主空间：独立空间的历史/Cookie/书签/密码不出本机
 * （Android 端快照隐式取「当下所在空间」，PC 端把这条口子显式钉死）。
 */

const { SPACE_MAIN } = require('../store');

const { mergeBookmarks, mergeHistory, mergeScripts } = require('./lww');
const vault = require('./vault');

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

/**
 * 构建本地快照。
 * @param store DataStore
 * @param opts { deviceId, deviceName, includeVault, passphrase }
 */
function buildSnapshot(store, { deviceId, deviceName, includeVault = false, passphrase = null }) {
  const recentHistory = store.listHistory(0, SPACE_MAIN).sort((a, b) => b.visitedAt - a.visitedAt).slice(0, 5000);

  let vaultBlob = null;
  if (includeVault && passphrase) {
    const entries = store.listPasswords(SPACE_MAIN).map(passwordToSync);
    if (entries.length > 0) vaultBlob = vault.encrypt(entries, passphrase, deviceName);
  }

  return {
    version: 1,
    deviceId,
    deviceName,
    timestamp: Date.now(),
    bookmarks: store.listBookmarks(SPACE_MAIN).map(bookmarkToSync),
    history: recentHistory.map(historyToSync),
    scripts: store.listScripts().map(scriptToSync),
    settings: {},
    vault: vaultBlob,
  };
}

const GRANT_NAMES = new Set([
  'GM_SET_VALUE', 'GM_GET_VALUE', 'GM_XMLHTTP_REQUEST', 'GM_NOTIFICATION',
  'GM_SET_CLIPBOARD', 'GM_OPEN_IN_TAB', 'GM_ADD_STYLE', 'GM_LOG', 'UNSAFE_WINDOW',
]);
const RUN_AT = new Set(['DOCUMENT_START', 'DOCUMENT_END', 'DOCUMENT_IDLE']);

/**
 * 应用远端快照（LWW 合并进本地存储）。
 * @param opts { passphrase } 已配置的密码同步口令；远端带 vault 而无口令时跳过密码并标记
 * @returns { bookmarks, history, scripts, passwords, vaultSkipped, vaultFailed }
 */
function applySnapshot(store, snapshot, { passphrase = null } = {}) {
  const stats = { bookmarks: 0, history: 0, scripts: 0, passwords: 0, vaultSkipped: false, vaultFailed: false };
  if (!snapshot || typeof snapshot !== 'object') return stats;

  // 书签
  const bm = mergeBookmarks(store.listBookmarks(SPACE_MAIN).map(bookmarkToSync), snapshot.bookmarks || []);
  for (const b of [...bm.toAddLocally, ...bm.toUpdateLocally]) {
    store.upsertBookmark({
      id: b.id,
      title: b.title,
      url: b.url,
      folder: b.folder ?? null,
      faviconUrl: null,
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
    }, SPACE_MAIN);
    stats.bookmarks++;
  }

  // 历史
  const [historyToLocal] = mergeHistory(store.listHistory(0, SPACE_MAIN), snapshot.history || []);
  for (const h of historyToLocal) {
    store.upsertHistoryItem(h, SPACE_MAIN);
    stats.history++;
  }
  if (historyToLocal.length) {
    store.pruneHistory(SPACE_MAIN);
    store.historyStore(SPACE_MAIN).saveSoon();
  }

  // 脚本
  const [scriptsToLocal] = mergeScripts(store.listScripts().map(scriptToSync), snapshot.scripts || []);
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

  // 密码 vault：需要双方相同口令
  if (snapshot.vault) {
    if (!passphrase) {
      stats.vaultSkipped = true;
    } else {
      try {
        const entries = vault.decrypt(snapshot.vault, passphrase);
        for (const remote of entries) {
          const existing = store.listPasswords(SPACE_MAIN).find((p) => p.id === remote.id);
          if (!existing || remote.updatedAt > existing.updatedAt) {
            store.upsertPassword({
              id: remote.id,
              origin: remote.origin,
              title: remote.title,
              username: remote.username,
              password: remote.password,
              createdAt: remote.createdAt || 0,
              updatedAt: remote.updatedAt || 0,
            }, SPACE_MAIN);
            stats.passwords++;
          }
        }
      } catch (e) {
        console.error('[sync] vault 解密失败:', e.message);
        stats.vaultFailed = true;
      }
    }
  }

  return stats;
}

module.exports = { buildSnapshot, applySnapshot };
