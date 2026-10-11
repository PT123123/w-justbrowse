'use strict';
/**
 * TabManager — 每个网页标签一个 WebContentsView，chrome UI（标签条/工具栏）由 renderer 绘制。
 *
 * - 内部页（jb://home、jb://settings…）无 WebContentsView，直接由 renderer 渲染
 * - renderer 通过 chrome:layout 通报 chrome 高度（含地址栏下拉展开），主进程据此排布 Web 视图
 * - Session：persist:main 持久浏览 / jb-incognito 无痕（不落历史）
 * - 广告拦截 / 图片开关 / DNT / UA 去 Electron 特征都在 session 层统一处理
 */

const path = require('path');
const { WebContentsView, Menu, MenuItem, app, session: electronSession } = require('electron');
const { EventEmitter } = require('events');

const HOME_URL = 'jb://home';
const INTERNAL_PREFIX = 'jb://';

let nextTabId = 1;

class TabManager extends EventEmitter {
  constructor({ win, store, adblock, userscripts, saveTabsFile }) {
    super();
    this.win = win;
    this.store = store;
    this.adblock = adblock;
    this.userscripts = userscripts;
    this.tabsFile = saveTabsFile;
    /** tabs: 有序数组 { id, url, title, favicon, loading, incognito, view|null, muted } */
    this.tabs = [];
    this.activeId = null;
    this.chromeHeight = 0;
    this.mainSession = electronSession.fromPartition('persist:main');
    this.incognitoSession = electronSession.fromPartition('jb-incognito');
    this.setupSession(this.mainSession, { persist: true });
    this.setupSession(this.incognitoSession, { persist: false });
  }

  /** ===== session 层 ===== */

