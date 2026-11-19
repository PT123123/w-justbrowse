'use strict';
/**
 * 网页强制深色 — Android core/webview/DarkModeInjector.kt 的等价实现（CSS 方案）。
 *
 * 两层：
 * 1. 早期反相：gm-preload 在 document-start 拿这里下发的 DARK_CSS 直接插 <style id="jb-dark">，
 *    把「新导航早段的白底闪烁」从源头掐掉；主进程在 dom-ready 再兜一次。
 * 2. 智能判定 smartScript()：站点自带 dark color-scheme、html 画布本来就是深色、
 *    或采样到的背景本来就暗 → 撤掉反相，还它本来的颜色。判不出来（视图没排版 / 整屏都是图片）
 *    时保持现状：已撤的不再加回、也不中途露白 —— 否则深色站的 SPA 路由一跳就会被反成浅色（抖音实测）。
 *
 * 媒体元素（img/video/canvas/svg/iframe…）二次反相还原，颜色亮度不变。
 * prefers-color-scheme 由 nativeTheme.themeSource 全局下发，这里不再仿真。
 */

const { nativeTheme } = require('electron');

const STYLE_ID = 'jb-dark';

/**
 * 只下反相滤镜，绝不顺手改 html/body 的背景色：
 * 桌面 Chromium 里根元素的背景会传播到画布（canvas），而 `filter` 连画布一起反 —— 
 * 一旦写上 `html{background:#121212}`，反出来就是 #EDEDED 的浅底，
 * 配上同样被反成 #EEE 的黑字，整页对比度归零（实拍 meanLum 0.847、contrastEdges 0）。
 * 让站点自己的白底去反相，才是黑底白字。
 */
const DARK_CSS = [
  'html{filter:invert(1) hue-rotate(180deg) !important;}',
  'img,video,canvas,svg,iframe,embed,object{filter:invert(1) hue-rotate(180deg) !important;}',
].join('');

