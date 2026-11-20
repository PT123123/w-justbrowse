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
const { PeerStore } = require('./sync/peerstore');
const { registerIpc } = require('./ipc');
const { JsonStore } = require('./store');
const diag = require('./diag');

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// 日志与兜底要赶在第一句可能出错的代码之前：崩在启动中途时，那行堆栈就是唯一的线索
diag.initLogFile(app.getPath('userData'));
diag.installProcessGuards();

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

/** @type {BrowserWindow} */
let win = null;
let store = null;
let tabManager = null;
let sync = null;
let dark = null;

// 主进程出错时在界面上说一句（消息本体只进日志文件），别让「点了没反应」成为唯一症状
diag.setErrorSink(() => diag.safeSend(win, 'chrome:command', 'main-error'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  // chrome UI 自己的进程崩了：整个界面会定格在那一帧，重画一次是唯一能自己活过来的路子。
  // 连续崩（坏主题/坏数据每次都撞同一句）时别无限重开 —— 停下来说一句，把日志路径交给用户。
  let chromeCrashes = [];
  const chromeWc = win.webContents;
  chromeWc.on('render-process-gone', (_, details) => {
    const now = Date.now();
    chromeCrashes = chromeCrashes.filter((t) => now - t < 20000);
    chromeCrashes.push(now);
    console.error(`[chrome] 界面进程退出 reason=${details.reason} exitCode=${details.exitCode}（${chromeCrashes.length} 次/20s）`);
    if (chromeCrashes.length >= 3) {
      console.error('[chrome] 界面反复崩溃，停止自动重载；日志见 ' + (diag.getLogPath() || '(写不出来)'));
      return;
    }
    if (!chromeWc.isDestroyed()) chromeWc.reloadIgnoringCache();
  });
  win.on('unresponsive', () => console.warn('[chrome] 界面无响应（可能被同步/PowerShell 调用堵住）'));
  win.on('responsive', () => console.log('[chrome] 界面恢复响应'));

  win.on('maximize', () => tabManager?.layout());
  win.on('unmaximize', () => tabManager?.layout());
  win.on('enter-full-screen', () => tabManager?.layout());
  win.on('leave-full-screen', () => tabManager?.layout());
  win.on('resize', () => tabManager?.layout());
  win.on('close', () => console.log('[chrome] 窗口收到 close（正常退出与点叉都走这里）'));
  win.on('closed', () => { win = null; });

  // chrome UI
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // 无痕会话请求头同样走 TabManager 配置（已 setupSession）

  nativeTheme.on('updated', () => {
    diag.safeSend(win, 'theme:changed', {
      mode: store.settings.data.themeMode,
      variant: store.settings.data.darkThemeVariant,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    });
    // 深浅切换（含跟随系统时 OS 变了）→ 已打开的网页重新判定一次要不要反相
    // 这是用户手动换主题，允许把之前撤掉的反相加回来
    for (const t of tabManager?.tabs || []) if (t.view) dark.evaluate(t.view.webContents, { readd: true });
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
    // 已知设备表（设备名/地址/水位，无密钥可保）——普通 JSON 落盘
    peerStore: new PeerStore(path.join(userDataDir, 'sync-peers.json')),
  });
  // 本地数据一变 → 同步引擎 2.5s 内增量推给在线对端（引擎自启，见 sync.start）
  store.onChange(() => sync.onLocalChange());

  // 先创建窗口（给 win 赋值），再把窗口注入各模块、挂 IPC 与一次性钩子
  createWindow();

  tabManager.win = win;
  downloads.win = win;
  media.win = win;
  sync.setMainWindow(win);

  registerIpc({ win, store, tabManager, sync, adblock, downloads, userscripts, secureStore, dark, spaceLock, media });

  // 实时同步引擎随 App 自启（设置里可关）：起服务 + mDNS + 自动重连已配对设备
  sync.start().catch((e) => diag.reportError('sync-engine-start', e));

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

          // 端到端：JB_SMOKE_SERVER=1 时确保同步引擎在跑，供外部 curl 验证
          if (process.env.JB_SMOKE_SERVER) {
            await sync.start();
            console.log(`[smoke] server-up port=${sync.serverPort}`);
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
    diag.safeSend(win, 'chrome:fullscreen', isFull);
    if (!isFull) tabManager.layout();
  });

  app.on('activate', () => {
    if (!win) createWindow();
  });
}).catch((e) => {
  // 装配中途炸了（主密钥、磁盘、session 任一环节）：进程还活着但没有窗口，
  // 用户看到的是「双击图标闪一下就没影」—— 必须把话说出来，并留下日志路径
  console.error('[启动] 主进程装配失败:', e);
  try {
    require('electron').dialog.showErrorBox(
      'JustBrowse 启动失败',
      `${e.message}\n\n日志：${diag.getLogPath() || '（写不出来）'}`
    );
  } catch (_) { /* 没有对话框也不能把兜底再抛一遍 */ }
  app.exit(1);
});

app.on('window-all-closed', () => {
  // 「窗口没了」是最难复盘的一种退出：没这一行，日志里只会剩下启动那几句，看不出来是谁把应用带走的
  console.log('[quit] window-all-closed —— 主窗口不在了，按退出处理');
  app.quit();
});

app.on('quit', (_, code) => console.log(`[quit] 进程退出 code=${code}`));

app.on('before-quit', async (e) => {
  console.log('[quit] before-quit —— 开始收尾（落盘 + 同步服务关门）');
  // 落盘这一步绝不把退出流程带进异常：数据在内存里，写不进只可能是磁盘满/被别人占用
  try { store?.flushAll(); } catch (err) { console.error('[quit] 数据落盘失败:', err.message); }
  try { tabManager?.flushTabs(); } catch (err) { console.error('[quit] 标签状态落盘失败:', err.message); }
  if (sync && !sync._disposed) {
    e.preventDefault();
    sync._disposed = true;
    // dispose 里要关 mDNS 与 HTTP 服务，任何一步抛了或挂住都不能把进程留在这儿：
    // 残留进程还占着单实例锁，用户再点开就是「闪一下没窗口」—— 所以最多陪它等 3 秒
    try {
      await Promise.race([sync.dispose(), sleep(3000).then(() => 'timeout')]);
    } catch (err) {
      console.warn('[quit] 同步服务收尾失败（忽略）:', err.message);
    }
    try { tabManager?.destroy(); } catch (err) { console.warn('[quit] 标签收尾失败（忽略）:', err.message); }
    app.exit(0);
  }
});
