'use strict';
/**
 * 网页强制深色 —— 主路径换成 Chromium 原生自动深色（CDP Emulation.setAutoDarkModeOverride），
 * 原生算法跳过的「压完还是亮」的站点再退回 CSS 反相。
 *
 * 为什么不再默认用 CSS 反相：html{filter:invert(1)} 把整页交给合成器换色，Chromium 只能给
 * 文字用灰度抗锯齿（实测彩色次像素边缘 0%，正常页约 2%），中文小字看着发虚。
 * 原生 auto dark 在绘制阶段换色，保留子像素抗锯齿；已经是深色的站点也不会被乱翻。
 *
 * 两个硬时序（都是实测踩出来的）：
 * 1. override 必须在该文档创建之前就位，否则首帧仍是白的。新建 WebContents 先加载
 *    about:blank → attach 调试器 → 开 override → 再导航真实地址，首帧就是深色。
 * 2. 深色期间调试器必须保持 attach：detach 后 override 会跨导航丢失。
 *    代价是该 webContents 打不开 DevTools，由 TabManager 在开 DevTools 前 suspend() 让位。
 *
 * 兜底判据：页面停下后截一张图，整页平均亮度 > 0.62 说明原生没压黑（实测 B 站 0.65，
 * bing/知乎/百度/腾讯视频/抖音都正常变深）。记下这个 origin，关掉原生覆盖、改用 CSS 反相；
 * 同一会话内再打开该站时由 preload 在 document-start 直接插样式，不再先亮一下。
 */

const { nativeTheme } = require('electron');

const STYLE_ID = 'jb-dark';

/** 只在原生算法压不黑的站点上用：媒体元素二次反相还原，视频全屏时播放器黑边不发白 */
const DARK_CSS = [
  'html{filter:invert(1) hue-rotate(180deg) !important;}',
  'img,video,canvas,svg,iframe,embed,object{filter:invert(1) hue-rotate(180deg) !important;}',
  // 视频全屏时播放器的黑底/黑边在反相后会变成一圈白（B 站实测整屏亮度 0.566 → 0.148）；
  // 对「含 video 的全屏元素」再反一次正好抵消祖先滤镜，播放器和字幕都恢复原色。
  // 容器抵消了一层，里面的媒体/画布就不能再各自抵消一次（不然视频颜色会反过来），一并关掉
  ':fullscreen:has(video){filter:invert(1) hue-rotate(180deg) !important;}',
  ':fullscreen:has(video) img,:fullscreen:has(video) video,:fullscreen:has(video) canvas,',
  ':fullscreen:has(video) svg,:fullscreen:has(video) iframe,:fullscreen:has(video) embed,',
  ':fullscreen:has(video) object{filter:none !important;}',
].join('');

/** 0.62 × 255（sRGB 灰度按 0-255 平均，不做伽马校正）：超过它就算「原生没压黑」 */
const BRIGHT_LIMIT = 158;

function originOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : '';
  } catch (_) {
    return '';
  }
}

class DarkMode {
  constructor({ store }) {
    this.store = store;
    /** origin → true：原生算法压不黑的站点，本会话内走 CSS 反相 */
    this.fallbackOrigins = new Set();
    /** wc.id → { native, cssKey, measured } */
    this.states = new Map();
    /** wc.id → true：用户开了 DevTools，调试器让出去了 */
    this.devOpen = new Set();
    /** wc.id → 补测定时器 */
    this.retryTimers = new Map();
  }

  /** 深色主题已生效 且 用户没关掉「网页强制深色」 */
  get active() {
    if (this.store.settings.data.forceDarkPages === false) return false;
    return nativeTheme.shouldUseDarkColors;
  }

  /** 当前这个标签是不是还在靠原生覆盖（决定了调试器能不能让出去） */
  keepAttached(wc) {
    if (!wc || wc.isDestroyed() || !this.active) return false;
    const st = this.states.get(wc.id);
    return !!st && st.native && !this.devOpen.has(wc.id);
  }

  isFallback(url) {
    const origin = originOf(url);
    return !!origin && this.fallbackOrigins.has(origin);
  }

