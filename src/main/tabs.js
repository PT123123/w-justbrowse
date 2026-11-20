'use strict';
/**
 * TabManager — 每个网页标签一个 WebContentsView，chrome UI（标签条/工具栏）由 renderer 绘制。
 *
 * - 内部页（jb://home、jb://settings…）无 WebContentsView，直接由 renderer 渲染
 * - renderer 通过 chrome:layout 通报 chrome 高度（含地址栏下拉展开），主进程据此排布 Web 视图
 * - 空间（对应 Android SpaceId）：全局一次切换，MAIN 主空间 / PRIVATE 独立空间。
 *   两者的 Cookie、站点存储、历史、书签、密码、下载之外的一切浏览数据各自独立；
 *   油猴脚本、广告过滤、UA、DNT、全局设置两个空间共用。空间二选一：切走时另一边整批销毁。
 * - Session：persist:main 主空间 / persist:private 独立空间（都是持久的）/ jb-incognito 无痕（不落历史、不写盘）
 * - 广告拦截 / 图片开关 / DNT / UA 去 Electron 特征 / 强制深色都在 session 与标签层统一处理
 * - 视频嗅探（media/sniffer.js）：网络层挂在本文件的 onHeadersReceived，页面层由 sniffer 自己跑脚本
 */

const path = require('path');
const { WebContentsView, Menu, MenuItem, app, session: electronSession, nativeTheme } = require('electron');
const { EventEmitter } = require('events');

const { SPACE_MAIN, SPACE_PRIVATE, SPACE_LABELS, normalizeSpace } = require('./store');
const { guardWebRequest, safeSend, reportError } = require('./diag');

const HOME_URL = 'jb://home';
const INTERNAL_PREFIX = 'jb://';

/** 空间 → Chromium 持久分区（Cookie/localStorage/缓存天然隔离） */
const SPACE_PARTITION = { [SPACE_MAIN]: 'persist:main', [SPACE_PRIVATE]: 'persist:private' };

