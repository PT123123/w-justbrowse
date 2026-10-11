'use strict';
/**
 * EasyList / ABP 规则解析与匹配 — core/adblock EasyListParser + FilterRule + AdBlockEngine 的等价实现。
 *
 * 支持子集（与 Android 端一致）：
 * - 网络规则：||domain^、|anchor、尾部|、* 通配、^ 分隔符、$options（类型/第三方/domain=）
 * - 例外规则：@@...
 * - 元素隐藏：##sel、domain##sel、#@# 例外、#?# 按 ## 处理
 */

const RESOURCE_TYPES = new Set([
  'script', 'image', 'stylesheet', 'object', 'xmlhttprequest',
  'document', 'subdocument', 'media', 'font', 'other', 'ping', 'websocket',
]);

// Electron resourceType → ABP 选项名
const ELECTRON_TYPE_MAP = {
  mainFrame: 'document',
  subFrame: 'subdocument',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  font: 'font',
  object: 'object',
  media: 'media',
  xhr: 'xmlhttprequest',
  ping: 'ping',
  webSocket: 'websocket',
  other: 'other',
};

function escapeRegExp(s) {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/** ABP 模式 → RegExp 源（不支持 /re/ 形式时返回 null） */
function patternToRegExp(pattern) {
  if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
    try { return new RegExp(pattern.slice(1, -1), 'i'); } catch (_) { return null; }
  }
  let src = '';
  let i = 0;
  if (pattern.startsWith('||')) {
    src += '^[a-z][a-z0-9+.-]*://([^/?#]*\\.)?';
    i = 2;
  } else if (pattern.startsWith('|')) {
    src += '^';
    i = 1;
  }
  const endAnchor = pattern.length > i && pattern.endsWith('|');
  const body = pattern.slice(i, endAnchor ? pattern.length - 1 : undefined);
  const startSlash = pattern.startsWith('/') && !pattern.startsWith('||');
  for (const ch of body) {
    if (ch === '*') src += '.*';
    else if (ch === '^') src += '([:/?&#]|$)';
    else src += escapeRegExp(ch);
  }
  if (endAnchor) src += '$';
  try { return new RegExp(src, 'i'); } catch (_) { return null; }
}

class FilterEngine {
  constructor() {
    this.networkRules = [];   // { regExp, types, thirdParty (true/false/any), domains, notDomains }
    this.exceptions = [];     // 同上，@@ 规则
    this.cosmeticGlobal = [];
    this.cosmeticByDomain = new Map(); // domain → [selector]
    this.cosmeticException = new Set(); // 全局例外选择器
    this.ruleCount = 0;
  }

  load(rulesText) {
    this.networkRules = [];
    this.exceptions = [];
    this.cosmeticGlobal = [];
    this.cosmeticByDomain = new Map();
    this.cosmeticException = new Set();
    for (const rawLine of String(rulesText).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('!') || line.startsWith('[Adblock')) continue;
      this.ruleCount++;
      if (line.includes('##') || line.includes('#@#') || line.includes('#?#')) {
        this.addCosmetic(line);
      } else if (line.startsWith('@@')) {
        this.addNetwork(line.slice(2), this.exceptions);
      } else {
        this.addNetwork(line, this.networkRules);
      }
    }
  }

  addCosmetic(line) {
    let domainsPart = '';
    let body = line;
    let isException = false;
    const atIdx = line.indexOf('#@#');
    if (atIdx >= 0) {
      domainsPart = line.slice(0, atIdx);
      body = line.slice(atIdx + 3);
      isException = true;
    } else {
      const idx = line.search(/##|#\?#/);
      domainsPart = line.slice(0, idx);
      body = line.slice(idx).replace(/^#\?#/, '##').replace(/^##/, '');
    }
    body = body.trim();
    if (!body || body.length > 500) return;
    const domains = domainsPart ? domainsPart.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean) : [];
    if (isException) {
      if (!domains.length) this.cosmeticException.add(body);
      return; // 域名级隐藏例外从简处理（EasyList 中占比极小）
    }
    if (!domains.length) {
      this.cosmeticGlobal.push(body);
    } else {
      for (const d of domains) {
        if (d.startsWith('~')) continue;
        if (!this.cosmeticByDomain.has(d)) this.cosmeticByDomain.set(d, []);
        this.cosmeticByDomain.get(d).push(body);
      }
    }
  }

  addNetwork(rule, bucket) {
    let body = rule;
    let options = '';
    const dollar = rule.lastIndexOf('$');
    if (dollar > 0 && rule.indexOf('?') < dollar) {
      body = rule.slice(0, dollar);
      options = rule.slice(dollar + 1).toLowerCase();
    }
    const regExp = patternToRegExp(body);
    if (!regExp) return;

    const entry = { regExp, types: null, thirdParty: 'any', domains: [], notDomains: [] };
    if (options) {
      for (const opt of options.split(',')) {
        const negated = opt.startsWith('~');
        const name = negated ? opt.slice(1) : opt;
        if (name === 'third-party') entry.thirdParty = negated ? 'first' : 'third';
        else if (name === 'first-party') entry.thirdParty = negated ? 'third' : 'first';
        else if (name.startsWith('domain=')) {
          for (const d of name.slice(7).split('|')) {
            if (d.startsWith('~')) entry.notDomains.push(d.slice(1));
            else entry.domains.push(d);
          }
        } else if (RESOURCE_TYPES.has(name)) {
          if (entry.types === null) entry.types = new Set();
          if (negated) {
            // ~type：全类型减去该类型（从常用集合起步）
            if (entry.types.size === 0) {
              for (const t of RESOURCE_TYPES) entry.types.add(t);
            }
            entry.types.delete(name);
          } else {
            entry.types.add(name);
          }
        }
      }
    }
    bucket.push(entry);
  }

  /** 网络请求是否应被拦截 */
  shouldBlock(url, resourceType, { originDomain = '' } = {}) {
    if (!/^https?:/i.test(url)) return false;
    const abpType = ELECTRON_TYPE_MAP[resourceType] || 'other';
    const host = hostOf(url);
    const third = originDomain ? (hostOf(originDomain) !== host ? 'third' : 'first') : 'any';

    for (const ex of this.exceptions) {
      if (matchEntry(ex, url, abpType, third, host)) return false;
    }
    for (const rule of this.networkRules) {
      if (matchEntry(rule, url, abpType, third, host)) return true;
    }
    return false;
  }

  /** 元素隐藏 CSS（general + 命中当前页面域名的规则） */
  cssForDomain(domain) {
    const parts = [...this.cosmeticGlobal];
    if (domain) {
      const d = domain.toLowerCase();
      for (const [key, sels] of this.cosmeticByDomain) {
        if (d === key || d.endsWith('.' + key)) parts.push(...sels);
      }
    }
    const hidden = parts.filter((s) => !this.cosmeticException.has(s));
    if (!hidden.length) return '';
    // 每条独立包裹，单条非法不影响其他规则
    return hidden.map((s) => `${s}{display:none !important}`).join('\n');
  }
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}

function matchEntry(entry, url, abpType, third, host) {
  if (entry.types && !entry.types.has(abpType)) return false;
  if (entry.thirdParty !== 'any' && entry.thirdParty !== third) return false;
  if (entry.domains.length && !entry.domains.some((d) => host === d || host.endsWith('.' + d))) return false;
  if (entry.notDomains.some((d) => host === d || host.endsWith('.' + d))) return false;
  return entry.regExp.test(url);
}

module.exports = { FilterEngine, patternToRegExp };