  setupSession(sess, { persist }) {
    // UA 去 Electron 特征（对应 Android 端 UA 去 WebView 特征的处理思路）
    const ua = sess.getUserAgent().replace(/\s?Electron\/[\d.]+/g, '');
    sess.setUserAgent(ua);

    // 唯一的 onBeforeRequest：广告拦截 + 图片开关合并处理
    sess.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      if (this.adblock.enabled && this.adblock.intercept(details)) {
        return callback({ cancel: true });
      }
      if (!this.store.settings.data.loadImages && details.resourceType === 'image') {
        return callback({ cancel: true });
      }
      callback({});
    });

    // DNT
    sess.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      const headers = details.requestHeaders;
      if (this.store.settings.data.doNotTrack) headers.DNT = '1';
      callback({ requestHeaders: headers });
    });

    // 权限：默认拒绝（定位/通知等），全屏由 HTML5 API 自理
    sess.setPermissionRequestHandler((wc, permission, callback) => {
      const allowed = ['media', 'clipboard-sanitized-write', 'fullscreen', 'pointerLock'];
      callback(allowed.includes(permission));
    });

    // 下载（persist 会话才落下载历史）
    if (persist && this.onWillDownload) {
      sess.on('will-download', (event, item, wc) => this.onWillDownload(event, item, wc));
    }
  }

  /** ===== 标签生命周期 ===== */

  createTab({ url = HOME_URL, background = false, incognito = false } = {}) {
    const tab = {
      id: nextTabId++,
      url,
      title: url === HOME_URL ? '主页' : url,
      favicon: null,
      loading: false,
      incognito,
      view: null,
      muted: false,
    };
    this.tabs.push(tab);
    if (/^https?:/i.test(url) || url.startsWith('file:')) this.ensureView(tab);
    if (!background) this.activate(tab.id);
    this.persistTabs();
    this.notify();
    return tab;
  }

  ensureView(tab) {
    if (!tab.view) {
      const view = new WebContentsView({
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          preload: path.join(__dirname, 'userscripts', 'gm-preload.js'),
          partition: tab.incognito ? 'jb-incognito' : 'persist:main',
          autoplayPolicy: 'no-user-gesture-required',
        },
      });
      tab.view = view;
      const wc = view.webContents;
      this.attachWebContents(tab, wc);
      if (tab.url && tab.url !== 'about:blank' && !wc.getURL()) {
        wc.loadURL(tab.url).catch(() => {});
      }
      this.win.contentView.addChildView(view);
      this.applySettingsToWebContents(wc);
      this.layoutOne(tab);
    }
    return tab.view;
  }

  attachWebContents(tab, wc) {
    wc.on('did-start-loading', () => { tab.loading = true; this.notify(); });
    wc.on('did-stop-loading', () => {
      tab.loading = false;
      tab.url = wc.getURL() || tab.url;
      this.persistTabs();
      this.notify();
    });
    wc.on('did-navigate', (_, url) => {
      tab.url = url;
      if (!tab.incognito && /^https?:/i.test(url)) {
        this.store.recordVisit(url, wc.getTitle?.() || url, tab.favicon);
      }
      this.notify();
    });
    wc.on('did-navigate-in-page', (_, url, isMainFrame) => {
      if (isMainFrame) {
        tab.url = url;
        this.notify();
      }
    });
    wc.on('page-title-updated', (_, title) => {
      tab.title = title;
      if (!tab.incognito && /^https?:/i.test(tab.url)) {
        this.store.updateHistoryMeta(tab.url, { title });
      }
      this.notify();
    });
    wc.on('page-favicon-updated', (_, icons) => {
      tab.favicon = icons?.length ? icons[icons.length - 1] : null;
      if (!tab.incognito && /^https?:/i.test(tab.url)) {
        this.store.updateHistoryMeta(tab.url, { faviconUrl: tab.favicon });
      }
      this.notify();
    });
    wc.on('did-fail-load', (_, code, desc, url, isMainFrame) => {
      if (isMainFrame && code !== -3 && /^https?:/i.test(url)) this.showErrorPage(tab, url, code, desc);
    });
    wc.on('dom-ready', () => this.adblock.injectCosmetic(wc));
    wc.on('enter-html-full-screen', () => this.emit('fullscreen', true));
    wc.on('leave-html-full-screen', () => this.emit('fullscreen', false));
    wc.on('found-in-page', (_, result) => this.emit('find-result', result));
    wc.on('cursor-changed', () => { /* noop */ });
    wc.setWindowOpenHandler(({ url: newUrl, disposition }) => {
      if (/^https?:/i.test(newUrl) || newUrl.startsWith('file:')) {
        this.createTab({ url: newUrl, background: disposition === 'background-tab', incognito: tab.incognito });
      }
      return { action: 'deny' };
    });
    wc.on('context-menu', (_, params) => this.showContextMenu(tab, params));
    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && this.handleShortcut(input)) event.preventDefault();
    });
    wc.on('audio-state-changed', () => { tab.audible = wc.isCurrentlyAudible(); this.notify(); });
    wc.on('render-process-gone', (_, details) => {
      if (details.reason !== 'clean-exit') this.showErrorPage(tab, tab.url, -1, '页面进程异常退出');
    });
  }

  showErrorPage(tab, url, code, desc) {
    const html = `<!doctype html><meta charset="utf-8"><body style="font-family:system-ui,'Microsoft YaHei',sans-serif;background:#f6f7f9;color:#1f2329;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;max-width:440px"><div style="font-size:52px">🌐</div><h2 style="margin:8px 0">无法访问此页面</h2><p style="color:#646a73;word-break:break-all">${escapeHtml(url)}</p><p style="color:#98a1b3;font-size:13px">错误码 ${code}：${escapeHtml(desc || '')}</p><p><a href="${escapeHtml(url)}" style="color:#3370ff;text-decoration:none;font-size:15px">重新加载</a></p></div></body>`;
    tab.view?.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  }

  closeTab(id) {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const tab = this.tabs[idx];
    if (tab.view) {
      tab.view.webContents.close();
      this.win.contentView.removeChildView(tab.view);
    }
    this.tabs.splice(idx, 1);
    if (this.activeId === id) {
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)];
      if (next) this.activate(next.id);
      else this.createTab({ url: HOME_URL });
      return;
    }
    this.persistTabs();
    this.notify();
  }

  activate(id) {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    this.activeId = id;
    for (const t of this.tabs) {
      if (t.view && t.id !== id) this.win.contentView.removeChildView(t.view);
    }
    if (tab.view) {
      this.win.contentView.addChildView(tab.view);
      this.layoutOne(tab);
      tab.view.webContents.focus();
    }
    this.persistTabs();
    this.notify();
  }

  get active() {
    return this.tabs.find((t) => t.id === this.activeId) || null;
  }

  /** ===== 导航操作 ===== */

  navigate(id, url) {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    let target = String(url || '').trim();
    if (!target) return;
    if (!/^https?:\/\//i.test(target) && !target.startsWith('jb://') && !target.startsWith('file:')
      && !/^[a-z][a-z0-9+.-]*:/i.test(target)) {
      // 无 scheme：视为 URL 或搜索词
      target = looksLikeUrl(target) ? 'https://' + target : this.searchUrl(target);
    }
    tab.url = target;
    if (target.startsWith(INTERNAL_PREFIX)) {
      // 切到内部页：隐藏 web 视图
      if (tab.view) this.win.contentView.removeChildView(tab.view);
      tab.view?.stop?.();
      tab.title = internalTitle(target);
      tab.favicon = null;
      this.notify();
      return;
    }
    if (/^https?:/i.test(target) || target.startsWith('file:')) {
      this.ensureView(tab);
      if (tab.view) {
        this.win.contentView.addChildView(tab.view);
        this.layoutOne(tab);
        tab.view.webContents.loadURL(target).catch(() => {});
        tab.view.webContents.focus();
      }
      this.notify();
    }
  }

  searchUrl(query) {
    const engines = {
      GOOGLE: 'https://www.google.com/search?q=%s',
      BING: 'https://www.bing.com/search?q=%s',
      DUCKDUCKGO: 'https://duckduckgo.com/?q=%s',
      BAIDU: 'https://www.baidu.com/s?wd=%s',
    };
    const tpl = engines[this.store.settings.data.searchEngine] || engines.BING;
    return tpl.replace('%s', encodeURIComponent(query));
  }

  goBack(id) { this.tabWebContents(id)?.goBack(); }
  goForward(id) { this.tabWebContents(id)?.goForward(); }
  reload(id) { this.tabWebContents(id)?.reload(); }
  stop(id) { this.tabWebContents(id)?.stop(); }
  close() { const t = this.active; if (t) this.closeTab(t.id); }

  setZoom(id, factor) {
    const wc = this.tabWebContents(id);
    if (wc) wc.setZoomFactor(Math.min(3, Math.max(0.25, factor)));
  }

  toggleMute(id) {
    const wc = this.tabWebContents(id);
    const tab = this.tabs.find((t) => t.id === id);
    if (wc && tab) {
      tab.muted = !tab.muted;
      wc.setAudioMuted(tab.muted);
      this.notify();
    }
  }

  toggleDevTools(id) {
    const wc = this.tabWebContents(id);
    if (wc) wc.toggleDevTools();
  }

  find(id, text, forward = true) {
    const wc = this.tabWebContents(id);
    if (wc && text) wc.findInPage(text, { forward, findNext: true });
  }

  stopFind(id) {
    const wc = this.tabWebContents(id);
    if (wc) wc.stopFindInPage('clearSelection');
  }

  fillPassword(id, entry) {
    const wc = this.tabWebContents(id);
    if (!wc) return;
    wc.executeJavaScript(`(() => {
      const pw = document.querySelector('input[type=password]');
      if (!pw) return false;
      const form = pw.closest('form');
      const userField = (form || document).querySelector(
        'input[type=text]:not([style*="display: none"]), input[type=email]'
      );
      if (userField && !userField.value) {
        userField.value = ${JSON.stringify(entry.username)};
        userField.dispatchEvent(new Event('input', { bubbles: true }));
      }
      pw.value = ${JSON.stringify(entry.password)};
      pw.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`).catch(() => {});
  }

  tabWebContents(id) {
    return this.tabs.find((t) => t.id === id)?.view?.webContents || null;
  }

  /** ===== 快捷键（web 视图内按键） ===== */

  handleShortcut(input) {
    const ctrl = input.control || input.meta;
    const shift = input.shift;
    const key = (input.key || '').toLowerCase();
    const t = this.active;
    if (!t) return false;
    if (ctrl && !shift && key === 't') { this.createTab({}); return true; }
    if (ctrl && shift && key === 't') { this.createTab({ incognito: true }); return true; }
    if (ctrl && key === 'w') { this.closeTab(t.id); return true; }
    if (ctrl && key === 'r') { this.reload(t.id); return true; }
    if (key === 'f5') { this.reload(t.id); return true; }
    if (ctrl && key === 'f') { this.emit('command', 'find'); return true; }
    if (ctrl && key === 'd') { this.emit('command', 'bookmark'); return true; }
    if (ctrl && key === '=') { this.setZoom(t.id, (t.view?.webContents.getZoomFactor() || 1) * 1.1); return true; }
    if (ctrl && key === '-') { this.setZoom(t.id, (t.view?.webContents.getZoomFactor() || 1) / 1.1); return true; }
    if (ctrl && key === '0') { this.setZoom(t.id, 1); return true; }
    if (ctrl && key === 'tab') { this.cycleTab(1); return true; }
    if (ctrl && shift && key === 'tab') { this.cycleTab(-1); return true; }
    if (input.alt && key === 'arrowleft') { this.goBack(t.id); return true; }
    if (input.alt && key === 'arrowright') { this.goForward(t.id); return true; }
    if (key === 'f11') { this.win.setFullScreen(!this.win.isFullScreen()); return true; }
    return false;
  }

  cycleTab(delta) {
    if (this.tabs.length < 2) return;
    const idx = this.tabs.findIndex((t) => t.id === this.activeId);
    const next = this.tabs[(idx + delta + this.tabs.length) % this.tabs.length];
    this.activate(next.id);
  }

  /** ===== 右键菜单 ===== */

  showContextMenu(tab, params) {
    const menu = new Menu();
    const add = (label, click, enabled = true) => menu.append(new MenuItem({ label, click, enabled }));

    if (params.linkURL) {
      add('新标签页打开链接', () => this.createTab({ url: params.linkURL, background: true, incognito: tab.incognito }));
      add('复制链接地址', () => require('electron').clipboard.writeText(params.linkURL));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    if (params.srcURL && params.mediaType === 'image') {
      add('复制图片', () => tab.view?.webContents.copyImageAt(params.x, params.y));
      add('复制图片地址', () => require('electron').clipboard.writeText(params.srcURL));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    if (params.isEditable && params.misspelledWord === '' && params.inputFieldType !== 'none') {
      // 密码填充：本站点已存密码时提供入口
      const host = safeHost(tab.url);
      const saved = host ? this.store.findPasswordsByOrigin(host) : [];
      if (saved.length && params.inputFieldType === 'password') {
        for (const entry of saved.slice(0, 3)) {
          add(`填充密码（${entry.username}）`, () => this.fillPassword(tab.id, entry));
        }
        menu.append(new MenuItem({ type: 'separator' }));
      }
      add('粘贴', () => tab.view?.webContents.paste(), params.editFlags.canPaste);
    }
    if (params.selectionText) {
      add('复制', () => require('electron').clipboard.writeText(params.selectionText), params.editFlags.canCopy);
      add('在新标签页搜索', () => this.createTab({ url: this.searchUrl(params.selectionText), incognito: tab.incognito }));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    add('后退', () => this.goBack(tab.id), tab.view?.webContents.navigationHistory.canGoBack());
    add('前进', () => this.goForward(tab.id), tab.view?.webContents.navigationHistory.canGoForward());
    add('重新加载', () => this.reload(tab.id));
    menu.append(new MenuItem({ type: 'separator' }));
    add('检查元素', () => {
      tab.view?.webContents.inspectElement(params.x, params.y);
    });
    menu.popup({ window: this.win });
  }

  /** ===== 设置应用 / 布局 ===== */

  applySettingsToWebContents(wc) {
    const d = this.store.settings.data;
    wc.setZoomFactor(Math.min(3, Math.max(0.25, (d.textZoom || 100) / 100)));
  }

  layoutOne(tab) {
    if (!tab.view) return;
    const [w, h] = this.win.getContentSize();
    const visible = tab.id === this.activeId && !tab.url.startsWith(INTERNAL_PREFIX);
    if (!visible) return;
    tab.view.setBounds({ x: 0, y: this.chromeHeight, width: w, height: Math.max(0, h - this.chromeHeight) });
  }

  layout() {
    for (const t of this.tabs) this.layoutOne(t);
  }

  setChromeHeight(h) {
    if (this.chromeHeight !== h) {
      this.chromeHeight = h;
      this.layout();
    }
  }

  /** ===== 通知 renderer / 持久化 ===== */

  notify() {
    const state = {
      activeId: this.activeId,
      tabs: this.tabs.map((t) => ({
        id: t.id,
        url: t.url,
        title: t.title,
        favicon: t.favicon,
        loading: t.loading,
        incognito: t.incognito,
        muted: !!t.muted,
        audible: !!t.audible,
        canBack: !!t.view?.webContents.navigationHistory.canGoBack(),
        canForward: !!t.view?.webContents.navigationHistory.canGoForward(),
      })),
    };
    this.emit('state', state);
    this.win?.webContents?.send('tabs:state', state);
    this.emit('active-changed', this.active);
  }

  persistTabs() {
    if (!this.tabsFile) return;
    const list = this.tabs
      .filter((t) => !t.incognito && /^https?:/i.test(t.url))
      .map((t) => ({ url: t.url, title: t.title }));
    const { JsonStore } = require('./store');
    if (!this._tabsStore) this._tabsStore = new JsonStore(this.tabsFile, { items: [] });
    this._tabsStore.data.items = list;
    this._tabsStore.saveSoon();
  }

  restoreTabs(urls) {
    for (const url of urls.slice(0, 20)) {
      this.createTab({ url, background: true, incognito: false });
    }
    if (!this.tabs.length || this.activeId === null) this.createTab({ url: HOME_URL });
    if (!this.tabs.some((t) => t.id === this.activeId)) this.activate(this.tabs[0].id);
  }

  destroy() {
    for (const t of this.tabs) {
      try { t.view?.webContents.close(); } catch (_) { /* noop */ }
    }
    this.tabs = [];
  }
}

function looksLikeUrl(s) {
  if (/^localhost([:\/]|$)/i.test(s)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/.test(s)) return true;
  return /^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(s) && !s.includes(' ');
}

function safeHost(url) {
  try { return new URL(url).hostname; } catch (_) { return ''; }
}

function internalTitle(url) {
  const name = url.replace(INTERNAL_PREFIX, '').split('/')[0];
  const titles = {
    home: '主页', history: '历史记录', bookmarks: '书签', passwords: '密码管理',
    scripts: '脚本管理', sync: '局域网同步', settings: '设置', downloads: '下载管理', about: '关于',
  };
  return titles[name] || name;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

module.exports = { TabManager, HOME_URL, INTERNAL_PREFIX };