let nextTabId = 1;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class TabManager extends EventEmitter {
  constructor({ win, store, adblock, userscripts, dark, media, saveTabsFile }) {
    super();
    this.win = win;
    this.store = store;
    this.adblock = adblock;
    this.userscripts = userscripts;
    this.dark = dark;
    this.media = media;
    this.tabsFile = saveTabsFile;
    /** tabs: 有序数组 { id, url, title, favicon, loading, incognito, space, view|null, muted } */
    this.tabs = [];
    this.activeId = null;
    this.chromeHeight = 0;
    /** 当前空间：每次冷启动回到主空间（与 Android SpaceController 一致） */
    this.space = SPACE_MAIN;
    /** 属于别的空间、还没轮到建出来的标签：{ url, title, space }。没验证过就不加载页面 */
    this.pendingRestore = { [SPACE_MAIN]: [], [SPACE_PRIVATE]: [] };
    this.mainSession = electronSession.fromPartition(SPACE_PARTITION[SPACE_MAIN]);
    this.privateSession = electronSession.fromPartition(SPACE_PARTITION[SPACE_PRIVATE]);
    this.incognitoSession = electronSession.fromPartition('jb-incognito');
    this.setupSession(this.mainSession);
    this.setupSession(this.privateSession);
    this.setupSession(this.incognitoSession);
    // 系统明暗跟着设置变时，已存在的网页视图底布也要一起换，不然新页面画出来之前会露一帧旧底色
    nativeTheme.on('updated', () => this.applyViewBackgrounds());
  }

  /** 网页视图的底布：深色强制反相时用暗底，免得两次文档之间露出白块 */
  viewBackground() {
    return this.dark.active ? '#1b1d21' : '#ffffff';
  }

  applyViewBackgrounds() {
    const color = this.viewBackground();
    for (const tab of this.tabs) {
      if (!tab.view || tab.view.webContents.isDestroyed()) continue;
      try { tab.view.setBackgroundColor(color); } catch (_) { /* 视图正在销毁 */ }
    }
  }

  /** ===== session 层 ===== */

  setupSession(sess) {
    // UA 去 Electron 特征（对应 Android 端 UA 去 WebView 特征的处理思路）
    const ua = sess.getUserAgent().replace(/\s?Electron\/[\d.]+/g, '');
    sess.setUserAgent(ua);

    // 三条钩子全部过 guardWebRequest：这些回调里抛一个异常，Chromium 就永远等不到答复，
    // 用户看到的是「这个页面转圈转到超时」——比拦截逻辑本身出错难查十倍
    sess.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*'] },
      guardWebRequest('before-request', (details, reply) => {
        if (this.adblock.enabled && this.adblock.intercept(details)) return reply({ cancel: true });
        if (!this.store.settings.data.loadImages && details.resourceType === 'image') return reply({ cancel: true });
        reply({});
      })
    );

    // DNT
    sess.webRequest.onBeforeSendHeaders(
      { urls: ['http://*/*', 'https://*/*'] },
      guardWebRequest('before-send-headers', (details, reply) => {
        const headers = details.requestHeaders;
        if (this.store.settings.data.doNotTrack) headers.DNT = '1';
        reply({ requestHeaders: headers });
      })
    );

    // 视频嗅探（网络层）：只看响应，被广告规则拦掉的不会进清单
    sess.webRequest.onHeadersReceived(
      { urls: ['http://*/*', 'https://*/*'] },
      guardWebRequest('headers-received', (details, reply) => {
        if (this.media?.enabled) {
          const tab = this.tabForWebContents(details.webContentsId);
          if (tab) this.media.observeResponse(details, tab);
        }
        reply({});
      })
    );

    // 权限：默认拒绝（定位/通知等），全屏由 HTML5 API 自理
    sess.setPermissionRequestHandler((wc, permission, callback) => {
      const allowed = ['media', 'clipboard-sanitized-write', 'fullscreen', 'pointerLock'];
      // 同样不能抛：这个回调不答复，页面那一侧的权限请求永远挂着
      try {
        callback(allowed.includes(permission));
      } catch (e) {
        reportError('permission-handler', e);
      }
    });
  }

  /** ===== 标签生命周期 ===== */

  createTab({ url = HOME_URL, background = false, incognito = false, space = this.space } = {}) {
    const tabSpace = normalizeSpace(space);
    const tab = {
      id: nextTabId++,
      url,
      title: url === HOME_URL ? '主页' : url,
      favicon: null,
      loading: false,
      incognito,
      space: tabSpace,
      view: null,
      muted: false,
    };
    this.tabs.push(tab);
    if (/^https?:/i.test(url) || url.startsWith('file:')) {
      this.ensureView(tab);
      this.loadWeb(tab, tab.url).catch(() => {});
    }
    // 不属于当前空间的标签一律留在后台：activate 会拒绝跨空间，切空间只能走 setSpace（那里才做验证）
    if (!background && tabSpace === this.space) this.activate(tab.id);
    this.persistTabs();
    this.notify();
    return tab;
  }

  partitionFor(tab) {
    return tab.incognito ? 'jb-incognito' : SPACE_PARTITION[tab.space];
  }

  ensureView(tab) {
    if (!tab.view) {
      const view = new WebContentsView({
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          preload: path.join(__dirname, 'userscripts', 'gm-preload.js'),
          partition: this.partitionFor(tab),
          autoplayPolicy: 'no-user-gesture-required',
        },
      });
      tab.view = view;
      // 先铺底布再导航：新文档第一帧到来之前，这块区域不会露出默认白底
      view.setBackgroundColor(this.viewBackground());
      const wc = view.webContents;
      this.attachWebContents(tab, wc);
      this.applySettingsToWebContents(wc);
      this.applyJsSetting(tab);
      // 只有当前标签才挂进窗口；后台标签等 activate 时再挂，避免一块没布局过的视图盖在页面上
      if (tab.id === this.activeId && this.win && !this.win.isDestroyed()) {
        // 先把尺寸摆好再挂：0×0 挂进去会被当成看不见的页面（见 layoutOne）
        this.layoutOne(tab);
        this.win.contentView.addChildView(view);
      }
    }
    return tab.view;
  }

  /**
   * 统一的网页加载入口。强制深色必须在文档创建前就位，所以顺序不能反：
   * 先预热（about:blank → attach 调试器 → 开原生覆盖），再落「关脚本」命令，最后才导航。
   * 在 did-start-loading 才 attach 实测要 427ms，命令落不到新文档上，那一页会整页发白。
   */
  async loadWeb(tab, url) {
    const wc = this.tabWebContents(tab.id);
    if (!wc || !/^(https?|file):/i.test(String(url))) return;
    if (this.dark.active) await this.dark.prime(wc);
    if (wc.isDestroyed()) return;
    await this.dark.beforeNavigate(wc, url);
    if (wc.isDestroyed()) return;
    const gate = this.applyJsSetting(tab);
    // 这时渲染进程刚起来，命令的 ack 回不来（实测 3s 超时），导航最多陪它等 1.2s
    if (gate) await Promise.race([gate, sleep(1200)]);
    if (wc.isDestroyed()) return;
    wc.loadURL(url).catch(() => {});
  }

  /**
   * 「启用 JavaScript」落地：Chromium 没有会话级开关，只能给标签挂 CDP。
   * 命令是 Emulation.setScriptExecutionDisabled，本机 Chrome 130 的字段名叫 value
   * （传旧文档里的 scriptExecutionDisabled 会被协议校验拒掉，而 wc.debugger 不透出 data 字段）。
   * 代价：占用调试器 → 该标签开不了 DevTools；重新开启 = detach，覆盖立即失效。
   */
  applyJsSetting(tab) {
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed()) return null;
    if (this.store.settings.data.javaScriptEnabled !== false) {
      // 调试器也可能被「原生深色覆盖」占着，那边还要用就不能摘
      if (wc.debugger.isAttached() && !this.dark.keepAttached(wc)) {
        try { wc.debugger.detach(); } catch (_) { /* noop */ }
      }
      return null;
    }
    const t0 = Date.now();
    try {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      // 每次导航都重发一遍：首次 attach 时渲染进程可能还没起来，命令会丢
      return wc.debugger.sendCommand('Emulation.setScriptExecutionDisabled', { value: true })
        .then(() => console.log(`[tabs] 关脚本已生效（标签 ${tab.id}，+${Date.now() - t0}ms）`))
        .catch((e) => console.warn(`[tabs] 关脚本命令失败（标签 ${tab.id}）:`, e.message));
    } catch (e) {
      console.warn(`[tabs] 关闭脚本失败（标签 ${tab.id}）:`, e.message);
      return null;
    }
  }

  applyJsSettingEverywhere() {
    for (const t of this.tabs) this.applyJsSetting(t);
  }

  /**
   * 主题 / 强制深色设置变了：重算每个标签的原生覆盖，再决定调试器要不要摘。
   * 必须等 refresh 落完再动调试器：切回浅色时要先把 override 关掉，
   * 先 detach 的话那条命令发不出去，页面会一直停在深色。
   */
  async applyThemeToTabs() {
    for (const t of this.tabs) {
      const wc = t.view?.webContents;
      if (!wc || wc.isDestroyed()) continue;
      try { await this.dark.refresh(wc); } catch (_) { /* 单个标签失败不拖累其余 */ }
      if (wc.isDestroyed()) continue;
      this.applyJsSetting(t);
    }
  }

  attachWebContents(tab, wc) {
    wc.on('did-start-loading', () => { tab.loading = true; this.notify(); });
    // 站内点链接换站时也要在文档创建前把原生覆盖摆好：已知回退站（B 站）要关掉原生，
    // 免得它和 preload 插的反相样式叠在一起闪一下
    wc.on('did-start-navigation', (_, url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace || !/^https?:/i.test(url)) return;
      this.dark.beforeNavigate(wc, url).catch(() => {});
    });
    wc.on('did-stop-loading', () => {
      tab.loading = false;
      this.setTabUrl(tab, wc.getURL() || tab.url);
      // 页面停下才截得到完整的首屏：截一帧看原生算法有没有把这个站压黑
      this.dark.evaluate(wc, { measure: tab.id === this.activeId }).catch(() => {});
      this.persistTabs();
      this.notify();
      // 页面停下后扫一次 DOM：MSE 播放器（B 站那类）的清单要等首帧请求才出现在网络上，
      // 所以这一次可能只拿到一部分，剩下的由 onHeadersReceived 补
      if (this.media?.enabled) this.media.scan(tab).then(() => this.media.pushActive(tab)).catch(() => {});
    });
    wc.on('did-navigate', (_, url) => {
      this.setTabUrl(tab, url);
      if (!tab.incognito && /^https?:/i.test(url)) {
        this.store.recordVisit(url, wc.getTitle?.() || url, tab.favicon, tab.space);
      }
      this.media?.reset(tab, url);
      this.notify();
    });
    wc.on('did-navigate-in-page', (_, url, isMainFrame) => {
      if (isMainFrame) {
        this.setTabUrl(tab, url);
        this.dark.evaluate(wc).catch(() => {});
        this.notify();
      }
    });
    wc.on('page-title-updated', (_, title) => {
      tab.title = title;
      if (!tab.incognito && /^https?:/i.test(tab.url)) {
        this.store.updateHistoryMeta(tab.url, { title }, tab.space);
      }
      this.notify();
    });
    wc.on('page-favicon-updated', (_, icons) => {
      tab.favicon = icons?.length ? icons[icons.length - 1] : null;
      if (!tab.incognito && /^https?:/i.test(tab.url)) {
        this.store.updateHistoryMeta(tab.url, { faviconUrl: tab.favicon }, tab.space);
      }
      this.notify();
    });
    wc.on('did-fail-load', (_, code, desc, url, isMainFrame) => {
      if (isMainFrame && code !== -3 && /^https?:/i.test(url)) this.showErrorPage(tab, url, code, desc);
    });
    wc.on('dom-ready', () => {
      this.adblock.injectCosmetic(wc);
      this.dark.evaluate(wc).catch(() => {});
    });
    // DevTools 开着时调试器让给了它（页面暂时回到浅色），关掉后把原生覆盖接回来
    wc.on('devtools-closed', () => this.dark.resume(wc));
    wc.on('enter-html-full-screen', () => this.emit('fullscreen', true));
    wc.on('leave-html-full-screen', () => this.emit('fullscreen', false));
    wc.on('found-in-page', (_, result) => this.emit('find-result', result));
    wc.on('cursor-changed', () => { /* noop */ });
    wc.setWindowOpenHandler(({ url: newUrl, disposition }) => {
      if (/^https?:/i.test(newUrl) || newUrl.startsWith('file:')) {
        this.createTab({
          url: newUrl,
          background: disposition === 'background-tab',
          incognito: tab.incognito,
          space: tab.space,
        });
      }
      return { action: 'deny' };
    });
    wc.on('context-menu', (_, params) => this.showContextMenu(tab, params));
    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && this.handleShortcut(input)) event.preventDefault();
    });
    wc.on('audio-state-changed', () => { tab.audible = wc.isCurrentlyAudible(); this.notify(); });
    // Ctrl+滚轮 / 触控板捏合：Chromium 只发「想缩放」的请求，真正改倍率得我们接住
    wc.on('zoom-changed', (_, direction) => {
      if (wc.isDestroyed()) return;
      this.zoomBy(tab.id, direction === 'in' ? 1.1 : 1 / 1.1);
    });
    wc.on('unresponsive', () => {
      console.warn(`[tabs] 标签 ${tab.id} 无响应（页面脚本把自己绕死了）: ${tab.url}`);
      safeSend(this.win, 'chrome:command', 'page-unresponsive');
    });
    wc.on('render-process-gone', (_, details) => {
      if (details.reason === 'clean-exit') return;
      // 进程没了但视图还在：把原因写清楚，用户才知道是「网页把自己搞崩了」而不是「浏览器坏了」
      console.error(`[tabs] 标签 ${tab.id} 页面进程退出 reason=${details.reason} exitCode=${details.exitCode} url=${tab.url}`);
      this.showErrorPage(tab, tab.url, -1, `页面进程异常退出（${details.reason}），可以点「重新加载」再试`);
    });
  }

  /**
   * 标签地址的唯一落笔处。
   * 错误页是一张 data: 文档，它不该冒充用户要看的那个地址 —— 地址栏、待恢复标签、
   * 历史都继续记原本那一条，重启恢复出来的才是网页而不是这张错误页。
   */
  setTabUrl(tab, url) {
    if (!url) return;
    // 深色预热会先走一趟 about:blank，那不是用户要看的地址，别让它顶掉标签地址
    if (url === 'about:blank') return;
    if (tab.errorUrl && url.startsWith('data:')) return;
    tab.errorUrl = null;
    tab.url = url;
  }

  showErrorPage(tab, url, code, desc) {
    const wc = this.tabWebContents(tab.id);
    if (!wc) return; // 视图正在销毁时进程死了就别再往它身上推页面
    // 这一页已经挂着错误页了就不再灌一次：崩掉之后 Chromium 自己还会重试两趟，
    // 我们再叠一次 loadURL 就成了「崩 → 灌错误页 → 又崩」的循环（实测一个标签连崩 5 次）
    if (tab.errorUrl === url) return;
    // 记住「原本要去的地址」：这张错误页是 data: 文档，重新加载要靠它才知道该回哪儿
    tab.errorUrl = url;
    const html = `<!doctype html><meta charset="utf-8"><body><div><div class="i">🌐</div><h2>无法访问此页面</h2><p class="u">${escapeHtml(url)}</p><p class="e">错误码 ${code}：${escapeHtml(desc || '')}</p><p><a href="${escapeHtml(url)}">重新加载</a></p></div><style>`
      + 'body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f6f7f9;color:#1f2329;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}'
      + 'div{text-align:center;max-width:440px}.i{font-size:52px}h2{margin:8px 0}.u{color:#646a73;word-break:break-all}.e{color:#98a1b3;font-size:13px}'
      + 'a{color:#3370ff;text-decoration:none;font-size:15px}'
      + '@media (prefers-color-scheme:dark){body{background:#1b1d21;color:#e8eaed}.u{color:#a6adb8}a{color:#5c8dff}}</style></body>';
    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  }

  /** 当前空间可见的标签（无痕标签跟着它所属的空间显示） */
  visibleTabs() {
    return this.tabs.filter((t) => t.space === this.space);
  }

  closeTab(id) {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const tab = this.tabs[idx];
    this.media?.dropTab(id);
    if (tab.view) {
      // 关标签与退出会撞上同一个窗口：视图可能已经先没了，close/removeChildView 都只能对活着的对象做
      try {
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
      } catch (e) {
        reportError(`closeTab-view-${id}`, e);
      }
      try {
        if (!this.win.isDestroyed()) this.win.contentView.removeChildView(tab.view);
      } catch (e) {
        reportError(`closeTab-detach-${id}`, e);
      }
    }
    this.tabs.splice(idx, 1);
    if (this.activeId === id) {
      const rest = this.visibleTabs();
      const next = rest[Math.min(idx, rest.length - 1)] || rest[rest.length - 1];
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
    // 跨空间一律不走这里：空间变更只认 setSpace，而 IPC 里的 space:switch 进独立空间前必过验证
    if (tab.space !== this.space) return;
    if (!this.win || this.win.isDestroyed()) return; // 窗口没了还挂视图只会抛「Object has been destroyed」
    this.activeId = id;
    for (const t of this.tabs) {
      if (t.view) {
        // 摘掉之前先把可见位落下去，否则后台标签在 Chromium 那边还挂着「可见」
        try { t.view.setVisible(false); } catch (_) { /* 视图可能已经先没了 */ }
        this.win.contentView.removeChildView(t.view);
      }
    }
    if (tab.view) {
      this.layoutOne(tab); // 先摆尺寸与可见位，再挂进窗口（0×0 挂进去会被当成看不见的页面）
      this.win.contentView.addChildView(tab.view);
      if (!tab.view.webContents.isDestroyed()) {
        tab.view.webContents.focus();
        // 后台标签加载时截不到帧；切到前台补判定，顺便把预热失败的标签补压黑
        this.dark.refresh(tab.view.webContents).catch(() => {});
      }
    }
    this.media?.pushActive(tab);
    this.persistTabs();
    this.notify();
  }

  /**
   * 切换空间：两个空间二选一，离开的那一边整批销毁（连带页面进程一起关）。
   * 只把视图从窗口摘掉是不够的 —— 隐藏的 WebContentsView 还在跑，后台视频会接着出声。
   * 目标空间没有标签时给它开一个主页；冷启动留下的待恢复队列照旧在进来时建出来。
   */
  setSpace(space) {
    const next = normalizeSpace(space);
    if (next === this.space) return this.space;
    this.destroySpaceTabs(this.space);
    this.space = next;
    this.takePendingRestore(next);
    const tabs = this.visibleTabs();
    if (tabs.length) this.activate(tabs[tabs.length - 1].id);
    else this.createTab({ url: HOME_URL });
    return this.space;
  }

  /**
   * 销毁某个空间的全部标签（含无痕）。只做销毁，不补替代标签 —— 下一步由 setSpace 决定。
   * 关视图的顺序与 closeTab 一致：先撤嗅探记账，再关 webContents，最后从数组里摘掉。
   */
  destroySpaceTabs(space) {
    const doomed = this.tabs.filter((t) => t.space === space);
    if (!doomed.length) return 0;
    for (const tab of doomed) {
      this.media?.dropTab(tab.id);
      if (tab.view) {
        try {
          if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
        } catch (e) {
          reportError(`space-close-${tab.id}`, e);
        }
        try {
          if (this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(tab.view);
        } catch (e) {
          reportError(`space-detach-${tab.id}`, e);
        }
      }
    }
    const ids = new Set(doomed.map((t) => t.id));
    this.tabs = this.tabs.filter((t) => !ids.has(t.id));
    if (ids.has(this.activeId)) this.activeId = null;
    this.pendingRestore[space] = [];
    this.persistTabs();
    console.log(`[tabs] 切出${SPACE_LABELS[space]}：销毁 ${doomed.length} 个标签`);
    return doomed.length;
  }

  /** 把上次属于这个空间、还没建出来的标签建出来（只有验证进来后才会有这一刻） */
  takePendingRestore(space) {
    const list = this.pendingRestore[space] || [];
    this.pendingRestore[space] = [];
    for (const { url } of list) this.createTab({ url, background: true, space });
    if (list.length) this.persistTabs();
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
    if (target.startsWith(INTERNAL_PREFIX)) {
      // 切到内部页：隐藏 web 视图
      if (tab.view) this.win.contentView.removeChildView(tab.view);
      tab.view?.webContents?.stop();
      tab.title = internalTitle(target);
      tab.favicon = null;
      tab.url = target;
      this.notify();
      return;
    }
    if (/^https?:/i.test(target) || target.startsWith('file:')) {
      tab.url = target;
      this.ensureView(tab);
      if (tab.view) {
        this.win.contentView.addChildView(tab.view);
        this.layoutOne(tab);
        this.loadWeb(tab, target).catch(() => {});
        tab.view.webContents.focus();
      }
      this.notify();
      return;
    }
    // 其余 scheme（mailto:/tel:/magnet:…）交给系统，不把标签地址改成浏览器根本不会加载的东西；
    // javascript:/blob:/data: 直接丢掉 —— 递给 ShellExecute 等于把页面里的话当命令执行
    if (/^(mailto|tel|sms|callto|ftp|magnet|geo|irc|ircs|skype|whatsapp):/i.test(target)) {
      require('electron').shell.openExternal(target).catch(() => {});
    } else {
      console.warn('[tabs] 不认识的地址，已忽略:', target.slice(0, 120));
    }
    this.notify();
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
  reload(id) {
    const tab = this.tabs.find((t) => t.id === id);
    const wc = this.tabWebContents(id);
    if (!wc) return;
    // 错误页是一张 data: 文档，对它 reload() 只是把这张页面再刷一遍 —— 用户连着按「重新加载」
    // 看着就是没反应。所以只要还记着原本要去的地址，这一步就改成真的回那个地址。
    if (tab?.errorUrl) { this.recoverFromError(tab); return; }
    wc.reload();
  }

  /**
   * 从错误页回原地址。
   * 网页进程崩掉之后 Chromium 自己还会把那一页重试两趟（实测崩后 +1.1 秒、+2.4 秒各再报一次进程退出），
   * 抢在这段收尾里发 loadURL 会被顶掉（实测 ERR_FAILED(-2) / ERR_ABORTED(-3)），那一页就永远回不来。
   * 所以发完要认账：没真提交就退一步再来，最多三趟；三趟都不成把现场留在错误页上并写进日志。
   * tab.errorUrl 不在这里清 —— 地址真的提交时由 setTabUrl 清掉，中途失败得留给下一趟重试。
   */
  async recoverFromError(tab) {
    const target = tab.errorUrl;
    if (!target) return;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const wc = this.tabWebContents(tab.id);
      if (!wc) return; // 标签已经关了就别再动
      try { wc.stop(); } catch (e) { reportError(`stop-before-recover-${tab.id}`, e); }
      console.log(`[tabs] 标签 ${tab.id} 从错误页重走原地址（第 ${attempt} 趟）：${target}`);
      const ok = await wc.loadURL(target)
        .then(() => true)
        .catch((e) => { console.warn(`[tabs] 标签 ${tab.id} 第 ${attempt} 趟没走通：${e.message}`); return false; });
      if (ok) return;
      if (attempt < 3) await sleep(attempt === 1 ? 1200 : 2400);
    }
    console.error(`[tabs] 标签 ${tab.id} 重走原地址三趟都没成，停在错误页上：${target}`);
  }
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

  async toggleDevTools(id) {
    const wc = this.tabWebContents(id);
    if (!wc) return;
    if (wc.debugger.isAttached()) {
      // 关脚本也占着调试器，那一份让不出来
      if (this.store.settings.data.javaScriptEnabled === false) return this.emit('command', 'devtools-blocked');
      // 原生深色占着调试器：先关覆盖、让出来；关掉 DevTools 后由 devtools-closed 里的 resume 接回去
      await this.dark.suspend(wc);
    }
    wc.toggleDevTools();
  }

  find(id, text, forward = true) {
    const wc = this.tabWebContents(id);
    if (wc && text) wc.findInPage(text, { forward, findNext: true });
  }

  stopFind(id) {
    const wc = this.tabWebContents(id);
    if (wc) wc.stopFindInPage('clearSelection');
  }

  /** 返回值是「到底填进去没有」：没有密码框、或该标签关了 JavaScript（executeJavaScript 跑不动）都是 false，UI 照着说 */
  fillPassword(id, entry) {
    const wc = this.tabWebContents(id);
    if (!wc) return Promise.resolve(false);
    return wc.executeJavaScript(`(() => {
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
    })()`).catch(() => false);
  }

  tabWebContents(id) {
    const wc = this.tabs.find((t) => t.id === id)?.view?.webContents || null;
    return wc && !wc.isDestroyed() ? wc : null;
  }

  /** 关标签与退出时视图正在销毁，读导航历史要挡住「对象已销毁」，否则主进程在事件回调里抛异常 */
  canNavigate(tab, dir) {
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed()) return false;
    try {
      return dir === 'back' ? wc.navigationHistory.canGoBack() : wc.navigationHistory.canGoForward();
    } catch (_) {
      return false;
    }
  }

  /** 由 webContents 的 id 反查标签（GM 桥用它确定调用方属于哪个空间 / 是否无痕） */
  tabForWebContents(wcId) {
    return this.tabs.find((t) => t.view?.webContents?.id === wcId) || null;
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
    if (ctrl && !shift && key === 'w') { this.closeTab(t.id); return true; }
    if (ctrl && !shift && key === 'r') { this.reload(t.id); return true; }
    if (ctrl && !shift && key === 'l') { this.sendCommand('focus-address'); return true; }
    if (ctrl && !shift && key === 'h') { this.sendCommand('history'); return true; }
    if (ctrl && !shift && key === 'j') { this.sendCommand('downloads'); return true; }
    if (ctrl && shift && key === 'o') { this.sendCommand('bookmarks'); return true; }
    if (key === 'f5') { this.reload(t.id); return true; }
    if (ctrl && !shift && key === 'f') { this.sendCommand('find'); return true; }
    if (ctrl && !shift && key === 'd') { this.emit('command', 'bookmark'); return true; }
    if (ctrl && (key === '=' || key === '+')) { this.zoomBy(t.id, 1.1); return true; }
    if (ctrl && (key === '-' || key === '_')) { this.zoomBy(t.id, 1 / 1.1); return true; }
    if (ctrl && key === '0') { this.setZoom(t.id, 1); return true; }
    if (ctrl && !shift && key === 'tab') { this.cycleTab(1); return true; }
    if (ctrl && shift && key === 'tab') { this.cycleTab(-1); return true; }
    if (ctrl && key === 'pagedown') { this.cycleTab(1); return true; }
    if (ctrl && key === 'pageup') { this.cycleTab(-1); return true; }
    if (ctrl && !shift && /^[1-9]$/.test(key)) { this.jumpToTab(Number(key)); return true; }
    if (input.alt && key === 'arrowleft') { this.goBack(t.id); return true; }
    if (input.alt && key === 'arrowright') { this.goForward(t.id); return true; }
    if (key === 'f11') { this.win.setFullScreen(!this.win.isFullScreen()); return true; }
    return false;
  }

  /**
   * 把快捷键转给 chrome 界面。先把焦点交还给顶栏所在的 webContents ——
   * 否则焦点还留在网页视图里，地址栏/查找框虽然「激活」了却收不到键盘。
   */
  sendCommand(cmd) {
    try { this.win.webContents.focus(); } catch (_) { /* 窗口正在关 */ }
    this.emit('command', cmd);
  }

  /** Ctrl+1..8 定位第 n 个标签，Ctrl+9 去最后一个（和 Chrome 一致） */
  jumpToTab(n) {
    const tabs = this.visibleTabs();
    const tab = n === 9 ? tabs[tabs.length - 1] : tabs[n - 1];
    if (tab) this.activate(tab.id);
  }

  zoomBy(id, factor) {
    this.setZoom(id, (this.tabWebContents(id)?.getZoomFactor() || 1) * factor);
  }

  cycleTab(delta) {
    const tabs = this.visibleTabs();
    if (tabs.length < 2) return;
    const idx = tabs.findIndex((t) => t.id === this.activeId);
    this.activate(tabs[(idx + delta + tabs.length) % tabs.length].id);
  }

  /** ===== 右键菜单 ===== */

  showContextMenu(tab, params) {
    const menu = new Menu();
    const add = (label, click, enabled = true) => menu.append(new MenuItem({ label, click, enabled }));

    if (params.linkURL) {
      add('新标签页打开链接', () => this.createTab({ url: params.linkURL, background: true, incognito: tab.incognito, space: tab.space }));
      add('复制链接地址', () => require('electron').clipboard.writeText(params.linkURL));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    if (params.srcURL && params.mediaType === 'image') {
      add('复制图片', () => tab.view?.webContents.copyImageAt(params.x, params.y));
      add('复制图片地址', () => require('electron').clipboard.writeText(params.srcURL));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    if (params.srcURL && (params.mediaType === 'video' || params.mediaType === 'audio')) {
      // blob: 是页面内播放器的临时对象，复制出去也播不了，所以这里只给能拿到手的地址
      if (/^https?:/i.test(params.srcURL)) {
        add('复制视频地址', () => require('electron').clipboard.writeText(params.srcURL));
        add('下载视频', () => this.downloadFromTab(tab, params.srcURL));
        menu.append(new MenuItem({ type: 'separator' }));
      }
    }
    if (params.isEditable && params.misspelledWord === '' && params.inputFieldType !== 'none') {
      // 密码填充：本站点已存密码时提供入口
      const host = safeHost(tab.url);
      const saved = host ? this.store.findPasswordsByOrigin(host, tab.space) : [];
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
      add('在新标签页搜索', () => this.createTab({ url: this.searchUrl(params.selectionText), incognito: tab.incognito, space: tab.space }));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    add('后退', () => this.goBack(tab.id), this.canNavigate(tab, 'back'));
    add('前进', () => this.goForward(tab.id), this.canNavigate(tab, 'forward'));
    add('重新加载', () => this.reload(tab.id));
    menu.append(new MenuItem({ type: 'separator' }));
    const wc = this.tabWebContents(tab.id);
    // 关脚本时调试器让不出来，这条只能没有
    if (wc && this.store.settings.data.javaScriptEnabled !== false) {
      add('检查元素', async () => {
        if (wc.debugger.isAttached() && !(await this.dark.suspend(wc))) return;
        wc.inspectElement(params.x, params.y);
      });
    }
    menu.popup({ window: this.win });
  }

  /**
   * 用发起标签自己的会话下载（带上 Cookie 与 Referer，鉴权流的视频才拿得到）。
   * 视图不在了就返回 false —— 宁可不下载，也不要用另一个空间的会话去下（会串身份）。
   */
  downloadFromTab(tab, url) {
    const wc = this.tabWebContents(tab?.id);
    if (!wc || !/^https?:/i.test(String(url))) return false;
    try {
      wc.downloadURL(String(url));
      return true;
    } catch (_) {
      return false;
    }
  }

  /** ===== 设置应用 / 布局 ===== */

  applySettingsToWebContents(wc) {
    const d = this.store.settings.data;
    wc.setZoomFactor(Math.min(3, Math.max(0.25, (d.textZoom || 100) / 100)));
  }

  layoutOne(tab) {
    if (!tab.view || !this.win || this.win.isDestroyed()) return;
    if (tab.view.webContents.isDestroyed()) return;
    const [w, h] = this.win.getContentSize();
    const visible = tab.id === this.activeId && !tab.url.startsWith(INTERNAL_PREFIX);
    if (!visible) { tab.view.setVisible(false); return; }
    // 尺寸与可见位都在这一处一起落：Electron 的视图可见性按「挂进窗口那一刻的 bounds」算，
    // 0×0 的视图挂进去就被 Chromium 当成看不见的页面，前台标签从此按后台节流
    // （本机实测：rAF 从界面页的 102 次/秒掉到 0 次/秒，要等一次最小化→恢复才纠正）
    tab.view.setBounds({ x: 0, y: this.chromeHeight, width: w, height: Math.max(0, h - this.chromeHeight) });
    tab.view.setVisible(true);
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
    const tabCountBySpace = { [SPACE_MAIN]: 0, [SPACE_PRIVATE]: 0 };
    for (const t of this.tabs) if (!t.incognito) tabCountBySpace[t.space] += 1;
    // 待恢复的也算进去：徽标上「独立空间还有 N 个标签」要说得出没加载的那批
    for (const [space, list] of Object.entries(this.pendingRestore)) tabCountBySpace[space] += list.length;
    const state = {
      space: this.space,
      spaceLabel: SPACE_LABELS[this.space],
      tabCountBySpace,
      activeId: this.activeId,
      tabs: this.visibleTabs().map((t) => ({
        id: t.id,
        url: t.url,
        title: t.title,
        favicon: t.favicon,
        loading: t.loading,
        incognito: t.incognito,
        space: t.space,
        muted: !!t.muted,
        audible: !!t.audible,
        canBack: this.canNavigate(t, 'back'),
        canForward: this.canNavigate(t, 'forward'),
      })),
    };
    this.emit('state', state);
    safeSend(this.win, 'tabs:state', state);
    this.emit('active-changed', this.active);
  }

  persistTabs() {
    if (!this.tabsFile) return;
    const list = this.tabs
      .filter((t) => !t.incognito && /^https?:/i.test(t.url))
      .map((t) => ({ url: t.url, title: t.title, space: t.space }));
    // 待恢复的那批不在 tabs 里，不带上就会被这次写入抹掉
    for (const pending of Object.values(this.pendingRestore)) list.push(...pending);
    const { JsonStore } = require('./store');
    if (!this._tabsStore) this._tabsStore = new JsonStore(this.tabsFile, { items: [] });
    this._tabsStore.data.items = list;
    this._tabsStore.saveSoon();
  }

  flushTabs() {
    this._tabsStore?.saveNow();
  }

  restoreTabs(entries) {
    const items = entries.map((e) => (typeof e === 'string' ? { url: e } : e));
    for (const { url, title, space } of items.slice(0, 20)) {
      const s = normalizeSpace(space);
      // 当前空间（冷启动即主空间）的标签立刻建；其他空间的先记着，验证进入时才加载
      if (s === this.space) this.createTab({ url, background: true, incognito: false, space: s });
      else this.pendingRestore[s].push({ url, title: title || url, space: s });
    }
    if (!this.visibleTabs().length) this.createTab({ url: HOME_URL });
    else if (!this.visibleTabs().some((t) => t.id === this.activeId)) this.activate(this.visibleTabs()[0].id);
  }

  destroy() {
    // 退出时视图可能已经被窗口销毁带走，逐个包一层：一个没关掉不能拖累后面那些
    for (const t of this.tabs) {
      this.media?.dropTab(t.id);
      try {
        if (t.view && !t.view.webContents.isDestroyed()) t.view.webContents.close();
      } catch (e) {
        reportError(`destroy-tab-${t.id}`, e);
      }
      try {
        if (t.view && this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(t.view);
      } catch (e) {
        reportError(`detach-tab-${t.id}`, e);
      }
    }
    this.tabs = [];
    this.activeId = null;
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
    import: '从其他浏览器导入', videos: '页面视频',
  };
  return titles[name] || name;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

module.exports = { TabManager, HOME_URL, INTERNAL_PREFIX };
