'use strict';
/**
 * GM 桥 preload — 每个页面加载时运行于隔离世界（contextIsolation: true, sandbox: true）。
 *
 * 流程：
 * 1. document_start 时 sendSync 向主进程取「该 URL 应注入的脚本 + 本次导航 token」
 * 2. 按 @run-at 时机在隔离世界执行脚本源码（新 Function 闭包，页面世界不可见 GM 参数）
 * 3. GM_* 通过 ipcRenderer.invoke('gm:call') 由主进程代为执行（存储/剪贴板/通知/开标签/XHR 代理）
 *
 * 与 Android 端差异：隔离世界中 unsafeWindow 不可达（Electron 双世界限制），提供 window 兜底。
 */

const { ipcRenderer } = require('electron');

/**
 * 强制深色（document-start）。主路径是 Chromium 原生自动深色（主进程通过 CDP 开启，
 * 保留子像素抗锯齿），preload 只补两处：
 * 1. 新视图的空白文档先铺深色底，别在首个页面提交前露一帧白；
 * 2. 已知原生算法压不黑的站点（实测 B 站）在 document-start 就插反相样式，
 *    免得先亮一下再变深。样式与判定口径的唯一来源是 darkmode/injector.js。
 */
(function installEarlyDark() {
  let cfg = null;
  try {
    cfg = ipcRenderer.sendSync('jb:early-dark', { url: String(location.href), topFrame: window.top === window });
  } catch (_) { /* 主进程未就绪 */ }
  if (!cfg || !cfg.dark || !cfg.topFrame) return;
  // 新视图的初始空白文档：先把画布铺成深色，别在首个页面提交前露一帧白
  if (location.href === 'about:blank' || location.href === '') {
    const paint = () => {
      const root = document.documentElement;
      if (!root) return false;
      const st = document.createElement('style');
      st.textContent = 'html{background:#1b1d21}';
      root.appendChild(st);
      return true;
    };
    if (!paint()) {
      const mo = new MutationObserver(() => { if (paint()) mo.disconnect(); });
      mo.observe(document, { childList: true, subtree: true });
    }
    return;
  }
  if (!cfg.css) return;
  const insert = () => {
    if (document.getElementById(cfg.styleId)) return true;
    const root = document.documentElement;
    if (!root) return false;
    const style = document.createElement('style');
    style.id = cfg.styleId;
    style.textContent = cfg.css;
    root.appendChild(style);
    return true;
  };
  if (insert()) return;
  const mo = new MutationObserver(() => { if (insert()) mo.disconnect(); });
  mo.observe(document, { childList: true, subtree: true });
})();

let config = null;
try {
  config = ipcRenderer.sendSync('gm:page-config', {
    href: String(location.href),
    topFrame: window.top === window,
  });
} catch (_) { /* 主进程未就绪 */ }

if (config && config.scripts && config.scripts.length) {
  const token = config.token;

  const makeGm = (script) => {
    const call = (api, args) => ipcRenderer.invoke('gm:call', { token, scriptId: script.id, api, args });
    const gm = {};
    const granted = new Set(script.grants || []);

    if (granted.has('GM_SET_VALUE')) gm.GM_setValue = (key, value) => call('GM_setValue', { key, value: String(value) });
    if (granted.has('GM_GET_VALUE')) gm.GM_getValue = async (key, def) => call('GM_getValue', { key, default: def ?? null });
    gm.GM_deleteValue = (key) => call('GM_deleteValue', { key });
    gm.GM_listValues = () => call('GM_listValues', {});
    if (granted.has('GM_LOG')) gm.GM_log = (message) => call('GM_log', { message: String(message) });
    if (granted.has('GM_SET_CLIPBOARD')) gm.GM_setClipboard = (text) => call('GM_setClipboard', { text: String(text) });
    if (granted.has('GM_OPEN_IN_TAB')) gm.GM_openInTab = (url, opts) => call('GM_openInTab', { url: String(url), ...(opts || {}) });
    if (granted.has('GM_NOTIFICATION')) {
      gm.GM_notification = (details) => call('GM_notification', {
        title: details?.title, text: details?.text, silent: details?.silent, onclickUrl: details?.onclickUrl,
      });
    }
    if (granted.has('GM_ADD_STYLE')) {
      gm.GM_addStyle = (css) => {
        const style = document.createElement('style');
        style.textContent = String(css);
        (document.head || document.documentElement).appendChild(style);
        return style;
      };
    }
    if (granted.has('GM_XMLHTTP_REQUEST')) {
      gm.GM_xmlhttpRequest = (details) => {
        call('GM_xmlhttpRequest', {
          method: details?.method,
          url: details?.url,
          headers: details?.headers,
          data: details?.data,
          timeout: details?.timeout,
          responseType: details?.responseType,
        }).then((res) => {
          if (res && res.ok !== false && !res.error) details?.onload?.(res);
          else details?.onerror?.(res || { error: 'unknown' });
        });
      };
    }
    gm.GM_info = {
      version: '1.0',
      script: { name: script.name, namespace: script.namespace, version: script.version, runAt: script.runAt },
    };
    return gm;
  };

  const runScript = (script) => {
    try {
      const gm = makeGm(script);
      const params = [];
      const values = [];
      for (const [k, v] of Object.entries(gm)) {
        params.push(k);
        values.push(v);
      }
      params.push('GM', 'unsafeWindow', 'window', 'document', 'source');
      values.push(gm, window, window, document, script.source);
      // 在隔离世界闭包内执行，页面脚本无法触及 GM 参数
      // eslint-disable-next-line no-new-func
      const fn = new Function(...params, script.source)(...values);
      void fn;
    } catch (e) {
      console.error(`[JustBrowse] 脚本执行失败（${script.name}）:`, e && e.message);
    }
  };

  for (const script of config.scripts) {
    if (script.runAt === 'DOCUMENT_START') {
      runScript(script);
    } else if (script.runAt === 'DOCUMENT_IDLE') {
      if (document.readyState === 'complete') runScript(script);
      else window.addEventListener('load', () => runScript(script), { once: true });
    } else {
      if (document.readyState !== 'loading') runScript(script);
      else window.addEventListener('DOMContentLoaded', () => runScript(script), { once: true });
    }
  }
}
