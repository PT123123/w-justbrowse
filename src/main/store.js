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
 *
 * 落盘规矩（JsonStore）：tmp 写完再 rename 盖（不会留下半截文件），盖之前把上一份存成 `.bak`；
 * 读到不合法 JSON 时把原文件挪成 `.corrupt-<时间>` 保字节、优先用 `.bak` 恢复；
 * 文件读不出或被别人占用时一律**拒写**，「我这次没读到」绝不能写成「这台机器上没有数据」。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isEnvelope } = require('./keyring');

/** 单次落盘的内联重试（Windows 上杀软/索引正在读这个文件时 rename 会撞 EBUSY） */
const WRITE_ATTEMPTS = 3;
const RETRY_DELAY_MS = [0, 60, 180];
/** 内联重试全失败后，隔这么久再自己试一次（不改数据，只是把内存里那份再写一遍） */
const WRITE_RETRY_LATER_MS = 5000;

function sleepSync(ms) {
  if (!ms) return;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_) { /* 没有 SharedArrayBuffer 就立刻重试 */ }
}

/** 把读不出来的文件挪走留档（不删）—— 删掉等于替用户决定了这份数据不要了 */
function quarantine(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bad = `${file}.corrupt-${stamp}`;
  try {
    fs.renameSync(file, bad);
    return bad;
  } catch (_) {
    try {
      fs.copyFileSync(file, bad);
      return bad;
    } catch (_) {
      return null;
    }
  }
}

class JsonStore {
  constructor(file, defaults = {}, cipher = null) {
    this.file = file;
    this.cipher = cipher;
    /** 文件里的数据解不开/读不出：读当空、写一律拒绝，绝不把数据覆盖成空的 */
    this.sealed = false;
    this._data = defaults;
    this._timer = null;
    this._writeFailed = false;
    this._read(defaults);
  }

  /**
   * 读一次库，三种结局分开处理：
   * - 没有这个文件 → 用默认值（首启动）
   * - 文件在但读不出（被别的进程占用/没权限）→ 标成 sealed：这一轮当空库用，但**拒写**，
   *   否则「读不到」会被写成「这台机器上一条记录都没有」，把真数据洗掉
   * - 文件在、读得出但不是合法 JSON（写一半断电/被人截断）→ 挪成 .corrupt-<时间> 保字节，
   *   再试同目录的 .bak；两条都断了才按默认值起步
   */
  _read(defaults) {
    let text;
    try {
      if (!fs.existsSync(this.file)) return;
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      this.sealed = true;
      console.error(`[store] 读不出 ${path.basename(this.file)}（${e.message}）—— 这一轮只读不写，免得把它盖成空的`);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      this._healCorrupt(defaults, e);
      return;
    }
    if (isEnvelope(parsed)) {
      if (!this.cipher) {
        this.sealed = true;
        console.error(`[store] ${path.basename(this.file)} 是加密的，但主密钥不可用（Windows 账户变了？）—— 只读不写`);
        return;
      }
      try {
        this._data = { ...defaults, ...JSON.parse(this.cipher.open(parsed)) };
      } catch (e) {
        this.sealed = true;
        console.error(`[store] ${path.basename(this.file)} 解密失败:`, e.message);
      }
      return;
    }
    this._data = { ...defaults, ...parsed };
  }

