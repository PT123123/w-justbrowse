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

/**
 * 历史合并：按 id 优先、URL 兜底归并（两端各自访问同一网站会生成不同 id，
 * 不按 URL 归并的话同步后两端各多一条重复记录）。
 * 返回 [toApplyLocally, toPushRemotely]：
 * - toApplyLocally 的条目已把 id 映射成本地同 URL 条目的 id，调用方按 id upsert 即可，不会新增重复行；
 * - toPushRemotely 是本地全量（对端做同样的 URL 归并，旧的一侧也能收到更新，幂等收敛）。
 */
function mergeHistory(local, remote) {
  const localMap = indexById(local);
  const byUrl = new Map();
  for (const item of local) {
    if (item.url && !byUrl.has(item.url)) byUrl.set(item.url, item);
  }
  const toApplyLocally = [];
  for (const remoteItem of remote) {
    if (!remoteItem || !remoteItem.id) continue;
    const sameId = localMap.get(remoteItem.id);
    const sameUrl = remoteItem.url ? byUrl.get(remoteItem.url) : null;
    const localItem = sameId || sameUrl;
    if (!localItem) {
      toApplyLocally.push(remoteItem);
      continue;
    }
    const remoteVisited = remoteItem.visitedAt || 0;
    const localVisited = localItem.visitedAt || 0;
    const remoteCount = remoteItem.visitCount || 1;
    const localCount = localItem.visitCount || 1;
    if (remoteVisited > localVisited || (remoteVisited === localVisited && remoteCount > localCount)) {
      // 内容取远端（较新），id 保留本地那条——同 URL 不新增行
      toApplyLocally.push({
        ...remoteItem,
        id: localItem.id,
        visitCount: Math.max(remoteCount, localCount),
      });
    }
  }
  return [toApplyLocally, [...local]];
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

/**
 * 密码合并：同 id 按 updatedAt 新者胜。返回本地应写入的远端条目列表。
 * （v2 起密码明文随加密信封走，不再有独立口令 vault；落盘加密仍由各端 SecureStore/Keystore 负责）
 */
function mergePasswords(local, remote) {
  const localMap = indexById(local);
  const toApply = [];
  for (const remoteItem of remote) {
    if (!remoteItem || !remoteItem.id) continue;
    const localItem = localMap.get(remoteItem.id);
    if (!localItem || (remoteItem.updatedAt || 0) > (localItem.updatedAt || 0)) toApply.push(remoteItem);
  }
  return toApply;
}

module.exports = { mergeBookmarks, mergeHistory, mergeScripts, mergePasswords };
