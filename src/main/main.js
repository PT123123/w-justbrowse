'use strict';
/**
 * JustBrowse PC 版主进程入口。
 *
 * 模块装配：
 *   DataStore/SecureStore（本地数据，按空间分库） → AdBlock（过滤） → DarkMode（强制深色）
 *   → UserScriptEngine（油猴） → TabManager（多标签壳 + 主空间/独立空间）→ SpaceLock（进独立空间的验证）
 *   → MediaSniffer（页面视频嗅探）→ DownloadManager → SyncController（局域网同步，与 Android 互通，只走主空间） → IPC
 */

const { app, BrowserWindow, nativeTheme, session } = require('electron');
const path = require('path');

const { DataStore, SPACE_MAIN, SPACE_PRIVATE } = require('./store');
const { SecureStore } = require('./securestore');
const { SpaceLock } = require('./spacelock');
const { createKeyRing } = require('./keyring');
const { AdBlock } = require('./adblock/interceptor');
const { DarkMode } = require('./darkmode/injector');
const { UserScriptEngine } = require('./userscripts/engine');
const { TabManager, HOME_URL } = require('./tabs');
const { MediaSniffer } = require('./media/sniffer');
const { DownloadManager } = require('./downloads');
const { SyncController } = require('./sync/controller');
const { registerIpc } = require('./ipc');
const { JsonStore } = require('./store');

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

/** @type {BrowserWindow} */
let win = null;
let store = null;
let tabManager = null;
let sync = null;
let dark = null;

/**
 * DPAPI 取主密钥要起一个 PowerShell（实测 0.5s 上下），所以在这里就开始，跟 Electron 自己的初始化并跑；
 * whenReady 里再 await，窗口通常不会因为这一步多等。
 */
const keyRingPromise = (() => {
  try {
    return createKeyRing(app.getPath('userData'));
  } catch (e) {
    return Promise.resolve({ key: null, source: 'unavailable', error: e.message, usable: false, cipher: () => null });
  }
})();

function createWindow() {
  const settings = store.settings.data;
  nativeTheme.themeSource = { SYSTEM: 'system', LIGHT: 'light', DARK: 'dark' }[settings.themeMode] || 'system';

  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 880,
    minHeight: 600,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1d21' : '#f6f7f9',
    title: 'JustBrowse',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => win.show());

  // 渲染层报错转发到主进程日志（无 DevTools 时也能发现 chrome UI 问题）
  win.webContents.on('console-message', (_, level, message, line, sourceId) => {
    if (level >= 2) console.log(`[renderer:${level}] ${message} @ ${sourceId}:${line}`);
  });

  win.on('maximize', () => tabManager?.layout());
  win.on('unmaximize', () => tabManager?.layout());
  win.on('enter-full-screen', () => tabManager?.layout());
  win.on('leave-full-screen', () => tabManager?.layout());
  win.on('resize', () => tabManager?.layout());
  win.on('closed', () => { win = null; });

  // chrome UI
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // 无痕会话请求头同样走 TabManager 配置（已 setupSession）

  nativeTheme.on('updated', () => {
    win?.webContents?.send('theme:changed', {
      mode: store.settings.data.themeMode,
      variant: store.settings.data.darkThemeVariant,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    });
    // 深浅切换（含跟随系统时 OS 变了）→ 已打开的网页重新判定一次要不要反相
    for (const t of tabManager?.tabs || []) if (t.view) dark.evaluate(t.view.webContents, true);
  });
}

