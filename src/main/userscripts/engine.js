'use strict';
/**
 * 用户脚本引擎 — 对应 core/scripts 的数据模型与注入语义。
 *
 * - 元数据解析：==UserScript== 头（@name/@namespace/@description/@version/@match/@include/@exclude/@grant/@run-at）
 * - 匹配：@match 按.Chrome match pattern；@include 按 glob（支持 /re/ 与 .tld）
 * - 注入：gm-preload.js 在隔离世界运行脚本，DOCUMENT_START 立即 / END DOMContentLoaded / IDLE load
 * - GM API 与 Android GM 桥同子集：GM_setValue/getValue/deleteValue/listValues、GM_log、
 *   GM_xmlhttpRequest、GM_notification、GM_setClipboard、GM_openInTab、GM_addStyle、unsafeWindow
 */

const crypto = require('crypto');

// Android UserScript.Grant 枚举名 → GM API 名
const GRANT_API = {
  GM_SET_VALUE: 'GM_setValue',
  GM_GET_VALUE: 'GM_getValue',
  GM_XMLHTTP_REQUEST: 'GM_xmlhttpRequest',
  GM_NOTIFICATION: 'GM_notification',
  GM_SET_CLIPBOARD: 'GM_setClipboard',
  GM_OPEN_IN_TAB: 'GM_openInTab',
  GM_ADD_STYLE: 'GM_addStyle',
  GM_LOG: 'GM_log',
  UNSAFE_WINDOW: 'unsafeWindow',
};

/** 解析 ==UserScript== 元数据块 */
function parseMetadata(source) {
  const meta = {
    name: '', namespace: null, description: null, version: null,
    matches: [], includes: [], excludes: [], grants: [], runAt: 'DOCUMENT_END',
  };
  const m = source.match(/\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/);
  if (!m) return meta;
  for (const line of m[1].split(/\r?\n/)) {
    const g = line.match(/^\s*\/\/\s*@(\S+)\s+(.+?)\s*$/);
    if (!g) continue;
    const [, key, value] = g;
    switch (key) {
      case 'name': meta.name = value; break;
      case 'namespace': meta.namespace = value; break;
      case 'description': meta.description = value; break;
      case 'version': meta.version = value; break;
      case 'match': meta.matches.push(value); break;
      case 'include': meta.includes.push(value); break;
      case 'exclude': meta.excludes.push(value); break;
      case 'grant': meta.grants.push(value.trim()); break;
      case 'run-at':
        meta.runAt = { 'document-start': 'DOCUMENT_START', 'document-end': 'DOCUMENT_END', 'document-idle': 'DOCUMENT_IDLE' }[value] || 'DOCUMENT_END';
        break;
    }
  }
  return meta;
}

