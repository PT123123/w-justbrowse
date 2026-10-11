'use strict';
/**
 * Last-Write-Wins 合并 — core/sync/LwwMerge.kt 的 1:1 移植。
 *
 * 对每个实体集合（书签/历史/脚本），按 ID 分组：
 * - 只存在于远端 → 新增到本地
 * - 只存在于本地 → 保留
 * - 两边都有 → 比较 updatedAt（历史用 visitedAt），取较新者
 */

function indexById(list) {
  const map = new Map();
  for (const item of list) map.set(item.id, item);
  return map;
}

/** 返回 { toAddLocally, toUpdateLocally }（本地应写入的远端条目） */
function mergeBookmarks(local, remote) {
  const localMap = indexById(local);
  const remoteMap = indexById(remote);
  const toAddLocally = [];
  const toUpdateLocally = [];
  for (const [id, remoteItem] of remoteMap) {
    const localItem = localMap.get(id);
    if (!localItem) toAddLocally.push(remoteItem);
    else if (remoteItem.updatedAt > localItem.updatedAt) toUpdateLocally.push(remoteItem);
  }
  return { toAddLocally, toUpdateLocally };
}

/** 返回 [toAddLocally, toPushRemotely]；远端较新时取双方 visitCount 最大值 */
function mergeHistory(local, remote) {
  const localMap = indexById(local);
  const remoteMap = indexById(remote);
  const toAddLocally = [];
  const toPushRemotely = [];
  for (const [id, remoteItem] of remoteMap) {
    const localItem = localMap.get(id);
    if (!localItem) toAddLocally.push(remoteItem);
    else if (remoteItem.visitedAt > localItem.visitedAt) {
      toAddLocally.push({ ...remoteItem, visitCount: Math.max(remoteItem.visitCount, localItem.visitCount) });
    }
  }
  for (const [id, localItem] of localMap) {
    if (!remoteMap.has(id)) toPushRemotely.push(localItem);
  }
  return [toAddLocally, toPushRemotely];
}

/** 返回 [toAddLocally, toPushRemotely] */
function mergeScripts(local, remote) {
  const localMap = indexById(local);
  const remoteMap = indexById(remote);
  const toAddLocally = [];
  const toPushRemotely = [];
  for (const [id, remoteItem] of remoteMap) {
    const localItem = localMap.get(id);
    if (!localItem) toAddLocally.push(remoteItem);
    else if (remoteItem.updatedAt > localItem.updatedAt) toAddLocally.push(remoteItem);
  }
  for (const [id, localItem] of localMap) {
    if (!remoteMap.has(id)) toPushRemotely.push(localItem);
  }
  return [toAddLocally, toPushRemotely];
}

module.exports = { mergeBookmarks, mergeHistory, mergeScripts };