  /** 交给 preload 的 document-start 配置：只有已知回退站才下发反相样式 */
  earlyConfig({ url, topFrame } = {}) {
    const dark = this.active;
    return {
      dark,
      topFrame: topFrame !== false,
      styleId: STYLE_ID,
      css: dark && this.isFallback(url) ? DARK_CSS : '',
    };
  }

  /** 新建标签的 wc.id → 状态；destroyed 时自动清账（含补测定时器） */
  track(wc) {
    let st = this.states.get(wc.id);
    if (st) return st;
    st = { native: false, cssKey: null, measured: '', retries: 0 };
    this.states.set(wc.id, st);
    wc.once('destroyed', () => {
      this.states.delete(wc.id);
      this.devOpen.delete(wc.id);
      this.clearRetry(wc.id);
    });
    return st;
  }

  /**
   * 首次导航前预热：about:blank 把渲染进程拉起来 → attach → 开原生覆盖。
   * 必须在首个真实文档之前完成；在 did-start-loading 才 attach 实测要 427ms，
   * 命令落不到新文档上，那一页整页保持浅色。
   */
  async prime(wc) {
    if (!wc || wc.isDestroyed() || !this.active) return false;
    if (this.states.has(wc.id)) return true;
    const st = this.track(wc);
    try {
      await wc.loadURL('about:blank');
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      await wc.debugger.sendCommand('Emulation.setAutoDarkModeOverride', { enabled: true });
      st.native = true;
      return true;
    } catch (e) {
      // 预热失败（调试器被占用 / 渲染进程没起来）：这一页按本色显示，不为了深色把页面卡住
      console.warn(`[dark] 原生深色预热失败（wc ${wc.id}）: ${e && e.message}`);
      this.states.delete(wc.id);
      return false;
    }
  }

  /** 导航前按目标站点落一次覆盖开关：回退站关掉原生，免得和 CSS 反相叠着打架 */
  async beforeNavigate(wc, url) {
    if (!wc || wc.isDestroyed() || !this.active) return;
    const st = this.states.get(wc.id);
    if (!st) return;
    this.clearRetry(wc.id);
    const fallback = this.isFallback(url);
    await this.setNative(wc, !fallback);
    if (!fallback) this.removeCss(wc);
    st.measured = '';
    st.retries = 0;
  }

  /** 页面停下 / SPA 路由后同步一次；measure=true 时截一帧判断原生有没有压黑 */
  async evaluate(wc, { measure = false } = {}) {
    if (!wc || wc.isDestroyed()) return;
    const url = wc.getURL() || '';
    if (!/^(https?|file):/i.test(url)) return;
    if (!this.active) return this.teardown(wc);
    // 没有状态说明预热失败过（后台视图/调试器被占）：这里补建一份，至少让这一页变深，
    // 代价是晚一帧（首屏已经画出来了）
    const st = this.states.get(wc.id) || this.track(wc);

    if (this.isFallback(url)) {
      await this.setNative(wc, false);
      this.insertCss(wc);
      return;
    }

    await this.setNative(wc, true);
    this.removeCss(wc);
    if (!measure || st.measured === url) return;
    st.measured = url;
    const lum = await this.pageLum(wc);
    if (wc.isDestroyed() || wc.getURL() !== url || !this.active) return;
    if (lum == null) {
      // 后台标签截不到帧 / 视图还没画：切到前台再量。最多补两次，别无限重排
      if (st.retries < 2) {
        st.retries += 1;
        this.retryLater(wc, url);
      }
      return;
    }
    if (lum <= BRIGHT_LIMIT) return;
    const origin = originOf(url);
    if (!origin) return;
    this.fallbackOrigins.add(origin);
    console.log(`[dark] ${origin} 原生没压黑（平均亮度 ${lum}），本会话改用 CSS 反相`);
    await this.setNative(wc, false);
    this.insertCss(wc);
    // 回退站不再需要调试器，交还出去（这个标签的 DevTools 就能用了）
    if (this.store.settings.data.javaScriptEnabled !== false && wc.debugger.isAttached()) {
      try { wc.debugger.detach(); } catch (_) { /* noop */ }
    }
  }

