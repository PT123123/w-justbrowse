'use strict';
/**
 * JSON 持久化存储 — 对应 Android 端 Room 表结构的数据语义。
 *
 * - bookmarks  ≙ Room `bookmarks` 表（id/title/url/folder/faviconUrl/createdAt/updatedAt/orderIndex）
 * - history    ≙ Room `history` 表（id/url/title/faviconUrl/visitedAt/visitCount，按 URL 去重 +1）
 * - passwords  ≙ Room `passwords` 表（落盘经 machine-key AES-GCM 加密，见 securestore.js）
 * - scripts    ≙ UserScript 模型（grants 用 Android 枚举名，runAt 用 DOCUMENT_*）
 * - settings   ≙ SettingsDataStore 的 AppSettings 字段
 * - gmValues   ≙ GMValueStore（key = "$namespace:$key"）
 *
 * 空间（对应 Android SpaceId）：历史 / 书签 / 密码各自一份文件，
 * MAIN 沿用旧文件名（history.json…），PRIVATE 用 -private 后缀，老数据无需迁移。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class JsonStore {
  constructor(file, defaults = {}) {
    this.file = file;
    this._data = defaults;
    this._timer = null;
    try {
      if (fs.existsSync(file)) {
        this._data = { ...defaults, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
      }
    } catch (e) {
      console.error(`[store] 读取失败 ${path.basename(file)}:`, e.message);
    }
  }

  get data() {
    return this._data;
  }

  set data(v) {
    this._data = v;
    this.saveSoon();
  }

  update(fn) {
    fn(this._data);
    this.saveSoon();
  }

  saveSoon() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.saveNow();
    }, 250);
  }

  saveNow() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this._data, null, 1), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error(`[store] 写入失败 ${path.basename(this.file)}:`, e.message);
    }
  }
}

const HISTORY_LIMIT = 10000;

/** 空间：与 Android domain/model/Space.kt 的两个枚举值一一对应 */
const SPACE_MAIN = 'MAIN';
const SPACE_PRIVATE = 'PRIVATE';
const SPACE_LABELS = { [SPACE_MAIN]: '主空间', [SPACE_PRIVATE]: '独立空间' };

function normalizeSpace(space) {
  return space === SPACE_PRIVATE ? SPACE_PRIVATE : SPACE_MAIN;
}

function spaceFile(space, base) {
  return space === SPACE_PRIVATE ? `${base}-private.json` : `${base}.json`;
}

class DataStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });

    this.meta = new JsonStore(path.join(dir, 'meta.json'), {
      deviceId: crypto.randomUUID(),
      createdAt: Date.now(),
    });

    this.settings = new JsonStore(path.join(dir, 'settings.json'), {
      themeMode: 'DARK',              // SYSTEM | LIGHT | DARK
      darkThemeVariant: 'DEFAULT',    // DEFAULT | AMOLED
      forceDarkPages: true,           // 深色主题下把浅色网页反相成深色
      searchEngine: 'BING',           // GOOGLE | BING | DUCKDUCKGO | BAIDU
      adBlockingEnabled: true,
      javaScriptEnabled: true,
      loadImages: true,
      doNotTrack: true,
      textZoom: 100,
      askDownloadLocation: false,
      easyListFetchedAt: 0,
    });

    this._historyStores = new Map();
    this._bookmarkStores = new Map();

    this.scripts = new JsonStore(path.join(dir, 'scripts.json'), { items: [] });
    this.gmValues = new JsonStore(path.join(dir, 'gm-values.json'), {});
    this.syncLog = new JsonStore(path.join(dir, 'sync-log.json'), { lastPull: 0, lastPush: 0, lastPeer: '' });

    // 密码库由 SecureStore 管理（加密落盘），按空间各一份
    this._passwords = { [SPACE_MAIN]: [], [SPACE_PRIVATE]: [] };
  }

  historyStore(space = SPACE_MAIN) {
    const id = normalizeSpace(space);
    if (!this._historyStores.has(id)) {
      this._historyStores.set(id, new JsonStore(path.join(this.dir, spaceFile(id, 'history')), { items: [] }));
    }
    return this._historyStores.get(id);
  }

  bookmarkStore(space = SPACE_MAIN) {
    const id = normalizeSpace(space);
    if (!this._bookmarkStores.has(id)) {
      this._bookmarkStores.set(id, new JsonStore(path.join(this.dir, spaceFile(id, 'bookmarks')), { items: [] }));
    }
    return this._bookmarkStores.get(id);
  }

  /** ===== 书签 ===== */

  listBookmarks(space = SPACE_MAIN) {
    return this.bookmarkStore(space).data.items;
  }

  /** 插入或按 id 替换（LWW 合并入口）；同 URL 已存在且不同 id 时保留两条（与 Android upsert 一致） */
  upsertBookmark(bm, space = SPACE_MAIN) {
    const store = this.bookmarkStore(space);
    const items = store.data.items;
    const idx = items.findIndex((x) => x.id === bm.id);
    const entity = {
      id: bm.id,
      title: bm.title || bm.url,
      url: bm.url,
      folder: bm.folder ?? null,
      faviconUrl: bm.faviconUrl ?? null,
      createdAt: bm.createdAt || Date.now(),
      updatedAt: bm.updatedAt || Date.now(),
      orderIndex: idx >= 0 ? items[idx].orderIndex : items.length,
    };
    if (idx >= 0) items[idx] = entity;
    else items.push(entity);
    store.saveSoon();
    return entity;
  }

  saveBookmark({ id, title, url, folder }, space = SPACE_MAIN) {
    const now = Date.now();
    const existing = this.listBookmarks(space).find((x) => x.url === url);
    return this.upsertBookmark({
      id: id || existing?.id || crypto.randomUUID(),
      title,
      url,
      folder: folder ?? existing?.folder ?? null,
      faviconUrl: existing?.faviconUrl ?? null,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    }, space);
  }

  deleteBookmark(id, space = SPACE_MAIN) {
    this.bookmarkStore(space).update((d) => {
      d.items = d.items.filter((x) => x.id !== id);
    });
  }

  isBookmarked(url, space = SPACE_MAIN) {
    return this.listBookmarks(space).some((x) => x.url === url);
  }

  /** ===== 历史（与 Android 相同：按 URL 去重，visitCount+1） ===== */

  listHistory(limit = 2000, space = SPACE_MAIN) {
    const items = [...this.historyStore(space).data.items].sort((a, b) => b.visitedAt - a.visitedAt);
    return limit ? items.slice(0, limit) : items;
  }

  recordVisit(url, title, faviconUrl, space = SPACE_MAIN) {
    if (!/^https?:/i.test(url)) return;
    const store = this.historyStore(space);
    const now = Date.now();
    const items = store.data.items;
    const existing = items.find((x) => x.url === url);
    if (existing) {
      existing.title = title || existing.title;
      existing.faviconUrl = faviconUrl || existing.faviconUrl;
      existing.visitedAt = now;
      existing.visitCount += 1;
    } else {
      items.push({
        id: crypto.randomUUID(),
        url,
        title,
        faviconUrl: faviconUrl || null,
        visitedAt: now,
        visitCount: 1,
      });
    }
    store.saveSoon();
  }

  updateHistoryMeta(url, { title, faviconUrl }, space = SPACE_MAIN) {
    const item = this.historyStore(space).data.items.find((x) => x.url === url);
    if (!item) return;
    if (title) item.title = title;
    if (faviconUrl) item.faviconUrl = faviconUrl;
    this.historyStore(space).saveSoon();
  }

  /** 同步层写入：按 id upsert（保留本地 faviconUrl） */
  upsertHistoryItem(item, space = SPACE_MAIN) {
    const store = this.historyStore(space);
    const items = store.data.items;
    const idx = items.findIndex((x) => x.id === item.id);
    const entity = {
      id: item.id,
      url: item.url,
      title: item.title,
      faviconUrl: (idx >= 0 ? items[idx].faviconUrl : null) ?? item.faviconUrl ?? null,
      visitedAt: item.visitedAt,
      visitCount: item.visitCount ?? 1,
    };
    if (idx >= 0) items[idx] = entity;
    else items.push(entity);
    store.saveSoon();
  }

  deleteHistory(id, space = SPACE_MAIN) {
    this.historyStore(space).update((d) => {
      d.items = d.items.filter((x) => x.id !== id);
    });
  }

  clearHistory(before = 0, space = SPACE_MAIN) {
    this.historyStore(space).update((d) => {
      d.items = before ? d.items.filter((x) => x.visitedAt >= before) : [];
    });
  }

  pruneHistory(space = SPACE_MAIN) {
    const store = this.historyStore(space);
    const items = [...store.data.items].sort((a, b) => b.visitedAt - a.visitedAt);
    if (items.length > HISTORY_LIMIT) store.data.items = items.slice(0, HISTORY_LIMIT);
  }

  /** ===== 密码（由 SecureStore 按空间挂载/持久化） ===== */

  listPasswords(space = SPACE_MAIN) {
    return this._passwords[normalizeSpace(space)];
  }

  setPasswords(list, space = SPACE_MAIN) {
    this._passwords[normalizeSpace(space)] = list;
  }

  upsertPassword(entry, space = SPACE_MAIN) {
    const list = this.listPasswords(space);
    const idx = list.findIndex((x) => x.id === entry.id);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    return entry;
  }

  deletePassword(id, space = SPACE_MAIN) {
    this.setPasswords(this.listPasswords(space).filter((x) => x.id !== id), space);
  }

  findPasswordsByOrigin(origin, space = SPACE_MAIN) {
    const host = String(origin || '').replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    if (!host) return [];
    return this.listPasswords(space).filter((p) => host === p.origin || host.endsWith('.' + p.origin));
  }

  /** ===== 用户脚本 ===== */

  listScripts() {
    return this.scripts.data.items;
  }

  getScript(id) {
    return this.scripts.data.items.find((x) => x.id === id);
  }

  upsertScript(script) {
    const items = this.scripts.data.items;
    const idx = items.findIndex((x) => x.id === script.id);
    if (idx >= 0) items[idx] = { ...items[idx], ...script };
    else items.push(script);
    this.scripts.saveSoon();
    return script;
  }

  deleteScript(id) {
    this.scripts.update((d) => {
      d.items = d.items.filter((x) => x.id !== id);
    });
  }

  setScriptEnabled(id, enabled) {
    const s = this.getScript(id);
    if (s) {
      s.enabled = enabled;
      this.scripts.saveSoon();
    }
  }

  /** ===== GM 值（key = "$namespace:$key"，与 Android GMValueStore 语义一致） ===== */

  gmSet(namespace, key, value) {
    this.gmValues.update((d) => {
      (d[namespace] = d[namespace] || {})[key] = String(value);
    });
  }

  gmGet(namespace, key, defaultValue = null) {
    const v = this.gmValues.data[namespace]?.[key];
    return v === undefined ? defaultValue : v;
  }

  gmDelete(namespace, key) {
    this.gmValues.update((d) => {
      if (d[namespace]) delete d[namespace][key];
    });
  }

  gmList(namespace) {
    return Object.keys(this.gmValues.data[namespace] || {});
  }

  /** ===== 收尾 ===== */

  flushAll() {
    for (const s of [this.meta, this.settings, this.scripts, this.gmValues, this.syncLog]) s.saveNow();
    for (const s of this._historyStores.values()) s.saveNow();
    for (const s of this._bookmarkStores.values()) s.saveNow();
  }
}

module.exports = { DataStore, JsonStore, SPACE_MAIN, SPACE_PRIVATE, SPACE_LABELS, normalizeSpace };
