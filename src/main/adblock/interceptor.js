'use strict';
/**
 * 广告拦截接线 — core/adblock AdBlockInterceptor 等价实现。
 * - 网络层：session.webRequest.onBeforeRequest 拦截
 * - 元素隐藏：dom-ready 时 insertCSS
 */

const fs = require('fs');
const path = require('path');
const { FilterEngine } = require('./engine');

const EASYLIST_URL = 'https://easylist.to/easylist/easylist.txt';
const EASYLIST_MIRROR = 'https://raw.githubusercontent.com/easylist/easylist/master/easylist.txt';

class AdBlock {
  constructor({ userDataDir, store }) {
    this.store = store;
    this.engine = new FilterEngine();
    this.defaultRulesFile = path.join(__dirname, '../../../assets/filters/default.txt');
    this.customRulesFile = path.join(userDataDir, 'easylist.txt');
    this.blockedTotal = 0;
    this.blockedSession = 0;
    this.attached = new Set(); // session 已挂接标记
    this.reload();
  }

  get enabled() {
    return this.store.settings.data.adBlockingEnabled !== false;
  }

  /** 规则来源：已拉取的 EasyList > 内置兜底规则 */
  reload() {
    try {
      if (fs.existsSync(this.customRulesFile)) {
        this.engine.load(fs.readFileSync(this.customRulesFile, 'utf8'));
        this.source = 'easylist';
      } else {
        this.engine.load(fs.readFileSync(this.defaultRulesFile, 'utf8'));
        this.source = 'default';
      }
      console.log(`[adblock] 规则加载完成（${this.source}，${this.engine.ruleCount} 行）`);
    } catch (e) {
      console.error('[adblock] 规则加载失败:', e.message);
    }
  }

  /** 从网络拉取完整 EasyList（成功后自动重载） */
  async fetchEasyList() {
    for (const url of [EASYLIST_URL, EASYLIST_MIRROR]) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) continue;
        const text = await res.text();
        if (text.length > 100000) {
          fs.writeFileSync(this.customRulesFile, text, 'utf8');
          this.store.settings.update((d) => { d.easyListFetchedAt = Date.now(); });
          this.reload();
          return { ok: true, bytes: text.length };
        }
      } catch (_) { /* try next */ }
    }
    return { ok: false, error: '下载失败，请检查网络' };
  }

  removeEasyList() {
    try { fs.unlinkSync(this.customRulesFile); } catch (_) { /* noop */ }
    this.reload();
  }

  /** 单条请求是否应拦截（由 tabs.js 的统一 onBeforeRequest 调用） */
  intercept(details) {
    const originDomain = details.referrer || '';
    const block = this.engine.shouldBlock(details.url, details.resourceType, { originDomain });
    if (block) {
      this.blockedTotal++;
      this.blockedSession++;
    }
    return block;
  }

  /** 元素隐藏注入（tab 每次加载完成时调用） */
  injectCosmetic(webContents) {
    if (!this.enabled) return;
    const url = webContents.getURL();
    if (!/^https?:/i.test(url)) return;
    let domain = '';
    try { domain = new URL(url).hostname; } catch (_) { return; }
    const css = this.engine.cssForDomain(domain);
    if (css) {
      webContents.insertCSS(css).catch(() => {});
    }
  }

  stats() {
    const d = this.store.settings.data;
    return {
      enabled: this.enabled,
      source: this.source,
      ruleCount: this.engine.ruleCount,
      blockedTotal: this.blockedTotal,
      blockedSession: this.blockedSession,
      easyListFetchedAt: d.easyListFetchedAt || 0,
    };
  }

  resetSessionCounter() {
    this.blockedSession = 0;
  }
}

module.exports = { AdBlock };