/** Chrome match pattern（*://*.example.com/path*）→ RegExp */
function matchPatternToRegExp(pattern) {
  if (pattern === '<all_urls>') return /^/;
  const m = pattern.match(/^(\*|https?|ws|wss|file|ftp):\/\/(\*|(?:\*\.)?[^/*]+)(\/.*)$/);
  if (!m) return null;
  const [, scheme, host, path] = m;
  let src = '^';
  src += scheme === '*' ? 'https?' : scheme;
  src += '://';
  if (host === '*') src += '[^/]+';
  else if (host.startsWith('*.')) src += '([^/]*\\.)?' + escapeRe(host.slice(2));
  else src += escapeRe(host);
  src += path.split('*').map(escapeRe).join('.*');
  src += '$';
  try { return new RegExp(src, 'i'); } catch (_) { return null; }
}

/** @include glob → RegExp（支持 /正则/ 与 .tld 通配） */
function includeToRegExp(pattern) {
  if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
    try { return new RegExp(pattern.slice(1, -1), 'i'); } catch (_) { return null; }
  }
  let src = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\.tld\b/g, '\\.[a-z]+');
  if (!pattern.startsWith('*')) src = '^' + src;
  if (!pattern.endsWith('*')) src += '$';
  try { return new RegExp(src, 'i'); } catch (_) { return null; }
}

function escapeRe(s) {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function matchUrl(script, url) {
  const included = script.matches.some((p) => matchPatternToRegExp(p)?.test(url))
    || script.includes.some((p) => includeToRegExp(p)?.test(url));
  if (!included) return false;
  return !script.excludes.some((p) => includeToRegExp(p)?.test(url));
}

class UserScriptEngine {
  constructor({ store }) {
    this.store = store;
    this.pageTokens = new Map(); // webContents id → token（本次导航的 GM 调用凭证）
  }

  /** 给定 URL 应注入的脚本（含 grants 归一化为 Android 枚举名） */
  scriptsForUrl(url, topFrame = true) {
    if (!topFrame || !/^https?:/i.test(url)) return [];
    return this.store
      .listScripts()
      .filter((s) => s.enabled !== false && matchUrl(s, url))
      .map((s) => ({
        id: s.id,
        name: s.name,
        namespace: s.namespace || '',
        version: s.version || '',
        runAt: s.runAt || 'DOCUMENT_END',
        grants: (s.grants || []).filter((g) => GRANT_API[g]),
        source: s.source || '',
      }));
  }

  /** gm-preload 每次导航来取配置（sendSync） */
  onPageConfig(event, { href, topFrame }) {
    const wcId = event.sender.id;
    const token = crypto.randomBytes(12).toString('hex');
    this.pageTokens.set(wcId, token);
    event.returnValue = { token, scripts: this.scriptsForUrl(href, topFrame) };
  }

  /** GM API 调用入口（preload → ipcRenderer.invoke） */
  async onGmCall(deps, event, { token, scriptId, api, args }) {
    if (this.pageTokens.get(event.sender.id) !== token) throw new Error('invalid gm token');
    const script = this.store.getScript(scriptId);
    const namespace = script ? (script.namespace || script.name) : scriptId;
    const { store, tabManager, clipboard, Notification, win } = deps;

    switch (api) {
      case 'GM_setValue':
        store.gmSet(namespace, String(args.key), args.value ?? '');
        return null;
      case 'GM_getValue':
        return store.gmGet(namespace, String(args.key), args.default ?? null);
      case 'GM_deleteValue':
        store.gmDelete(namespace, String(args.key));
        return null;
      case 'GM_listValues':
        return store.gmList(namespace);
      case 'GM_log':
        console.log(`[GM:${script?.name || scriptId}]`, args.message);
        return null;
      case 'GM_setClipboard':
        clipboard.writeText(String(args.text ?? ''));
        return null;
      case 'GM_openInTab': {
        // 跟着调用方走：无痕标签开出来的还是无痕，独立空间的脚本不许把页面开回主空间
        const from = tabManager.tabForWebContents(event.sender.id);
        const tab = tabManager.createTab({
          url: resolveTarget(String(args.url), from?.url),
          background: args.active === false,
          incognito: !!from?.incognito,
          space: from?.space,
        });
        return { tabId: tab.id };
      }
      case 'GM_notification': {
        const from = tabManager.tabForWebContents(event.sender.id);
        const n = new Notification({
          title: String(args.title || script?.name || 'JustBrowse'),
          body: String(args.text || ''),
          silent: !!args.silent,
        });
        n.on('click', () => {
          win?.show();
          win?.focus();
          if (args.onclickUrl) {
            tabManager.createTab({ url: String(args.onclickUrl), incognito: !!from?.incognito, space: from?.space });
          }
        });
        n.show();
        return null;
      }
      case 'GM_xmlhttpRequest': {
        const r = await gmXhr(args);
        return r;
      }
      default:
        throw new Error(`unsupported GM api: ${api}`);
    }
  }
}

/** GM_xmlhttpRequest 主进程代发（绕过页面 CORS，等价 Android OkHttp 代理） */
async function gmXhr(args) {
  const method = String(args.method || 'GET').toUpperCase();
  const url = String(args.url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(args.timeout || 30000, 120000));
  try {
    const res = await fetch(url, {
      method,
      headers: args.headers || undefined,
      body: args.data != null ? (typeof args.data === 'string' ? args.data : JSON.stringify(args.data)) : undefined,
      redirect: args.follow === false ? 'manual' : 'follow',
      signal: controller.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const responseType = args.responseType || 'text';
    let response;
    if (responseType === 'json') {
      try { response = JSON.parse(buf.toString('utf8')); } catch (_) { response = null; }
    } else if (responseType === 'arraybuffer') {
      response = buf.toString('base64');
    } else {
      response = buf.toString('utf8');
    }
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      finalUrl: res.url,
      responseHeaders: Object.fromEntries(res.headers.entries()),
      response,
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

/** GM_openInTab 传相对地址时按调用页面解析；解析不了就原样交给标签层 */
function resolveTarget(url, base) {
  try {
    return new URL(url, base).href;
  } catch (_) {
    return url;
  }
}

module.exports = { UserScriptEngine, parseMetadata, matchUrl, GRANT_API };