app.whenReady().then(async () => {
  const userDataDir = app.getPath('userData');
  const keyRing = await keyRingPromise;
  console.log(`[keyring] 主密钥来源=${keyRing.source} 可用=${keyRing.usable}${keyRing.error ? ' ' + keyRing.error : ''}`);
  store = new DataStore(userDataDir, { cipher: (space, name) => keyRing.cipher(space, name) });
  const secureStore = new SecureStore(userDataDir, keyRing.key);
  const spaceLock = new SpaceLock(userDataDir, keyRing);
  store.setPasswords(secureStore.load(SPACE_MAIN), SPACE_MAIN);
  store.setPasswords(secureStore.load(SPACE_PRIVATE), SPACE_PRIVATE);

  const adblock = new AdBlock({ userDataDir, store });
  dark = new DarkMode({ store });
  const userscripts = new UserScriptEngine({ store });
  const media = new MediaSniffer({ store, win: null });

  tabManager = new TabManager({
    win,
    store,
    adblock,
    userscripts,
    dark,
    media,
    saveTabsFile: path.join(userDataDir, 'open-tabs.json'),
  });

  const downloads = new DownloadManager({ win: null, store, userDataDir });
  // 三个会话都挂下载监听（下载历史全局共享，与 Android 一致）；
  // 漏掉 jb-incognito 的话无痕标签的下载既不落历史、也不走「询问保存位置」和同名加序号
  for (const partition of ['persist:main', 'persist:private', 'jb-incognito']) {
    session.fromPartition(partition).on('will-download', (event, item, wc) => downloads.handle(event, item, wc));
  }

  sync = new SyncController({
    store,
    deviceId: store.meta.data.deviceId,
    mainWindow: null,
    secureStore,
  });

  // 先创建窗口（给 win 赋值），再把窗口注入各模块、挂 IPC 与一次性钩子
  createWindow();

  tabManager.win = win;
  downloads.win = win;
  media.win = win;
  sync.setMainWindow(win);

  registerIpc({ win, store, tabManager, sync, adblock, downloads, userscripts, secureStore, dark, spaceLock, media });

  win.webContents.once('did-finish-load', () => {
    // 提前问一次 Windows Hello 可用性并缓存，用户点独立空间时不用再等 PowerShell
    spaceLock.checkHello().then((h) => console.log(`[space-lock] Hello ${h.state}: ${h.reason}`));

    // 恢复上次未关闭的网页标签：冷启动停在主空间，只加载主空间的；
    // 独立空间的那些先记着，等验证进来才建（没验证就不该有页面在跑）
    const tabsStore = new JsonStore(path.join(userDataDir, 'open-tabs.json'), { items: [] });
    if (tabsStore.data.items.length) tabManager.restoreTabs(tabsStore.data.items);
    else tabManager.createTab({ url: HOME_URL });

    // 冒烟测试钩子：JB_SMOKE=<png路径> 启动时自动截图退出
    if (process.env.JB_SMOKE) {
      const fs = require('fs');
      const shotDir = path.dirname(process.env.JB_SMOKE);
      setTimeout(async () => {
        try {
          fs.mkdirSync(shotDir, { recursive: true });
          const home = await win.webContents.capturePage();
          fs.writeFileSync(process.env.JB_SMOKE, home.toPNG());
          const r = await win.webContents.executeJavaScript(
            '(function(){ try { if (typeof openInternal === "undefined") return "undefined"; openInternal("sync"); return "ok"; } catch (e) { return "err:" + e.message; } })()'
          );
          console.log('[smoke] openInternal →', r);
          await new Promise((res) => setTimeout(res, 800));
          const syncShot = await win.webContents.capturePage();
          fs.writeFileSync(process.env.JB_SMOKE.replace('.png', '-sync.png'), syncShot.toPNG());
          console.log('[smoke] screenshots saved');

          // 端到端：JB_SMOKE_SERVER=1 时启动同步服务并保持一段时间，供外部 curl 验证
          if (process.env.JB_SMOKE_SERVER) {
            await sync.startServer();
            console.log(`[smoke] server-up code=${sync.server.pairingCode}`);
            await new Promise((res) => setTimeout(res, Number(process.env.JB_SMOKE_HOLD_MS) || 12000));
          }

          // 网页加载冒烟：JB_SMOKE_URL=<url> 时真实打开网页并截图
          if (process.env.JB_SMOKE_URL) {
            await win.webContents.executeJavaScript(
              `jbi.invoke('tabs:action', { cmd: 'navigate', url: ${JSON.stringify(process.env.JB_SMOKE_URL)} })`
            );
            await new Promise((res) => setTimeout(res, 9000));
            // WebContentsView 不会出现在宿主窗口的 capturePage 里，直接抓视图自身画面
            const tab = tabManager.active;
            if (tab?.view) {
              console.log('[smoke] view bounds:', JSON.stringify(tab.view.getBounds()));
              const title = await tab.view.webContents.executeJavaScript('document.title + " | " + document.body.innerText.slice(0, 60)').catch((e) => 'exec-fail ' + e.message);
              console.log('[smoke] page content:', title);
            }
          }
        } catch (e) {
          console.error('[smoke] capture failed:', e.message);
          process.exitCode = 1;
        }
        app.exit(process.exitCode || 0);
      }, 2500);
    }
  });

  tabManager.on('fullscreen', (isFull) => {
    win?.webContents?.send('chrome:fullscreen', isFull);
    if (!isFull) tabManager.layout();
  });

  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.on('activate', () => {
    if (!win) createWindow();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', async (e) => {
  if (store) store.flushAll();
  tabManager?.flushTabs();
  if (sync && !sync._disposed) {
    e.preventDefault();
    sync._disposed = true;
    // dispose 里要关 mDNS 与 HTTP 服务，任何一步抛了都不能把进程挂在这儿：
    // 残留进程还占着单实例锁，用户再点开就是「闪一下没窗口」
    try {
      await sync.dispose();
    } catch (err) {
      console.warn('[quit] 同步服务收尾失败（忽略）:', err.message);
    }
    tabManager?.destroy();
    app.exit(0);
  }
});
