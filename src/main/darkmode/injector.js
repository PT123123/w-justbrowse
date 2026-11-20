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
  // 视频全屏时播放器的黑底/黑边在反相后会变成一圈白（B 站实测整屏亮度 0.566 → 0.148）；
  // 对「含 video 的全屏元素」再反一次正好抵消祖先滤镜，播放器和字幕都恢复原色。
  // 只挑含 video 的：文章/图片全屏仍跟着整页变深，不至于突然整屏发亮。
  // 容器抵消了一层，里面的媒体/画布就不能再各自抵消一次（不然视频颜色会反过来），一并关掉
  ':fullscreen:has(video){filter:invert(1) hue-rotate(180deg) !important;}',
  ':fullscreen:has(video) img,:fullscreen:has(video) video,:fullscreen:has(video) canvas,',
  ':fullscreen:has(video) svg,:fullscreen:has(video) iframe,:fullscreen:has(video) embed,',
  ':fullscreen:has(video) object{filter:none !important;}',
].join('');

/** 只在主框架生效：iframe 文档若也被反相，父文档对 iframe 元素的二次反相会把它还原成白块 */
function jbSmart(settleOnly, allowReadd) {
  var root = document.documentElement;
  if (!root) return 'no-root';
  var s = document.getElementById('jb-dark');
  if (cssHasDark()) { if (s) s.remove(); return 'site-dark'; }
  var dark = pageIsAlreadyDark();
  // null = 量不准（视图没排版 / 整屏都是图片，看不出底色）。这时保持现状：
  // 站点本来就深色时，不能被下一跳 SPA 路由又反成浅色；站点浅色时也不能半路露白
  if (dark === true) { if (s) s.remove(); return 'page-dark'; }
  if (dark === null) return s ? 'keep-dark' : 'keep-light';
  // 补救轮只许撤不许加：浅色站的反相在 document-start 就由 preload 插好了，轮不到这里补
  if (settleOnly) return s ? 'keep-dark' : 'keep-light';
  if (!s) {
    // <html> 上留着 document-start 注入的标记、样式却没了 = 这一页被判成深色撤过反相。
    // 深色站 SPA 路由/前进后退的那一瞬常被量成浅色，在这里再插一次就是整页白闪，
    // 所以只有用户手动换主题/改设置（allowReadd）才允许加回来
    if (!allowReadd && root.hasAttribute('data-jb-dark-early')) return 'kept-undone';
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
      var rb = bgAt(root);
      if (!rb || luminance(rb[0], rb[1], rb[2]) >= 0.2) return false;
      var bb = document.body ? bgAt(document.body) : null;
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
          var rgb = bgAt(document.elementFromPoint(x, y));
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

  function parseRgba(c) {
    if (!c) return null;
    var m = /rgba?\(([^)]+)\)/.exec(c);
    if (!m) return null;
    var p = m[1].split(',').map(function (v) { return parseFloat(v); });
    if (p.length < 3) return null;
    var a = p.length > 3 ? p[3] : 1;
    if (!(a > 0)) return null;
    return [p[0], p[1], p[2], a];
  }

  /**
   * 元素实际显示出来的底色：沿祖先链把半透明层逐层合成。
   * 不能只看「谁先有个 backgroundColor 就用谁」—— 腾讯视频整页是 rgba(255,255,255,.08)
   * 的卡片叠在 #141414 上，按颜色值算成白色就会把深色站判成浅色，反相再也撤不掉。
   */
  function bgAt(el) {
    var layers = [];
    for (var n = el; n; n = n.parentElement) {
      var c = parseRgba(getComputedStyle(n).backgroundColor);
      if (c) { layers.push(c); if (c[3] >= 0.999) break; }
    }
    if (!layers.length) return null;
    var r = 0, g = 0, b = 0, a = 0;
    for (var i = layers.length - 1; i >= 0; i--) {
      var L = layers[i];
      var na = L[3] + a * (1 - L[3]);
      if (na <= 0) continue;
      r = (L[0] * L[3] + r * a * (1 - L[3])) / na;
      g = (L[1] * L[3] + g * a * (1 - L[3])) / na;
      b = (L[2] * L[3] + b * a * (1 - L[3])) / na;
      a = na;
    }
    // 合到底还是半透明（画布露在外面），说不清真实观感，算量不准
    return a < 0.5 ? null : [r, g, b];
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
function smartScript(settleOnly, allowReadd) {
  return `(function(){try{window.__jbDarkCss=${JSON.stringify(DARK_CSS)};`
    + `return (${jbSmart.toString()})(${settleOnly ? 'true' : 'false'}, ${allowReadd ? 'true' : 'false'});}catch(e){return 'err:' + e;}})();`;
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
    /** wc.id → 补救定时器。同一标签连续导航时只保留最后一批 */
    this.settleTimers = new Map();
  }

  /** 深色主题已生效 且 用户没关掉「网页强制深色」 */
  get active() {
    if (this.store.settings.data.forceDarkPages === false) return false;
    // 关掉页面脚本时，preload 里的判定/自纠正会被 CDP 的 setScriptExecutionDisabled 一起停掉，
    // 主进程 executeJavaScript 也只会 reject —— 没有判定就不能反：
    // 宁可不上反相，也不把站点自带的深色反成浅色
    if (this.store.settings.data.javaScriptEnabled === false) return false;
    return nativeTheme.shouldUseDarkColors;
  }

  /** 交给 preload 的 document-start 配置 */
  earlyConfig({ topFrame } = {}) {
    return { dark: this.active, topFrame: topFrame !== false, styleId: STYLE_ID, css: this.active ? DARK_CSS : '' };
  }

  evaluate(wc, { readd = false } = {}) {
    if (!wc || wc.isDestroyed()) return;
    if (!/^(https?|file):/i.test(wc.getURL() || '')) return;
    if (!this.active) {
      this.cancelSettle(wc);
      return this.remove(wc);
    }
    // 页面脚本被设置关掉时 executeJavaScript 直接 reject。这一路不做补偿：
    // 反相样式此时已经由 preload 在 document-start 插进 <html>（早期注入不吃页面脚本），维持现状即可；
    // 若那次导航时强制深色是关着的，样式本来就不在，而 Chrome 130 的 CDP 没有「插节点且不跑脚本」的命令
    // （DOM.insertAdjacentHTML 实测 -32601 wasn't found），只能等下一次加载由 preload 补上。
    // readd 只在用户手动改主题/设置时给：页面自己的跳转不许把已经撤掉的反相再插回来（深色站会白闪）
    wc.executeJavaScript(smartScript(false, readd)).catch(() => {});
    this.scheduleSettle(wc);
  }

  /**
   * 加载完成后再补几眼，只许「撤」不许「加」。
   * 站点自己的深色主题常常是脚本在路上才刷上的：抖音的 html 背景在 1.3s 变黑，
   * 但那会儿 dom-ready 还没到、采样也还没内容；等它画好再判一次，才不会留着一整页浅色。
   * 只撤不加，所以对浅色站没有任何副作用（它本来就被 preload 反相了）。
   */
  scheduleSettle(wc) {
    this.cancelSettle(wc);
    const timers = [500, 1500, 3500].map((ms) => setTimeout(() => {
      if (!this.active || wc.isDestroyed()) return;
      if (!/^(https?|file):/i.test(wc.getURL() || '')) return;
      wc.executeJavaScript(smartScript(true)).catch(() => {});
    }, ms));
    this.settleTimers.set(wc.id, timers);
  }

  cancelSettle(wc) {
    const timers = this.settleTimers.get(wc.id);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    this.settleTimers.delete(wc.id);
  }

  remove(wc) {
    if (!wc || wc.isDestroyed()) return;
    // 撤这一向有 CDP 兜底：DOM 域删节点不需要脚本，所以关着脚本也能立刻还它本色
    wc.executeJavaScript(REMOVE_SCRIPT).catch(() => removeOverlayByCdp(wc));
  }
}

module.exports = { DarkMode };
