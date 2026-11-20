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
 * 强制深色：document-start 阶段就把浅色页面压黑反相（样式与 id 由主进程下发，
 * 唯一来源是 darkmode/injector.js，判定的收尾工作也在那边做）。只动主框架。
 */
(function installEarlyDark() {
  let cfg = null;
  try {
    cfg = ipcRenderer.sendSync('jb:early-dark', { topFrame: window.top === window });
  } catch (_) { /* 主进程未就绪 */ }
  if (!cfg || !cfg.dark || !cfg.topFrame || !cfg.css) return;
  // 新视图的初始空白文档：反相没有意义，但先把画布铺成深色，别在首个页面提交前露一帧白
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
  const insert = () => {
    if (document.getElementById(cfg.styleId)) return true;
    const root = document.documentElement;
    if (!root) return false;
    const style = document.createElement('style');
    style.id = cfg.styleId;
    style.setAttribute('data-jb-early', '1');
    style.textContent = cfg.css;
    root.appendChild(style);
    // 撤掉反相时这个标记会跟着 <style> 一起消失，所以在 <html> 上留一份：
    // 「判成本来就暗 → 撤」和「根本没注入」是两回事，得有地方分辨
    root.setAttribute('data-jb-dark-early', '1');
    return true;
  };
  /**
   * 站点自己的深色主题要等 CSS/脚本解析完才知道，而主进程要等 dom-ready 才来判。
   * 这段空窗里深色站会被我们的反相先刷成浅色——每帧看一眼根/body 的底色，
   * 一旦发现站点自己就是深色（且 body 没盖浅色层）就立刻撤掉，把白闪压到最短。
   * 只撤不加：浅色站继续反相。
   */
  const watchSelfDark = () => {
    const t0 = Date.now();
    const parse = (c) => {
      if (!c) return null;
      const m = /rgba?\(([^)]+)\)/.exec(c);
      if (!m) return null;
      const p = m[1].split(',').map((v) => parseFloat(v));
      if (p.length < 3) return null;
      const a = p.length > 3 ? p[3] : 1;
      if (!(a > 0)) return null;
      return [p[0], p[1], p[2], a];
    };
    const lum = (rgb) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
    };
    /** 底色沿祖先链合成半透明层：rgba(255,255,255,.08) 叠在 #141414 上是深灰，不是白 */
    const bgAt = (el) => {
      const layers = [];
      for (let n = el; n; n = n.parentElement) {
        const c = parse(getComputedStyle(n).backgroundColor);
        if (c) { layers.push(c); if (c[3] >= 0.999) break; }
      }
      if (!layers.length) return null;
      let r = 0, g = 0, b = 0, a = 0;
      for (let i = layers.length - 1; i >= 0; i--) {
        const L = layers[i];
        const na = L[3] + a * (1 - L[3]);
        if (na <= 0) continue;
        r = (L[0] * L[3] + r * a * (1 - L[3])) / na;
        g = (L[1] * L[3] + g * a * (1 - L[3])) / na;
        b = (L[2] * L[3] + b * a * (1 - L[3])) / na;
        a = na;
      }
      return a < 0.5 ? null : [r, g, b];
    };
    const isDark = (el) => {
      const rgb = bgAt(el);
      return !!rgb && lum(rgb) < 0.2;
    };
    const shouldUndo = () => {
      try {
        const root = document.documentElement;
        if (isDark(root)) {
          // html 是暗的还要防「黑底白卡片」的浅色站：body 自己刷了浅色就不算
          const bodyRgb = document.body ? bgAt(document.body) : null;
          return !bodyRgb || lum(bodyRgb) < 0.2;
        }
        return isDark(document.body);
      } catch (_) { return false; }
    };
    /**
     * html/body 都透明、正文却是黑的（爱奇艺详情页整屏一个黑色 div）：只看根/body 判不出来，
     * 等主进程 dom-ready 再撤，那几百毫秒里黑页已经被反成一整屏白。这里跟主进程一样采 5×5，
     * 门槛更严（平均亮度 < 0.1 且至少 10 个有效点），只在头 6 秒、最多 250ms 一次，别拖慢加载。
     */
    let lastSample = 0;
    const sampleDark = () => {
      try {
        const w = window.innerWidth;
        const h = window.innerHeight;
        if (!w || !h) return false;
        const pts = [0.1, 0.3, 0.5, 0.7, 0.9];
        let sum = 0;
        let cnt = 0;
        for (const py of pts) {
          for (const px of pts) {
            const rgb = bgAt(document.elementFromPoint(Math.floor(w * px), Math.floor(h * py)));
            if (!rgb) continue;
            sum += lum(rgb);
            cnt++;
          }
        }
        return cnt >= 10 && sum / cnt < 0.1;
      } catch (_) { return false; }
    };
    const undoIfNeeded = () => {
      try {
        const style = document.getElementById(cfg.styleId);
        if (!style) return;
        let dark = shouldUndo();
        if (!dark && Date.now() - t0 < 6000 && Date.now() - lastSample > 250) {
          lastSample = Date.now();
          dark = sampleDark();
        }
        if (dark) style.remove();
      } catch (_) { /* noop */ }
    };
    const obs = new MutationObserver(() => undoIfNeeded());
    // 站点主题一般落在 html/body 的 class / style / data-theme 上，盯这两处就够，别 subtree 全页扫
    const watchAttrs = () => {
      try {
        obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode'] });
      } catch (_) { /* noop */ }
      if (document.body) {
        try {
          obs.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode'] });
        } catch (_) { /* noop */ }
      }
    };
    // 可见时 rAF 在首帧绘制前就能撤掉；被遮挡/后台标签里 rAF 不跑，用定时器兜底
    const raf = () => { undoIfNeeded(); if (Date.now() - t0 > 4000) return; requestAnimationFrame(raf); };
    raf();
    // 前 4 秒高频盯（首屏/首帧），之后留 1 秒一次的低频守卫，一直到 30 秒：
    // 深色底常常是样式表晚几秒才刷上的，属性观察看不到样式表变化；
    // 主进程在 dom-ready 量不准时也会保持原状（甚至按采样把样式插回来），这里守着才不会留一整页浅色
    const fast = setInterval(undoIfNeeded, 120);
    const slow = setInterval(undoIfNeeded, 1000);
    setTimeout(() => {
      clearInterval(fast);
      clearInterval(slow);
      try { obs.disconnect(); } catch (_) { /* noop */ }
    }, 30000);
    watchAttrs();
    if (!document.body) document.addEventListener('DOMContentLoaded', watchAttrs, { once: true });
  };
  watchSelfDark();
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
