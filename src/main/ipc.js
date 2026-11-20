'use strict';
/**
 * IPC 总线 — renderer(chrome UI) ↔ 主进程。
 * 同步页 / 设置页 / 数据管理页的全部操作都走这里。
 * 数据类通道默认按「当前空间」读写，空间由标签条上的切换器决定。
 */

const path = require('path');
const { ipcMain, dialog, clipboard, nativeTheme, shell, Menu } = require('electron');
const { parseMetadata } = require('./userscripts/engine');
const browserdata = require('./importers/browserdata');
const { SPACE_LABELS, SPACE_PRIVATE, normalizeSpace } = require('./store');
const { safeSend, reportError, getLogPath } = require('./diag');

function registerIpc(ctx) {
  const { win, store, tabManager, sync, adblock, downloads, userscripts, secureStore, dark, spaceLock, media } = ctx;

  const active = () => tabManager.active;
  const activeWeb = () => (active()?.view ? active().view.webContents : null);
  /** 当前空间：历史/书签/密码/标签都按它分库 */
  const space = () => tabManager.space;
  /** 往界面推东西只走这一句：窗口正在销毁时裸 send 会抛，而抛出点在事件回调里最难查 */
  const push = (channel, payload) => safeSend(win, channel, payload);

  /** ===== 应用 / 标签 ===== */

  ipcMain.handle('app:info', () => ({
    version: require('../../package.json').version,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    deviceName: sync.deviceName(),
    platform: process.platform,
    logPath: getLogPath() || '',
  }));

  /** 打开主进程日志：出错了要能自己把过程看出来，不该只让用户复述现象 */
  ipcMain.handle('app:openLog', () => {
    const p = getLogPath();
    if (!p) return { ok: false, error: '日志文件没能建出来（磁盘或权限问题）' };
    try {
      require('electron').shell.openPath(p);
      return { ok: true, path: p };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('app:openExternal', (_, url) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });

  ipcMain.handle('chrome:layout', (_, { height }) => tabManager.setChromeHeight(Math.round(height)));

  /**
   * 把键盘焦点从网页视图要回界面层。WebContentsView 和 chrome 是两套键盘焦点：
   * 鼠标点顶栏只会改 DOM 焦点，键盘焦点可能还在网页里——地址栏看着已激活、打的字却全进网页
   * （最大化后实测必现：activeElement 是 #address，SendKeys 打的字符一个都没进去）。
   */
  ipcMain.handle('chrome:focus', () => {
    try { if (win && !win.isDestroyed()) win.webContents.focus(); } catch (_) { /* 窗口正在关 */ }
    return null;
  });

  /**
   * 顶栏 ⋮ 菜单：必须走原生菜单。
   * 网页标签是 WebContentsView（原生子视图），永远画在 chrome 渲染层之上；DOM 面板只要伸进内容区
   * 就会被整张网页盖住，只剩顶边几个像素 —— 现象就是「点了 ⋮ 什么都不出来」。
   * 菜单项不在这里执行业务，只把命令发回渲染层，复用渲染层已有的空间验证 / 内部页跳转逻辑。
   */
  ipcMain.handle('menu:popup', (_, { menuLabel, menuHint, zoomPercent, x, y } = {}) => {
    if (!win || win.isDestroyed()) return null;
    const send = (cmd) => push('chrome:menu', cmd);
    const spaceLabel = menuHint ? `${menuLabel}（${menuHint}）` : menuLabel;
    const template = [
      { label: '新建标签页', accelerator: 'CmdOrCtrl+T', click: () => send('newtab') },
      { label: '新建无痕标签页', accelerator: 'CmdOrCtrl+Shift+T', click: () => send('incognito') },
      { label: spaceLabel || '🔒 进入独立空间', click: () => send('space') },
      { type: 'separator' },
      { label: '书签', click: () => send('bookmarks') },
      { label: '历史记录', click: () => send('history') },
      { label: '下载内容', click: () => send('downloads') },
      { label: '密码管理', click: () => send('passwords') },
      { label: '从其他浏览器导入', click: () => send('import') },
      { label: '脚本管理', click: () => send('scripts') },
      { label: '局域网同步', click: () => send('sync') },
      { label: '设置', click: () => send('settings') },
      { type: 'separator' },
      {
        label: '缩放',
        submenu: [
          { label: `放大（当前 ${Number.isFinite(zoomPercent) ? zoomPercent : 100}%）`, click: () => send('zoomIn') },
          { label: '缩小', click: () => send('zoomOut') },
          { label: '重置为 100%', click: () => send('zoomReset') },
        ],
      },
      { type: 'separator' },
      { label: '关于 JustBrowse', click: () => send('about') },
      { label: '退出', accelerator: 'Alt+F4', click: () => send('quit') },
    ];
    // 定在 ⋮ 按钮下方弹，别跟着系统鼠标当前位置跑
    const at = { window: win };
    if (Number.isFinite(x) && Number.isFinite(y)) { at.x = Math.round(x); at.y = Math.round(y); }
    console.log(`[menu] 弹原生菜单 at=${at.x ?? 'cursor'},${at.y ?? 'cursor'}`);
    Menu.buildFromTemplate(template).popup({ ...at, callback: () => console.log('[menu] 原生菜单已关闭') });
    return null;
  });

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

  ipcMain.handle('tabs:action', (_, { cmd, id, ...rest }) => {
    const tabId = id ?? tabManager.activeId;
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

  /** ===== 空间（主空间 / 独立空间，全局切换） ===== */

  ipcMain.handle('space:get', () => ({
    space: tabManager.space,
    label: SPACE_LABELS[tabManager.space],
  }));

  /** 锁的状态：界面据此决定弹「设置 PIN」还是「解锁」，以及要不要给 Hello 按钮 */
  ipcMain.handle('space:lockStatus', (_, { force } = {}) =>
    (force ? spaceLock.checkHello(true) : spaceLock.ensureHello())
      .then(() => spaceLock.status()));

  ipcMain.handle('space:setPin', (_, { pin, currentPin } = {}) => spaceLock.setPin(pin, currentPin));
  ipcMain.handle('space:removePin', (_, { pin } = {}) => spaceLock.removePin(pin));
  ipcMain.handle('space:setHello', (_, { enabled }) => { spaceLock.setHelloEnabled(enabled); return spaceLock.status(); });

  /**
   * 切空间：进独立空间必须先过验证（Windows Hello 或应用内 PIN，同 Android 的次序）。
   * 切回主空间不验证；已经在独立空间里再点一次也只是停留，不重复要口令。
   */
  ipcMain.handle('space:switch', async (_, { target, pin, viaHello } = {}) => {
    const next = normalizeSpace(target);
    if (next === SPACE_PRIVATE && tabManager.space !== SPACE_PRIVATE) {
      const r = await spaceLock.unlock({ pin, viaHello });
      if (!r.ok) {
        return {
          space: tabManager.space,
          label: SPACE_LABELS[tabManager.space],
          denied: true,
          error: r.error,
          needPin: !!r.needPin,
          needSetup: !!r.needSetup,
          helloFailed: !!r.helloFailed,
          mode: spaceLock.status().mode,
        };
      }
    }
    tabManager.setSpace(next);
    return { space: tabManager.space, label: SPACE_LABELS[tabManager.space], mode: spaceLock.status().mode };
  });

  /** ===== 书签 ===== */

  ipcMain.handle('bookmarks:list', () => store.listBookmarks(space()));
  ipcMain.handle('bookmarks:add', (_, { url, title, folder }) => {
    const bm = store.saveBookmark({ url, title: title || url, folder: folder || null }, space());
    return bm;
  });
  ipcMain.handle('bookmarks:remove', (_, { id, url }) => {
    if (id) store.deleteBookmark(id, space());
    else if (url) {
      const bm = store.listBookmarks(space()).find((x) => x.url === url);
      if (bm) store.deleteBookmark(bm.id, space());
    }
    return null;
  });

  /** ===== 历史 ===== */

  ipcMain.handle('history:list', (_, { limit } = {}) => store.listHistory(limit || 500, space()));
  ipcMain.handle('history:remove', (_, id) => { store.deleteHistory(id, space()); return null; });
  ipcMain.handle('history:clear', (_, { before } = {}) => { store.clearHistory(before || 0, space()); return null; });

  /** ===== 密码 ===== */

  ipcMain.handle('passwords:list', () => store.listPasswords(space()).map((p) => ({ ...p, password: '' })));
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
    store.upsertPassword(rec, space());
    secureStore.save(store.listPasswords(space()), space());
    return { ...rec, password: '' };
  });
  ipcMain.handle('passwords:remove', (_, id) => {
    store.deletePassword(id, space());
    secureStore.save(store.listPasswords(space()), space());
    return null;
  });
  ipcMain.handle('passwords:reveal', (_, id) => {
    const p = store.listPasswords(space()).find((x) => x.id === id);
    return p?.password ?? null;
  });
  ipcMain.handle('passwords:fill', async (_, id) => {
    const p = store.listPasswords(space()).find((x) => x.id === id);
    const tab = active();
    if (!p || !tab) return false;
    return tabManager.fillPassword(tab.id, p);
  });

  /** ===== 从其他浏览器导入（读来源，只写当前空间） ===== */

  /** 扫本机 Chromium 系浏览器的档案。目标空间随当前空间走：在独立空间里导入，数据就落在独立空间 */
  ipcMain.handle('import:scan', () => {
    let profiles = [];
    try {
      profiles = browserdata.scanProfiles().map((p) => ({
        id: p.id,
        browser: p.browser,
        profile: p.profile,
        bookmarks: { count: p.bookmarks.count, folders: p.bookmarks.folders, ok: p.bookmarks.ok },
        history: { count: p.history.count, ok: p.history.ok },
        passwords: { count: p.passwords.count, appBound: p.passwords.appBound },
      }));
    } catch (e) {
      console.warn('[import] 扫描失败:', e.message);
    }
    return { profiles, space: space(), spaceLabel: SPACE_LABELS[space()] };
  });

  /**
   * 导一个档案的书签 + 历史。密码不在这条路上：
   * Chromium 系在 Windows 上的口令值是应用绑定加密（v20），密钥只有浏览器进程自己能解，
   * 第三方硬解属于绕锁，不在导入功能范围内 —— 要密码请从那边「导出密码」拿 CSV，走 import:passwordsFile。
   */
  ipcMain.handle('import:run', (_, { id, kinds = {} } = {}) => {
    const found = browserdata.scanProfiles().find((p) => p.id === id);
    if (!found) return { error: '没找到这个浏览器档案（可能已被卸载或改名）' };
    const data = browserdata.readProfile(found);
    const target = space();
    const out = { space: target, spaceLabel: SPACE_LABELS[target], id, browser: found.browser, profile: found.profile };
    if (kinds.bookmarks) out.bookmarks = store.importBookmarks(data.bookmarks.items, target);
    if (kinds.history) out.history = store.importHistory(data.history, target);
    out.passwords = {
      total: data.passwords.total,
      appBound: data.passwords.appBound,
      hint: '这些口令在浏览器那边是应用绑定加密的，只有它自己能解；要搬过来请在原浏览器「密码 → 导出密码」拿 CSV，再回到这里导入。',
    };
    return out;
  });

  /** 书签文件：任何浏览器导出的 Netscape HTML，或 Chromium 的 Bookmarks JSON */
  ipcMain.handle('import:bookmarksFile', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '导入书签文件',
      filters: [{ name: '书签（HTML / Bookmarks JSON）', extensions: ['html', 'htm', 'json'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const parsed = browserdata.readBookmarkFile(r.filePaths[0]);
    return { file: path.basename(r.filePaths[0]), result: store.importBookmarks(parsed.items, space()), folders: parsed.folders };
  });

  /** 密码 CSV（原浏览器「导出密码」那个文件），导入后立即重新加密落盘 */
  ipcMain.handle('import:passwordsFile', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '导入密码 CSV',
      filters: [{ name: '密码导出（CSV）', extensions: ['csv', 'txt'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const parsed = browserdata.parsePasswordsCsv(require('fs').readFileSync(r.filePaths[0], 'utf8'));
    if (parsed.error) return { error: parsed.error };
    const result = store.importPasswords(parsed.items, space());
    secureStore.save(store.listPasswords(space()), space());
    return { file: path.basename(r.filePaths[0]), result, skipped: parsed.skipped };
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

  ipcMain.handle('settings:get', () => ({
    ...store.settings.data,
    downloadDir: downloads.currentDir(),
    shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
  }));
  ipcMain.handle('settings:set', (_, { key, value }) => {
    const allowed = [
      'themeMode', 'darkThemeVariant', 'forceDarkPages', 'searchEngine', 'adBlockingEnabled',
      'javaScriptEnabled', 'loadImages', 'doNotTrack', 'textZoom', 'askDownloadLocation',
      'mediaSniffing', 'downloadPath',
    ];
    if (!allowed.includes(key)) return null;
    if (key === 'downloadPath' && typeof value !== 'string') return null;
    store.settings.update((d) => { d[key] = value; });

    if (key === 'themeMode') {
      nativeTheme.themeSource = { SYSTEM: 'system', LIGHT: 'light', DARK: 'dark' }[value] || 'system';
    }
    if (key === 'textZoom') {
      for (const t of tabManager.tabs) t.view?.webContents && tabManager.setZoom(t.id, value / 100);
    }
    if (key === 'javaScriptEnabled') {
      // 关：给每个标签挂 CDP；开：detach，覆盖立即失效
      tabManager.applyJsSettingEverywhere();
    }
    if (key === 'mediaSniffing') {
      // 关掉就把已经嗅到的清单清空，顶栏徽标跟着归零
      if (value === false) media.clearAll();
      push('sniff:state', sniffView());
    }
    if (key === 'forceDarkPages' || key === 'themeMode' || key === 'javaScriptEnabled') {
      // 网页侧深色重算（关就撤样式，开就重新判定），视图底布也跟着主题换；
      // 用户手动开回来时要允许重加（页面跳转不许重加，见 DarkMode.evaluate）
      for (const t of tabManager.tabs) if (t.view) dark.evaluate(t.view.webContents, { readd: true });
      tabManager.applyViewBackgrounds();
    }
    push('theme:changed', {
      mode: store.settings.data.themeMode,
      variant: store.settings.data.darkThemeVariant,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    });
    return null;
  });

  /** 网页 document-start 取强制深色配置（gm-preload 同步调用） */
  ipcMain.on('jb:early-dark', (event, payload) => {
    // sendSync 在等一个答复：这里抛了而不给 returnValue，页面那一侧的 document-start 就一直挂着
    try {
      event.returnValue = dark.earlyConfig(payload || {});
    } catch (e) {
      reportError('jb:early-dark', e);
      event.returnValue = { dark: false, topFrame: false, styleId: '', css: '' };
    }
  });

  /** ===== 同步（协议 v2 实时引擎） ===== */

  ipcMain.handle('sync:getState', () => ({ ...sync.state, syncLog: store.syncLog.data }));
  ipcMain.handle('sync:setAuto', (_, { enabled }) => { sync.setAuto(!!enabled); return null; });
  ipcMain.handle('sync:setSpace', (_, { space, enabled }) => { sync.setSpaceEnabled(String(space || ''), !!enabled); return null; });
  ipcMain.handle('sync:addPeer', (_, { host, port }) => sync.addPeer(String(host || ''), Number(port) || 0));
  ipcMain.handle('sync:setIgnored', (_, { deviceId, ignored }) => { sync.setIgnored(String(deviceId || ''), !!ignored); return null; });
  ipcMain.handle('sync:syncNow', () => sync.syncNow());

  /** ===== 视频嗅探 ===== */

  /** 嗅探页与顶栏徽标都读这一份：只给当前活动标签的清单 */
  const sniffView = () => {
    const tab = active();
    if (!tab) return { items: [], pageUrl: '', pageTitle: '', tabId: null };
    return { ...media.list(tab.id), tabId: tab.id };
  };
  ipcMain.handle('sniff:list', () => sniffView());
  ipcMain.handle('sniff:rescan', async () => {
    const tab = active();
    if (tab) await media.scan(tab);
    return sniffView();
  });
  ipcMain.handle('sniff:action', (_, { cmd, url, tabId } = {}) => {
    // 渲染层给了 tabId 就只认那一条：切空间会把另一边的标签整批销毁，此时手里的 id 已过期，
    // 不能悄悄退回「当前活动标签」去办 —— 那等于拿另一条标签的身份放行
    const tab = tabId == null ? active() : (tabManager.tabs.find((t) => t.id === tabId) || null);
    const target = String(url || '');
    // 清单是按标签存的，渲染层手里的 tabId 可能已经过期（用户在这期间切了空间）：
    // 跨空间的一律不办，否则等于绕着识别锁给独立空间的标签派生新标签
    if (tab && tab.space !== space()) return { ok: false, error: '这条标签不属于当前空间，先切回它所在的空间再用' };
    if (!/^https?:/i.test(target)) return { ok: false, error: '这个地址不是可取用的链接（页面内对象地址），复制/下载帮不上' };
    switch (cmd) {
      case 'play':
        if (!tab) return { ok: false, error: '原标签已关闭' };
        return { ok: !!tabManager.createTab({ url: target, space: tab.space, incognito: tab.incognito }) };
      case 'download': {
        const started = tabManager.downloadFromTab(tab, target);
        return started
          ? { ok: true }
          : { ok: false, error: '原标签已关闭，没法带着它的身份下载；可以先「播放」再在页面里保存' };
      }
      case 'copy':
        clipboard.writeText(target);
        return { ok: true };
      case 'external':
        shell.openExternal(target).catch(() => {});
        return { ok: true };
      default:
        return { ok: false, error: '不认识的命令' };
    }
  });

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
  /** 挑下载目录：系统目录框在 Windows 上不好使，用户要能明确指一个地方 */
  ipcMain.handle('downloads:chooseDir', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择下载目录',
      defaultPath: downloads.currentDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? null : r.filePaths[0];
  });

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

  ipcMain.on('gm:page-config', (event, payload) => {
    // 同样是 sendSync：抛了不给 returnValue，页面世界的 document-start 会一直等，站点白屏到底
    try {
      userscripts.onPageConfig(event, payload || {});
    } catch (e) {
      reportError('gm:page-config', e);
      event.returnValue = { token: '', scripts: [] };
    }
  });
  ipcMain.handle('gm:call', async (event, payload) => {
    try {
      return await userscripts.onGmCall({
        store,
        tabManager,
        clipboard,
        Notification: require('electron').Notification,
        win,
      }, event, payload || {});
    } catch (e) {
      // 抛回渲染侧由脚本自己 catch，但主进程这一侧要留痕，否则「脚本没生效」只能靠猜
      reportError(`gm:call ${payload?.api || '?'}`, e);
      throw e;
    }
  });

  /** ===== 密码填充菜单外的主线程命令（web 快捷键转发） ===== */

  tabManager.on('command', (cmd) => push('chrome:command', cmd));
  tabManager.on('find-result', (result) => push('find:result', result));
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