  /** 主题 / 设置变了：重算这一页（可能要从无到有地打开原生覆盖） */
  async refresh(wc) {
    if (!wc || wc.isDestroyed()) return;
    const url = wc.getURL() || '';
    if (!/^(https?|file):/i.test(url)) return;
    if (!this.active) return this.teardown(wc);
    this.track(wc);
    await this.evaluate(wc, { measure: true });
  }

  /** 主题切回浅色 / 关掉强制深色：撤覆盖、撤样式，交还本色 */
  async teardown(wc) {
    if (!wc || wc.isDestroyed()) return;
    this.clearRetry(wc.id);
    this.removeCss(wc);
    const st = this.states.get(wc.id);
    if (st) await this.setNative(wc, false);
    this.states.delete(wc.id);
    this.devOpen.delete(wc.id);
  }

  /** 开 DevTools 前让出调试器（页面会恢复浅色，关掉 DevTools 后 resume 再压回去） */
  async suspend(wc) {
    if (!wc || wc.isDestroyed()) return false;
    const st = this.states.get(wc.id);
    if (!st || !wc.debugger.isAttached()) return false;
    try { await wc.debugger.sendCommand('Emulation.setAutoDarkModeOverride', { enabled: false }); } catch (_) { /* noop */ }
    st.native = false;
    this.devOpen.add(wc.id);
    try { wc.debugger.detach(); } catch (_) { /* noop */ }
    return true;
  }

  async resume(wc) {
    if (!wc || wc.isDestroyed() || !this.devOpen.delete(wc.id)) return;
    if (!this.active) return;
    const st = this.states.get(wc.id);
    if (!st) return;
    await this.setNative(wc, !this.isFallback(wc.getURL()));
    if (this.isFallback(wc.getURL())) this.insertCss(wc);
  }

  /** ===== 内部 ===== */

  async setNative(wc, on) {
    const st = this.states.get(wc.id);
    if (!st || st.native === on || this.devOpen.has(wc.id)) return false;
    try {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      await wc.debugger.sendCommand('Emulation.setAutoDarkModeOverride', { enabled: on });
      st.native = on;
      return true;
    } catch (e) {
      console.warn(`[dark] 切换原生深色失败（wc ${wc.id}）: ${e && e.message}`);
      return false;
    }
  }

  insertCss(wc) {
    const st = this.states.get(wc.id);
    if (!st || st.cssKey) return;
    wc.insertCSS(DARK_CSS).then((key) => {
      if (wc.isDestroyed()) return;
      if (this.states.get(wc.id) === st) st.cssKey = key;
      else wc.removeInsertedCSS(key).catch(() => {});
    }).catch(() => {});
  }

  removeCss(wc) {
    const st = this.states.get(wc.id);
    if (!st || !st.cssKey) return;
    const key = st.cssKey;
    st.cssKey = null;
    if (!wc.isDestroyed()) wc.removeInsertedCSS(key).catch(() => {});
  }

  /** 整页平均亮度（0-255）。后台标签 / 视图没画出来时返回 null */
  async pageLum(wc) {
    try {
      const img = await wc.capturePage();
      if (!img || !img.getSize().width) return null;
      const buf = img.resize({ width: 200 }).getBitmap();
      if (!buf.length) return null;
      let sum = 0;
      for (let i = 0; i < buf.length; i += 4) {
        sum += 0.2126 * buf[i + 2] + 0.7152 * buf[i + 1] + 0.0722 * buf[i];
      }
      return Math.round(sum / (buf.length / 4));
    } catch (_) {
      return null;
    }
  }

  retryLater(wc, url) {
    if (this.retryTimers.has(wc.id)) return;
    const t = setTimeout(() => {
      this.retryTimers.delete(wc.id);
      if (wc.isDestroyed() || !this.active || wc.getURL() !== url) return;
      const st = this.states.get(wc.id);
      if (!st) return;
      st.measured = '';
      this.evaluate(wc, { measure: true }).catch(() => {});
    }, 800);
    this.retryTimers.set(wc.id, t);
  }

  clearRetry(id) {
    const t = this.retryTimers.get(id);
    if (!t) return;
    clearTimeout(t);
    this.retryTimers.delete(id);
  }
}

module.exports = { DarkMode, DARK_CSS, STYLE_ID };
