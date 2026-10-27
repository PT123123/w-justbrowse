'use strict';
/**
 * 媒体嗅探 —— 收集「这个标签里能直接拿到手播/下载的视频地址」。
 *
 * 与 Android 端 VideoSniffer 同一份语义（去 blob:/data:、去重、片名/封面/时长/格式），
 * 但比它多一条来路：PC 上有 session.webRequest，所以
 *  - 网络层（onHeadersReceived）：看每条响应的 URL、resourceType、Content-Type、Content-Length。
 *    MSE 播放器（B 站/YouTube 那类）给 <video> 挂的是 blob:，DOM 侧永远读不到，
 *    这类只能靠网络层抓到清单地址。关了 JavaScript 的标签同样靠这条。
 *  - 页面层（executeJavaScript）：读 DOM 里的 <video>/<source> 与 performance resource 条目，
 *    顺带带上片名、封面、时长。
 *
 * 结果只在内存里，按标签 id 存；主框架换页就清一次（无痕标签因此天然不落盘）。
 */

const HLS_EXT = /\.(m3u8|m3u)(\?|#|$)/i;
const DASH_EXT = /\.mpd(\?|#|$)/i;
/** 直链文件后缀；.ts 单列（见 classify 里的分段过滤） */
const FILE_EXT = /\.(mp4|m4v|webm|ogg|ogv|ogm|opus|mp3|m4a|aac|flv|mkv|mov|avi|wmv|3gp)(\?|#|$)/i;
const TS_EXT = /(\.ts|\.m2ts|\.mp2t)(\?|#|$)/i;

/** Chromium 的 <video> 能直接播的后缀（其余给「用系统播放器打开 / 下载」） */
const NATIVE = new Set(['mp4', 'm4v', 'webm', 'ogg', 'ogv', 'ogm', 'opus', 'mp3', 'm4a', 'aac', '3gp']);

const MAX_ITEMS_PER_TAB = 300;

class MediaSniffer {
  constructor({ store, win }) {
    this.store = store;
    this.win = win;
    /** tabId → { pageUrl, pageTitle, items: Map<url, rec>, timer } */
    this.states = new Map();
  }

  get enabled() {
    return this.store.settings.data.mediaSniffing !== false;
  }

  stateFor(tab) {
    let st = this.states.get(tab.id);
    if (!st) {
      st = { pageUrl: tab.url, pageTitle: '', items: new Map(), timer: null };
      this.states.set(tab.id, st);
    }
    return st;
  }

  /** 主框架真的换页了：上一份清单作废 */
  reset(tab, pageUrl) {
    const st = this.states.get(tab.id);
    if (st) {
      st.items.clear();
      st.pageUrl = pageUrl || st.pageUrl;
      st.pageTitle = '';
    } else {
      this.states.set(tab.id, { pageUrl: pageUrl || '', pageTitle: '', items: new Map(), timer: null });
    }
    this.scheduleNotify(tab);
  }

  dropTab(tabId) {
    const st = this.states.get(tabId);
    if (st?.timer) clearTimeout(st.timer);
    this.states.delete(tabId);
  }

  /** 设置里关掉嗅探：已经收集的一律作废 */
  clearAll() {
    for (const st of this.states.values()) if (st.timer) clearTimeout(st.timer);
    this.states.clear();
  }

  /** ===== 网络层 ===== */

  /**
   * @param {Electron.OnBeforeRequestListenerDetails} details
   * @param {object} tab
   */
  observeResponse(details, tab) {
    if (!this.enabled || !tab) return;
    const code = details.statusCode || 0;
    if (code && !(code >= 200 && code < 400)) return;
    const headers = details.responseHeaders || {};
    const contentType = firstHeader(headers, 'content-type');
    const info = classify(details.url, details.resourceType, contentType);
    if (!info) return;
    const st = this.stateFor(tab);
    st.pageUrl = st.pageUrl || tab.url;
    const bytes = Number(firstHeader(headers, 'content-length')) || 0;
    this.record(tab, {
      url: details.url,
      format: info.format,
      kind: info.kind,
      playable: info.playable,
      bytes,
      viaNetwork: true,
      name: st.pageTitle || tab.title || '',
      nameIsPageGuess: true,
      host: hostOf(details.url),
    });
  }

  /** ===== 页面层 ===== */

  /** 在页面里跑一次扫描；返回条数（关脚本/已销毁时给 0，不当错误） */
  async scan(tab) {
    const wc = tab?.view?.webContents;
    if (!wc || wc.isDestroyed() || !this.enabled) return 0;
    if (!/^https?:/i.test(wc.getURL() || tab.url || '')) return 0;
    let raw;
    try {
      raw = await wc.executeJavaScript(DOM_SCAN_JS, true);
    } catch (_) {
      return 0; // 关了 JavaScript / 页面正在重载 / 帧已销毁
    }
    const list = typeof raw === 'string' ? safeJson(raw) : Array.isArray(raw) ? raw : [];
    const st = this.stateFor(tab);
    st.pageUrl = wc.getURL() || tab.url || st.pageUrl;
    st.pageTitle = wc.getTitle() || tab.title || '';
    let added = 0;
    for (const it of list) {
      const url = String(it?.u || '').trim();
      if (!url || /^(blob|data):/i.test(url)) continue;
      let abs;
      try { abs = new URL(url, st.pageUrl).href; } catch (_) { continue; }
      // 只有媒体元素自己挂着的地址才按「媒体请求」判，`.ts` 分片只在其中算一条；
      // 资源计时里那些是分片刷屏，收了清单就没法看
      const kindHint = it?.w === 'el' ? 'media' : 'resource';
      const info = classify(abs, kindHint, null);
      if (!info) continue;
      const before = st.items.has(abs);
      const elName = String(it.n || '').trim();
      this.record(tab, {
        url: abs,
        format: info.format,
        kind: info.kind,
        playable: info.playable,
        name: elName || st.pageTitle,
        nameIsPageGuess: !elName,
        poster: absFrom(it.p, st.pageUrl),
        durationSeconds: Number.isFinite(it.d) && it.d > 0 ? it.d : null,
        viaNetwork: false,
        host: hostOf(abs),
      });
      if (!before) added++;
    }
    this.scheduleNotify(tab);
    return added;
  }

  /** ===== 合并与产出 ===== */

  record(tab, rec) {
    const st = this.stateFor(tab);
    const old = st.items.get(rec.url);
    if (old) {
      if (rec.viaNetwork) old.viaNetwork = true;
      // 页面层带来的片名/封面/时长补上网络层那条的空缺；「拿页面标题当片名」的那份可以被真片名顶掉
      if (rec.name && (!old.name || old.nameIsPageGuess)) {
        old.name = rec.name;
        old.nameIsPageGuess = !!rec.nameIsPageGuess;
      }
      if (rec.poster && !old.poster) old.poster = rec.poster;
      if (rec.durationSeconds && !old.durationSeconds) old.durationSeconds = rec.durationSeconds;
      if (rec.bytes && !old.bytes) old.bytes = rec.bytes;
      old.seenAt = Date.now();
      return;
    }
    if (st.items.size >= MAX_ITEMS_PER_TAB) return;
    st.items.set(rec.url, {
      url: rec.url,
      format: rec.format,
      kind: rec.kind,
      playable: rec.playable,
      name: rec.name || '',
      nameIsPageGuess: !!rec.nameIsPageGuess,
      poster: rec.poster || null,
      durationSeconds: rec.durationSeconds || null,
      bytes: rec.bytes || 0,
      viaNetwork: !!rec.viaNetwork,
      host: rec.host || hostOf(rec.url),
      seenAt: Date.now(),
    });
    this.scheduleNotify(tab);
  }

  /** 标签当前嗅到的清单（按出现顺序） */
  list(tabId) {
    const st = this.states.get(tabId);
    if (!st) return { items: [], pageUrl: '', pageTitle: '' };
    return {
      items: [...st.items.values()].map((x) => ({
        ...x,
        durationLabel: durationLabel(x.durationSeconds),
        displayName: displayName(x),
        bytesLabel: x.bytes ? fmtBytes(x.bytes) : '',
      })),
      pageUrl: st.pageUrl,
      pageTitle: st.pageTitle,
    };
  }

  scheduleNotify(tab) {
    const st = this.states.get(tab.id);
    if (!st) return;
    if (st.timer) return;
    st.timer = setTimeout(() => {
      st.timer = null;
      this.notify(tab);
    }, 250);
  }

  /** 只推当前活动标签的清单：顶栏徽标与嗅探页都看这一份 */
  notify(tab) {
    if (!this.win || this.win.isDestroyed()) return;
    const payload = this.list(tab.id);
    payload.tabId = tab.id;
    this.win.webContents.send('sniff:state', payload);
  }

  /** 切标签 / 页面变动时让 renderer 拿到最新一份（不必等网络事件） */
  pushActive(tab) {
    if (tab) this.notify(tab);
  }
}

/** 一条 URL 到底是不是「可到手」的视频；不是就返回 null */
function classify(url, resourceType, contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (HLS_EXT.test(url) || /mpegurl/.test(ct)) return { format: 'HLS', kind: 'hls', playable: false };
  if (DASH_EXT.test(url) || /dash\+xml/.test(ct)) return { format: 'DASH', kind: 'dash', playable: false };
  // 分片先判：它们十有八九带 video/mp2t 这类响应头，晚一步就会被下面那条按「可取用的视频」收进来，
  // 一个 HLS 页面刷几百条分片，清单就没法看了。只有页面自己拿它当媒体元素时才值得留一条。
  if (TS_EXT.test(url) || /mpegts|mp2t/.test(ct)) {
    return resourceType === 'media' ? { format: 'TS', kind: 'file', playable: false } : null;
  }
  if (FILE_EXT.test(url)) {
    const format = extOf(url);
    return { format: format.toUpperCase(), kind: 'file', playable: NATIVE.has(format) };
  }
  if (ct.startsWith('video/')) {
    const f = (/video\/([\w.+-]+)/.exec(ct) || [, '']) [1].replace(/[.+_-]/g, '') || 'video';
    return { format: f.toUpperCase(), kind: 'file', playable: NATIVE.has(f) };
  }
  if (resourceType === 'media') return { format: '视频', kind: 'file', playable: true };
  return null;
}

function extOf(url) {
  const path = String(url).split('?')[0].split('#')[0];
  const dot = path.lastIndexOf('.');
  if (dot < 0) return '';
  const ext = path.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : '';
}

function firstHeader(headers, name) {
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v;
  }
  return '';
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return ''; }
}

/** 页面里的封面/预览常写相对路径，不补成绝对地址就只是张裂图 */
function absFrom(raw, baseUrl) {
  const s = String(raw || '').trim();
  if (!s || /^(blob|data):/i.test(s)) return null;
  if (/^https?:/i.test(s)) return s;
  try {
    const u = new URL(s, baseUrl);
    return /^https?:/i.test(u.href) ? u.href : null;
  } catch (_) {
    return null;
  }
}

/** 展示名：片名 > URL 文件名（解码后）> 完整 URL */
function displayName(rec) {
  const n = String(rec.name || '').trim();
  if (n) return n;
  const raw = String(rec.url).split('?')[0].split('#')[0].split('/').pop() || '';
  if (!raw) return rec.url;
  try { return decodeURIComponent(raw); } catch (_) { return raw; }
}

function durationLabel(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

function fmtBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function safeJson(text) {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

/**
 * 页面侧扫描：DOM 里的 video/source + resource timing。
 * 与 Android SNIFF_JS 同一套取值次序（currentSrc > src > source > resource），
 * 补了 <audio>（播客/音乐页）与 srcset 之外的 src，blob:/data: 一律当场丢掉。
 */
const DOM_SCAN_JS = `(function(){
  var out = [], seen = {};
  var pageTitle = (document.title || '').trim();
  var posterFallback = null;
  try {
    var og = document.querySelector('meta[property="og:image"], meta[name="twitter:image"], link[rel~="image_src"]');
    if (og) posterFallback = og.getAttribute('content') || og.getAttribute('href') || null;
  } catch (e) {}
  function push(u, v, w) {
    if (!u) return;
    u = ('' + u).trim();
    if (!u || /^(blob|data):/i.test(u)) return;
    if (seen[u]) return;
    seen[u] = 1;
    var n = '', p = posterFallback, d = null;
    if (v) {
      try { n = (v.getAttribute('title') || '').trim(); } catch (e) {}
      try { p = v.getAttribute('poster') || p; } catch (e) {}
      try { if (isFinite(v.duration) && v.duration > 0) d = v.duration; } catch (e) {}
    }
    if (!n) n = pageTitle;
    // w = 这条是从哪儿看到的：el = 媒体元素（可以直接喂给播放器），res = 资源计时（MSE 的分片全在这儿）
    out.push({ u: u, n: n, p: p, d: d, w: w || 'res' });
  }
  var tags = document.querySelectorAll('video, audio');
  for (var i = 0; i < tags.length; i++) {
    var v = tags[i];
    push(v.currentSrc, v, 'el');
    push(v.getAttribute('src'), v, 'el');
    var ss = v.querySelectorAll('source');
    for (var j = 0; j < ss.length; j++) push(ss[j].getAttribute('src'), v, 'el');
  }
  var sAll = document.querySelectorAll('source[src]');
  for (var k = 0; k < sAll.length; k++) push(sAll[k].getAttribute('src'), null, 'el');
  try {
    var res = performance.getEntriesByType('resource');
    var re = /\.(m3u8|mpd|mp4|webm|ogv|ogg|mov|flv|m4v|ts)(\\?|#|$)/i;
    for (var n = 0; n < res.length; n++) if (re.test(res[n].name)) push(res[n].name, null);
  } catch (e) {}
  return out;
})()`;

module.exports = { MediaSniffer, classify, displayName, durationLabel };