  _healCorrupt(defaults, err) {
    const name = path.basename(this.file);
    const moved = quarantine(this.file);
    console.error(`[store] ${name} 不是合法 JSON（${err.message}）`
      + (moved ? `，原文件已挪到 ${path.basename(moved)} 留档` : '，原文件挪不走，只能放弃恢复'));
    const bak = `${this.file}.bak`;
    try {
      if (fs.existsSync(bak)) {
        this._data = { ...defaults, ...JSON.parse(fs.readFileSync(bak, 'utf8')) };
        console.warn(`[store] ${name} 用上一份 .bak 恢复了（不是最新的，但比空库强）`);
        return;
      }
    } catch (e) {
      console.error(`[store] ${name}.bak 也读不出（${e.message}），按默认值起步`);
    }
    this._data = { ...defaults };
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
    if (this.sealed) {
      console.error(`[store] 拒写 ${path.basename(this.file)}：里面的数据解不开，不能拿空库覆盖它`);
      return;
    }
    let payload;
    try {
      const json = JSON.stringify(this._data, null, 1);
      payload = this.cipher ? this.cipher.encrypt(json) : json;
    } catch (e) {
      console.error(`[store] 序列化失败 ${path.basename(this.file)}:`, e.message);
      return;
    }
    const tmp = `${this.file}.${process.pid}.tmp`;
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      sleepSync(RETRY_DELAY_MS[attempt]);
      try {
        fs.writeFileSync(tmp, payload, 'utf8');
        // 先把上一份留成 .bak 再盖：下一次读不出时就有东西可回，代价是一次同目录复制
        try {
          if (fs.existsSync(this.file)) fs.copyFileSync(this.file, `${this.file}.bak`);
        } catch (_) { /* 备份失败不挡住这次落盘 */ }
        fs.renameSync(tmp, this.file);
        if (this._writeFailed) {
          this._writeFailed = false;
          console.warn(`[store] ${path.basename(this.file)} 又能写得进了`);
        }
        return;
      } catch (e) {
        try { fs.rmSync(tmp, { force: true }); } catch (_) { /* noop */ }
        if (attempt === WRITE_ATTEMPTS - 1) {
          if (!this._writeFailed) {
            console.error(`[store] 写入失败 ${path.basename(this.file)}（${e.message}）：内存里那份还在，稍后自动再试`);
            this._writeFailed = true;
          }
          this._timer = setTimeout(() => {
            this._timer = null;
            this.saveNow();
          }, WRITE_RETRY_LATER_MS);
        }
      }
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
  constructor(dir, opts = {}) {
    this.dir = dir;
    /** (space, name) → cipher|null；独立空间给密文信封，主空间给 null 走明文 */
    this.cipherOf = typeof opts.cipher === 'function' ? opts.cipher : () => null;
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
      downloadPath: '',               // 空 = 系统下载目录
      mediaSniffing: true,           // 视频嗅探（网络层收集 + 页面层扫描）
      easyListFetchedAt: 0,
      syncAuto: true,                // 局域网同步引擎随 App 自启（协议 v2 实时同步）
      syncSpaceMain: true,           // 主空间数据参与同步
      syncSpacePrivate: true,        // 独立空间数据参与同步
    });

    this._historyStores = new Map();
    this._bookmarkStores = new Map();

    this.scripts = new JsonStore(path.join(dir, 'scripts.json'), { items: [] });
    this.gmValues = new JsonStore(path.join(dir, 'gm-values.json'), {});
    this.syncLog = new JsonStore(path.join(dir, 'sync-log.json'), { lastPull: 0, lastPush: 0, lastPeer: '' });

    // 密码库由 SecureStore 管理（加密落盘），按空间各一份
    this._passwords = { [SPACE_MAIN]: [], [SPACE_PRIVATE]: [] };

