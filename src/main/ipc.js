'use strict';
/**
 * IPC 总线 — renderer(chrome UI) ↔ 主进程。
 * 同步页 / 设置页 / 数据管理页的全部操作都走这里。
 */

const path = require('path');
const { ipcMain, dialog, clipboard, nativeTheme, shell } = require('electron');
const { parseMetadata } = require('./userscripts/engine');
const vault = require('./sync/vault');

function registerIpc(ctx) {
  const { win, store, tabManager, sync, adblock, downloads, userscripts, secureStore } = ctx;

  const active = () => tabManager.active;
  const activeWeb = () => (active()?.view ? active().view.webContents : null);

  /** ===== 应用 / 标签 ===== */

  ipcMain.handle('app:info', () => ({
    version: require('../../package.json').version,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    deviceName: sync.deviceName(),
    platform: process.platform,
  }));

  ipcMain.handle('app:openExternal', (_, url) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });

  ipcMain.handle('chrome:layout', (_, { height }) => tabManager.setChromeHeight(Math.round(height)));

  ipcMain.handle('win:minimize', () => { win.minimize(); return null; });
  ipcMain.handle('win:maximize', () => {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return null;
  });

  ipcMain.handle('tabs:get', () => {
    // 渲染层启动时主动拉一次，避免早于监听注册的 push 事件丢失
    tabManager.notify();
    return { activeId: tabManager.activeId };
  });

  ipcMain.handle('tabs:action', (_, { cmd, id, ...rest }) => {    const tabId = id ?? tabManager.activeId;
    switch (cmd) {
      case 'new': return tabManager.createTab(rest).id;
      case 'newIncognito': return tabManager.createTab({ incognito: true }).id;
      case 'close': tabManager.closeTab(tabId); return null;
      case 'activate': tabManager.activate(tabId); return null;
      case 'navigate': tabManager.navigate(tabId, rest.url); return null;
      case 'back': tabManager.goBack(tabId); return null;
      case 'forward': tabManager.goForward(tabId); return null;
      case 'reload': tabManager.reload(tabId); return null;
      case 'stop': tabManager.stop(tabId); return null;
      case 'mute': tabManager.toggleMute(tabId); return null;
      case 'devtools': tabManager.toggleDevTools(tabId); return null;
      case 'zoomIn': {
        const wc = tabManager.tabWebContents(tabId);
        if (wc) tabManager.setZoom(tabId, wc.getZoomFactor() * 1.1);
        return wc?.getZoomFactor() ?? 1;
      }
      case 'zoomOut': {
        const wc = tabManager.tabWebContents(tabId);
        if (wc) tabManager.setZoom(tabId, wc.getZoomFactor() / 1.1);
        return wc?.getZoomFactor() ?? 1;
      }
      case 'zoomReset': tabManager.setZoom(tabId, 1); return 1;
      case 'zoomGet': return tabManager.tabWebContents(tabId)?.getZoomFactor() ?? 1;
      case 'restoreTabs': tabManager.restoreTabs(rest.urls || []); return null;
      default: return null;
    }
  });

  /** ===== 书签 ===== */

  ipcMain.handle('bookmarks:list', () => store.listBookmarks());
  ipcMain.handle('bookmarks:add', (_, { url, title, folder }) => {
    const bm = store.saveBookmark({ url, title: title || url, folder: folder || null });
    return bm;
  });
  ipcMain.handle('bookmarks:remove', (_, { id, url }) => {
    if (id) store.deleteBookmark(id);
    else if (url) {
      const bm = store.listBookmarks().find((x) => x.url === url);
      if (bm) store.deleteBookmark(bm.id);
    }
    return null;
  });
  ipcMain.handle('bookmarks:isBookmarked', (_, url) => store.isBookmarked(url));

  /** ===== 历史 ===== */

  ipcMain.handle('history:list', (_, { limit } = {}) => store.listHistory(limit || 500));
  ipcMain.handle('history:remove', (_, id) => { store.deleteHistory(id); return null; });
  ipcMain.handle('history:clear', (_, { before } = {}) => { store.clearHistory(before || 0); return null; });

  /** ===== 密码 ===== */

  ipcMain.handle('passwords:list', () => store.listPasswords().map((p) => ({ ...p, password: '' })));
  ipcMain.handle('passwords:add', (_, entry) => {
    const now = Date.now();
    const rec = {
      id: entry.id || require('crypto').randomUUID(),
      origin: normalizeOrigin(entry.origin),
      title: entry.title || entry.origin,
      username: entry.username || '',
      password: entry.password || '',
      createdAt: entry.createdAt || now,
      updatedAt: now,
    };
    store.upsertPassword(rec);
    secureStore.save(store.listPasswords());
    return { ...rec, password: '' };
  });
  ipcMain.handle('passwords:remove', (_, id) => {
    store.deletePassword(id);
    secureStore.save(store.listPasswords());
    return null;
  });
  ipcMain.handle('passwords:reveal', (_, id) => {
    const p = store.listPasswords().find((x) => x.id === id);
    return p?.password ?? null;
  });
  ipcMain.handle('passwords:fill', (_, id) => {
    const p = store.listPasswords().find((x) => x.id === id);
    const tab = active();
    if (p && tab) {
      tabManager.fillPassword(tab.id, p);
      return true;
    }
    return false;
  });

  /** ===== 脚本 ===== */

  ipcMain.handle('scripts:list', () => store.listScripts().map((s) => ({ ...s, source: undefined, sourceLength: (s.source || '').length })));
  ipcMain.handle('scripts:source', (_, id) => store.getScript(id)?.source ?? null);
  ipcMain.handle('scripts:importFile', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '导入用户脚本',
      filters: [{ name: '用户脚本', extensions: ['user.js', 'js', 'txt'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const fs = require('fs');
    return importScriptSource(store, fs.readFileSync(r.filePaths[0], 'utf8'), path.basename(r.filePaths[0]));
  });
  ipcMain.handle('scripts:importSource', (_, source) => importScriptSource(store, String(source), ''));
  ipcMain.handle('scripts:toggle', (_, { id, enabled }) => { store.setScriptEnabled(id, enabled); return null; });
  ipcMain.handle('scripts:remove', (_, id) => { store.deleteScript(id); return null; });

  /** ===== 设置 ===== */

  ipcMain.handle('settings:get', () => ({ ...store.settings.data, shouldUseDarkColors: nativeTheme.shouldUseDarkColors }));
  ipcMain.handle('settings:set', (_, { key, value }) => {
    const allowed = [
      'themeMode', 'darkThemeVariant', 'searchEngine', 'adBlockingEnabled', 'javaScriptEnabled',
      'loadImages', 'doNotTrack', 'textZoom', 'askDownloadLocation',
    ];
    if (!allowed.includes(key)) return null;
    store.settings.update((d) => { d[key] = value; });

    if (key === 'themeMode') {
      nativeTheme.themeSource = { SYSTEM: 'system', LIGHT: 'light', DARK: 'dark' }[value] || 'system';
    }
    if (key === 'textZoom') {
      for (const t of tabManager.tabs) t.view?.webContents && tabManager.setZoom(t.id, value / 100);
    }
    win.webContents.send('theme:changed', {
      mode: store.settings.data.themeMode,
      variant: store.settings.data.darkThemeVariant,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    });
    return null;
  });

  /** ===== 同步 ===== */

  ipcMain.handle('sync:getState', () => ({ ...sync.state, syncLog: store.syncLog.data }));
  ipcMain.handle('sync:startServer', () => sync.startServer());
  ipcMain.handle('sync:stopServer', () => sync.stopServer());
  ipcMain.handle('sync:startDiscovery', () => sync.startDiscovery());
  ipcMain.handle('sync:stopDiscovery', () => sync.stopDiscovery());
  ipcMain.handle('sync:connect', (_, { host, port, code }) => sync.connect(host, Number(port), String(code)));
  ipcMain.handle('sync:selectPeer', (_, peer) => { sync.selectPeer(peer || {}); return null; });
  ipcMain.handle('sync:pull', () => sync.pullAndMerge());
  ipcMain.handle('sync:push', () => sync.push());
  ipcMain.handle('sync:setVault', (_, { include, passphrase }) => { sync.configureVault(include, passphrase); return null; });
  ipcMain.handle('sync:generatePassphrase', () => vault.generatePassphrase());

  /** ===== 广告过滤 ===== */

  ipcMain.handle('adblock:stats', () => adblock.stats());
  ipcMain.handle('adblock:fetchEasyList', async () => await adblock.fetchEasyList());
  ipcMain.handle('adblock:removeEasyList', () => { adblock.removeEasyList(); return null; });

  /** ===== 下载 ===== */

  ipcMain.handle('downloads:list', () => downloads.list());
  ipcMain.handle('downloads:open', (_, id) => downloads.open(id));
  ipcMain.handle('downloads:show', (_, id) => downloads.showInFolder(id));
  ipcMain.handle('downloads:cancel', (_, id) => downloads.cancel(id));
  ipcMain.handle('downloads:clearFinished', () => downloads.clearFinished());

  /** ===== 页内查找 ===== */

  ipcMain.handle('find:start', (_, { text, forward }) => {
    const tab = active();
    if (tab && text) tabManager.find(tab.id, text, forward !== false);
    return null;
  });
  ipcMain.handle('find:stop', () => {
    const tab = active();
    if (tab) tabManager.stopFind(tab.id);
    return null;
  });

  /** ===== GM 桥（preload sendSync + invoke） ===== */

  ipcMain.on('gm:page-config', (event, payload) => userscripts.onPageConfig(event, payload || {}));
  ipcMain.handle('gm:call', (event, payload) => userscripts.onGmCall({
    store,
    tabManager,
    clipboard,
    Notification: require('electron').Notification,
    win,
  }, event, payload || {}));

  /** ===== 密码填充菜单外的主线程命令（web 快捷键转发） ===== */

  tabManager.on('command', (cmd) => win.webContents.send('chrome:command', cmd));
  tabManager.on('find-result', (result) => win.webContents.send('find:result', result));
}

/** 从脚本源码导入：解析元数据 → 入库 */
function importScriptSource(store, source, fallbackName) {
  const meta = parseMetadata(source);
  const now = Date.now();
  const script = {
    id: require('crypto').randomUUID(),
    name: meta.name || fallbackName.replace(/\.user\.js$|\.js$/i, '') || '未命名脚本',
    namespace: meta.namespace,
    description: meta.description,
    version: meta.version,
    matches: meta.matches,
    includes: meta.includes,
    excludes: meta.excludes,
    grants: meta.grants.filter((g) => g !== 'none').map((g) => ({
      'GM_setValue': 'GM_SET_VALUE', 'GM_getValue': 'GM_GET_VALUE', 'GM_xmlhttpRequest': 'GM_XMLHTTP_REQUEST',
      'GM_notification': 'GM_NOTIFICATION', 'GM_setClipboard': 'GM_SET_CLIPBOARD', 'GM_openInTab': 'GM_OPEN_IN_TAB',
      'GM_addStyle': 'GM_ADD_STYLE', 'GM_log': 'GM_LOG', 'unsafeWindow': 'UNSAFE_WINDOW',
    }[g] || g)),
    runAt: meta.runAt,
    source,
    enabled: true,
    updatedAt: now,
  };
  store.upsertScript(script);
  return { ...script, source: undefined };
}

function normalizeOrigin(origin) {
  return String(origin || '').replace(/^https?:\/\//i, '').split('/')[0].split(':')[0].toLowerCase();
}

module.exports = { registerIpc };