/** 只在主框架生效：iframe 文档若也被反相，父文档对 iframe 元素的二次反相会把它还原成白块 */
function jbSmart() {
  var root = document.documentElement;
  if (!root) return 'no-root';
  var s = document.getElementById('jb-dark');
  if (cssHasDark()) { if (s) s.remove(); return 'site-dark'; }
  var dark = pageIsAlreadyDark();
  // null = 量不准（视图没排版 / 整屏都是图片，看不出底色）。这时保持现状：
  // 站点本来就深色时，不能被下一跳 SPA 路由又反成浅色；站点浅色时也不能半路露白
  if (dark === true) { if (s) s.remove(); return 'page-dark'; }
  if (dark === null) return s ? 'keep-dark' : 'keep-light';
  if (!s) {
    var st = document.createElement('style');
    st.id = 'jb-dark';
    st.textContent = window.__jbDarkCss || '';
    root.appendChild(st);
  }
  return 'ok';

  function cssHasDark() {
    try {
      var cs = (getComputedStyle(root).colorScheme || '') + ' ' +
               (getComputedStyle(document.body || root).colorScheme || '');
      return cs.toLowerCase().indexOf('dark') !== -1;
    } catch (e) { return false; }
  }

  /**
   * 站点自己把画布刷成了深色（html 背景不透明且暗，body 没再盖一层浅色）：
   * 这是「站点本来就有深色主题」最硬的信号 —— 抖音的 html 就是 #16181F。
   * 单看它不必等排版和采样；body 是浅色时不算，免得把「黑底白卡片」的浅色站认错。
   */
  function canvasIsDark() {
    try {
      var rb = parseRgb(getComputedStyle(root).backgroundColor);
      if (!rb || luminance(rb[0], rb[1], rb[2]) >= 0.2) return false;
      var bb = document.body ? parseRgb(getComputedStyle(document.body).backgroundColor) : null;
      return !bb || luminance(bb[0], bb[1], bb[2]) < 0.2;
    } catch (e) { return false; }
  }

  /** 返回 true=本来就深、false=浅色、null=量不准（保持现状） */
  function pageIsAlreadyDark() {
    try {
      var w = window.innerWidth, h = window.innerHeight;
      // 还没排版（视图未挂载/尺寸为 0）时 elementFromPoint 全是 null，这属于「量不到」
      if (w < 16 || h < 16) return null;
      if (canvasIsDark()) return true;
      var pts = [0.08, 0.25, 0.5, 0.75, 0.92];
      var sum = 0, cnt = 0;
      for (var yi = 0; yi < pts.length; yi++) {
        for (var xi = 0; xi < pts.length; xi++) {
          var x = Math.min(w - 1, Math.max(0, Math.floor(w * pts[xi])));
          var y = Math.min(h - 1, Math.max(0, Math.floor(h * pts[yi])));
          var node = document.elementFromPoint(x, y);
          var rgb = null;
          while (node && !rgb) {
            rgb = parseRgb(getComputedStyle(node).backgroundColor);
            node = node.parentElement;
          }
          if (!rgb) continue;
          sum += luminance(rgb[0], rgb[1], rgb[2]);
          cnt++;
        }
      }
      // 有效采样点太少 = 整屏都是图片/播放器/透明层，判断不了，绝不据此改现状
      if (cnt < 6) return null;
      return (sum / cnt) < 0.2;
    } catch (e) { return null; }
  }

  function parseRgb(c) {
    if (!c || c === 'transparent' || c === 'rgba(0, 0, 0, 0)') return null;
    var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(c);
    if (!m) return null;
    var a = m[4] === undefined ? 1 : parseFloat(m[4]);
    if (a <= 0) return null;
    return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
  }

  function luminance(r, g, b) {
    function f(v) {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  }
}

/** 反相样式就位需要 CSS 文本：随判定脚本一起递进去，避免页面里留两份常量 */
function smartScript() {
  return `(function(){try{window.__jbDarkCss=${JSON.stringify(DARK_CSS)};`
    + `return (${jbSmart.toString()})();}catch(e){return 'err:' + e;}})();`;
}

const REMOVE_SCRIPT = `(function(){try{var s=document.getElementById(${JSON.stringify(STYLE_ID)});if(s)s.remove();}catch(e){}})();`;

/**
 * 走 CDP 的 DOM 域摘掉那条反相样式：纯节点操作，一行页面脚本都不执行。
 * 触发条件是上面 executeJavaScript 被拒 —— 也就是这个标签的 JavaScript 被设置关掉了
 * （关掉它的正是本应用自己挂的调试器，所以这里 sendCommand 一定有人接）。
 * 只做「撤」：Chrome 130 的 CDP 里没有插节点又不跑脚本的命令（DOM.insertAdjacentHTML 直接 -32601 wasn't found），
 * 所以关脚本的标签要把反相「加」回来，得等页面重新加载由 preload 在 document-start 插。
 */
async function removeOverlayByCdp(wc) {
  try {
    await wc.debugger.sendCommand('DOM.enable');
    const { root } = await wc.debugger.sendCommand('DOM.getDocument', { depth: 1 });
    const overlay = (await wc.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: `#${STYLE_ID}` })).nodeId;
    if (!overlay) return;
    await wc.debugger.sendCommand('DOM.removeNode', { nodeId: overlay });
  } catch (e) {
    // 页面已经走了、或调试器不在我们手上：维持现状。协议报错原样吐出来，不然这种「开关没反应」无从查起
    console.warn(`[dark] CDP 撤反相样式失败: ${e && e.message}`);
  }
}

class DarkMode {
  constructor({ store }) {
    this.store = store;
  }

  /** 深色主题已生效 且 用户没关掉「网页强制深色」 */
  get active() {
    if (this.store.settings.data.forceDarkPages === false) return false;
    return nativeTheme.shouldUseDarkColors;
  }

  /** 交给 preload 的 document-start 配置 */
  earlyConfig({ topFrame } = {}) {
    return { dark: this.active, topFrame: topFrame !== false, styleId: STYLE_ID, css: this.active ? DARK_CSS : '' };
  }

  evaluate(wc) {
    if (!wc || wc.isDestroyed()) return;
    if (!/^https?:/i.test(wc.getURL() || '')) return;
    if (!this.active) return this.remove(wc);
    // 页面脚本被设置关掉时 executeJavaScript 直接 reject。这一路不做补偿：
    // 反相样式此时已经由 preload 在 document-start 插进 <html>（早期注入不吃页面脚本），维持现状即可；
    // 若那次导航时强制深色是关着的，样式本来就不在，而 Chrome 130 的 CDP 没有「插节点且不跑脚本」的命令
    // （DOM.insertAdjacentHTML 实测 -32601 wasn't found），只能等下一次加载由 preload 补上。
    wc.executeJavaScript(smartScript()).catch(() => {});
  }

  remove(wc) {
    if (!wc || wc.isDestroyed()) return;
    // 撤这一向有 CDP 兜底：DOM 域删节点不需要脚本，所以关着脚本也能立刻还它本色
    wc.executeJavaScript(REMOVE_SCRIPT).catch(() => removeOverlayByCdp(wc));
  }
}

module.exports = { DarkMode };