    /** 同步引擎的变更钩子：写方法 → notifyChange(space, kind) → onChange 的订阅者 */
    this._changeListeners = [];
  }

  /** 订阅数据变更（同步引擎用）。fn(space, kind)，kind ∈ bookmarks|history|passwords|scripts */
  onChange(fn) {
    if (typeof fn === 'function') this._changeListeners.push(fn);
  }

  notifyChange(space, kind) {
    for (const fn of this._changeListeners) {
      try { fn(space, kind); } catch (e) { console.error('[store] change listener 失败:', e.message); }
    }
  }

  historyStore(space = SPACE_MAIN) {
    const id = normalizeSpace(space);
    if (!this._historyStores.has(id)) {
      const file = path.join(this.dir, spaceFile(id, 'history'));
      this._historyStores.set(id, new JsonStore(file, { items: [] }, this.cipherOf(id, 'history')));
    }
    return this._historyStores.get(id);
  }

  bookmarkStore(space = SPACE_MAIN) {
    const id = normalizeSpace(space);
    if (!this._bookmarkStores.has(id)) {
      const file = path.join(this.dir, spaceFile(id, 'bookmarks'));
      this._bookmarkStores.set(id, new JsonStore(file, { items: [] }, this.cipherOf(id, 'bookmarks')));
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
      // 远端快照不带图标，合并时别让本地图标被 null 洗掉（重导航前拿不回来）
      faviconUrl: bm.faviconUrl ?? (idx >= 0 ? items[idx].faviconUrl : null) ?? null,
      createdAt: bm.createdAt || Date.now(),
      updatedAt: bm.updatedAt || Date.now(),
      orderIndex: idx >= 0 ? items[idx].orderIndex : items.length,
    };
    if (idx >= 0) items[idx] = entity;
    else items.push(entity);
    store.saveSoon();
    this.notifyChange(space, 'bookmarks');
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
    this.notifyChange(space, 'bookmarks');
  }

  isBookmarked(url, space = SPACE_MAIN) {
    return this.listBookmarks(space).some((x) => x.url === url);
  }

  /** 外部导入：同 URL 已存在就跳过（不改标题、不动文件夹），保留来源的文件夹路径 */
  importBookmarks(entries, space = SPACE_MAIN) {
    let added = 0;
    let skipped = 0;
    const now = Date.now();
    for (const e of entries) {
      if (!/^https?:/i.test(e.url || '')) { skipped += 1; continue; }
      if (this.isBookmarked(e.url, space)) { skipped += 1; continue; }
      this.upsertBookmark({
        id: e.id || crypto.randomUUID(),
        title: e.title || e.url,
        url: e.url,
        folder: e.folder ?? null,
        faviconUrl: e.faviconUrl ?? null,
        createdAt: Number(e.createdAt) > 0 ? Number(e.createdAt) : now,
        updatedAt: now,
      }, space);
      added += 1;
    }
    return { added, skipped };
  }

  /** 密码导入：按 (origin, username) 去重 */
  importPasswords(entries, space = SPACE_MAIN) {
    const list = this.listPasswords(space);
    const now = Date.now();
    let added = 0;
    let skipped = 0;
    for (const e of entries) {
      const origin = String(e.origin || '').replace(/^https?:\/\//, '').split('/')[0];
      if (!origin || !e.password) { skipped += 1; continue; }
      const dup = list.find((p) => p.origin === origin && (p.username || '') === (e.username || ''));
      if (dup) { skipped += 1; continue; }
      this.upsertPassword({
        id: e.id || crypto.randomUUID(),
        origin,
        title: e.title || origin,
        username: e.username || '',
        password: e.password,
        createdAt: Number(e.createdAt) > 0 ? Number(e.createdAt) : now,
        updatedAt: now,
      }, space);
      added += 1;
    }
    return { added, skipped };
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
    this.notifyChange(space, 'history');
    // 记账之后顺带修剪：不修就只进不出，攒几年后一次落盘要重写十几兆。
    // 留出 200 条余量再修，免得每来一条新地址都排一次两万条
    if (items.length > HISTORY_LIMIT + 200) this.pruneHistory(space);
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
    this.notifyChange(space, 'history');
  }

  /**
   * 外部导入：按 URL 合并，保留较晚的 visitedAt，次数取两边较大值。
   * 时间用来源自己的（导入不重新盖章），拿不到时间才落当下。
   * 次数不累加：同一份来源再导一次应当是幂等的，累加会把访问数翻倍。
   */
  importHistory(entries, space = SPACE_MAIN) {
    const store = this.historyStore(space);
    const items = store.data.items;
    let added = 0;
    let merged = 0;
    for (const e of entries) {
      if (!/^https?:/i.test(e.url || '')) continue;
      const visitedAt = Number(e.visitedAt) > 0 ? Number(e.visitedAt) : Date.now();
      const count = Number(e.visitCount) > 0 ? Number(e.visitCount) : 1;
      const existing = items.find((x) => x.url === e.url);
      if (existing) {
        existing.visitCount = Math.max(existing.visitCount, count);
        if (visitedAt > existing.visitedAt) {
          existing.visitedAt = visitedAt;
          existing.title = e.title || existing.title;
        }
        merged += 1;
      } else {
        items.push({
          id: e.id || crypto.randomUUID(),
          url: e.url,
          title: e.title || e.url,
          faviconUrl: e.faviconUrl ?? null,
          visitedAt,
          visitCount: count,
        });
        added += 1;
      }
    }
    store.saveSoon();
    this.pruneHistory(space);
    this.notifyChange(space, 'history');
    return { added, merged };
  }

  deleteHistory(id, space = SPACE_MAIN) {
    this.historyStore(space).update((d) => {
      d.items = d.items.filter((x) => x.id !== id);
    });
    this.notifyChange(space, 'history');
  }

  clearHistory(before = 0, space = SPACE_MAIN) {
    this.historyStore(space).update((d) => {
      d.items = before ? d.items.filter((x) => x.visitedAt >= before) : [];
    });
    this.notifyChange(space, 'history');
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
    this.notifyChange(space, 'passwords');
    return entry;
  }

  deletePassword(id, space = SPACE_MAIN) {
    this.setPasswords(this.listPasswords(space).filter((x) => x.id !== id), space);
    this.notifyChange(space, 'passwords');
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
    this.notifyChange(null, 'scripts');
    return script;
  }

  deleteScript(id) {
    this.scripts.update((d) => {
      d.items = d.items.filter((x) => x.id !== id);
    });
    this.notifyChange(null, 'scripts');
  }

  setScriptEnabled(id, enabled) {
    const s = this.getScript(id);
    if (s) {
      s.enabled = enabled;
      this.scripts.saveSoon();
      this.notifyChange(null, 'scripts');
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
