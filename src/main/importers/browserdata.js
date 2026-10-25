'use strict';
/**
 * 从别的浏览器搬数据 —— 只读那一边的文件，绝不写回。
 *
 * 三条通道：
 * - 书签：Chromium 的 `Bookmarks`（JSON，带文件夹树），或任何浏览器都能导的 Netscape 格式 HTML。
 * - 历史：`History`（SQLite）的 urls 表，时间戳是 WebKit 微秒。
 * - 密码：CSV 导入（浏览器自己的「导出密码」）。直接读 `Login Data` 只能数出条数：
 *   Windows 上 Chromium 系的口令值带 v20 前缀 = 应用绑定加密，密钥由浏览器进程专属通道解，
 *   第三方拿 DPAPI 只能取到 v10 那把钥匙；v20 用 AES-GCM 解必然 tag 校验失败。
 *   绕这一层不是导入功能该做的事，所以这里只报「需要你自己导出」。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { open: openSqlite, readTable } = require('./sqlite');

const WEBKIT_EPOCH_OFFSET_MS = 11644473600000; // 1601-01-01 → 1970-01-01
const MAX_DB_BYTES = 256 * 1024 * 1024;

const CANDIDATES = [
  { key: 'BRAVE', label: 'Brave', rel: path.join('BraveSoftware', 'Brave-Browser') },
  { key: 'CHROME', label: 'Chrome', rel: path.join('Google', 'Chrome') },
  { key: 'EDGE', label: 'Edge', rel: path.join('Microsoft', 'Edge') },
  { key: 'CHROMIUM', label: 'Chromium', rel: 'Chromium' },
  { key: 'VIVALDI', label: 'Vivaldi', rel: 'Vivaldi' },
  { key: 'OPERA', label: 'Opera', rel: path.join('Opera Software', 'Opera Stable') },
];

function webkitToMs(t) {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= WEBKIT_EPOCH_OFFSET_MS / 1000) return 0;
  return Math.round(n / 1000 - WEBKIT_EPOCH_OFFSET_MS);
}

function localDataRoot() {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function profileDirs(userDataDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(userDataDir, { withFileTypes: true });
  } catch (_) {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && (/^Default$/.test(e.name) || /^Profile \d+$/.test(e.name)))
    .map((e) => e.name);
}

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

/** Chromium 的 Bookmarks JSON → 扁平条目，folder 用「父/子」路径 */
function readBookmarksJson(file) {
  const data = safeReadJson(file);
  if (!data || !data.roots) return { items: [], folders: 0 };
  const items = [];
  let folders = 0;
  const walk = (node, trail) => {
    for (const child of node.children || []) {
      if (child.type === 'folder') {
        folders += 1;
        walk(child, [...trail, child.name]);
      } else if (child.type === 'url' && /^https?:/i.test(child.url || '')) {
        items.push({
          title: child.name || child.url,
          url: child.url,
          folder: trail.length ? trail.join('/') : null,
          addedAt: webkitToMs(child.date_added) || Date.now(),
        });
      }
    }
  };
  const roots = data.roots;
  for (const [key, label] of [['bookmark_bar', '书签栏'], ['other', '其他书签'], ['synced', '移动设备书签']]) {
    if (roots[key]) walk(roots[key], [label]);
  }
  return { items, folders };
}

const UNESCAPE = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'", '&nbsp;': ' ' };
function unescapeHtml(s) {
  return String(s).replace(/&(#\d+|#x[0-9a-fA-F]+|[a-z]+);/g, (m, g) => {
    if (UNESCAPE[m]) return UNESCAPE[m];
    if (/^#\d+$/.test(g)) return String.fromCodePoint(Number(g.slice(1, -1)));
    if (/^#x[0-9a-f]+$/i.test(g)) return String.fromCodePoint(parseInt(g.slice(2, -1), 16));
    return m;
  });
}

/** Netscape 书签文件（Brave/Chrome/Edge/Firefox 的「导出书签」都是这个格式） */
function parseBookmarksHtml(text) {
  const items = [];
  const stack = [];
  const levels = [];
  let pending = null;
  let folders = 0;
  const clean = (s) => unescapeHtml(String(s).replace(/<!\[CDATA\[|\]\]>/g, '').trim());
  // <DT><H3>名字</H3> 后面跟 <DL>…</DL> 才是这个文件夹的内容；最外层那个 <DL> 是根容器，不算一层
  const re = /<H3>([\s\S]*?)<\/H3>|<A\b([^>]*)>([\s\S]*?)<\/A>|<(\/?)DL>/gi;
  for (const m of String(text).matchAll(re)) {
    if (m[1] !== undefined) {
      pending = clean(m[1]) || '未命名文件夹';
    } else if (m[3] !== undefined) {
      const href = /HREF\s*=\s*["']([^"']+)["']/i.exec(m[2])?.[1];
      if (href && /^https?:/i.test(href)) items.push({ title: clean(m[3]) || href, url: href, folder: stack.join('/') || null });
    } else if (m[4] === '') {
      const pushed = !!pending;
      levels.push(pushed);
      if (pushed) {
        folders += 1;
        stack.push(pending);
        pending = null;
      }
    } else if (levels.length && levels.pop()) {
      stack.pop();
    }
  }
  return { items, folders };
}

function readHistory(file) {
  const st = fs.statSync(file);
  if (st.size > MAX_DB_BYTES) throw new Error(`历史库太大（${Math.round(st.size / 1048576)} MB），不读`);
  const db = openSqlite(file);
  const rows = readTable(db, 'urls');
  const out = [];
  for (const r of rows) {
    const visitedAt = webkitToMs(r.last_visit_time);
    if (!visitedAt || !/^https?:/i.test(String(r.url || ''))) continue;
    out.push({ url: String(r.url), title: String(r.title || r.url), visitedAt, visitCount: Number(r.visit_count) || 1 });
  }
  return out;
}

/** 只数条数、认加密版本，不返回任何口令内容 */
function readLoginSummary(file) {
  try {
    const st = fs.statSync(file);
    if (st.size > MAX_DB_BYTES) return { total: 0, blocked: 0, note: '登录数据太大，未读' };
    const rows = readTable(openSqlite(file), 'logins');
    let appBound = 0;
    let legacy = 0;
    for (const r of rows) {
      const v = Buffer.isBuffer(r.password_value) ? r.password_value.subarray(0, 3).toString('latin1') : '';
      if (v === 'v20') appBound += 1;
      else legacy += 1;
    }
    return { total: rows.length, blocked: appBound, legacy };
  } catch (e) {
    return { total: 0, blocked: 0, error: e.message };
  }
}

/** 浏览器「导出密码」的 CSV：name,origin,username,password */
function parsePasswordsCsv(text) {
  const rows = csvRows(String(text).replace(/^/, ''));
  if (!rows.length) return { items: [], skipped: 0 };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (names) => head.findIndex((h) => names.includes(h));
  const iOrigin = idx(['origin', 'url', '登录网址', '网址']);
  const iUser = idx(['username', 'user name', '用户名']);
  const iPass = idx(['password', '密码']);
  const iName = idx(['name', 'action', '站点名称', '站点']);
  if (iOrigin < 0 || iPass < 0) return { items: [], skipped: rows.length - 1, error: '表头里找不到 origin/password 列' };
  const items = [];
  let skipped = 0;
  for (const r of rows.slice(1)) {
    const origin = (r[iOrigin] || '').trim();
    const password = r[iPass] ?? '';
    if (!origin || !password) { skipped += 1; continue; }
    let host = origin.replace(/^https?:\/\//i, '').split('/')[0];
    if (!host || host.includes(' ')) { skipped += 1; continue; }
    items.push({
      origin: host,
      title: (iName >= 0 && r[iName]) ? r[iName].trim() : host,
      username: (iUser >= 0 ? r[iUser] : '').trim(),
      password,
    });
  }
  return { items, skipped };
}

function csvRows(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    if (ch === '\r') continue;
    field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c !== ''));
}

/** 扫一遍本机装过的 Chromium 系浏览器，返回每个档案的可导条目 */
function scanProfiles() {
  const root = localDataRoot();
  const found = [];
  for (const c of CANDIDATES) {
    const userData = path.join(root, c.rel, 'User Data');
    if (!fs.existsSync(userData)) continue;
    for (const p of profileDirs(userData)) {
      const dir = path.join(userData, p);
      const entry = {
        id: `${c.key}|${p}`,
        browser: c.label,
        browserKey: c.key,
        profile: p,
        dir,
        bookmarks: { count: 0, folders: 0, file: path.join(dir, 'Bookmarks'), ok: false },
        history: { count: 0, file: path.join(dir, 'History'), ok: false },
        passwords: { count: 0, appBound: 0, file: path.join(dir, 'Login Data') },
      };
      try {
        if (fs.existsSync(entry.bookmarks.file)) {
          const bm = readBookmarksJson(entry.bookmarks.file);
          entry.bookmarks.count = bm.items.length;
          entry.bookmarks.folders = bm.folders;
          entry.bookmarks.ok = true;
        }
      } catch (_) { /* 读不了就当没有 */ }
      try {
        if (fs.existsSync(entry.history.file)) {
          entry.history.count = readHistory(entry.history.file).length;
          entry.history.ok = true;
        }
      } catch (_) { /* 同上 */ }
      try {
        if (fs.existsSync(entry.passwords.file)) {
          const s = readLoginSummary(entry.passwords.file);
          entry.passwords.count = s.total;
          entry.passwords.appBound = s.blocked;
          entry.passwords.error = s.error;
        }
      } catch (_) { /* 同上 */ }
      found.push(entry);
    }
  }
  return found;
}

/**
 * 从一个档案读书签 + 历史。密码一律不在这里出（见文件头注释）。
 * 读的是源文件的当下快照，不做任何写入。
 */
function readProfile(entry) {
  const out = { bookmarks: { items: [], folders: 0 }, history: [], passwords: { count: 0, appBound: 0 } };
  if (entry.bookmarks.ok) out.bookmarks = readBookmarksJson(entry.bookmarks.file);
  if (entry.history.ok) out.history = readHistory(entry.history.file);
  out.passwords = readLoginSummary(entry.passwords.file);
  return out;
}

function readBookmarkFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (/<NETSCAPE-Bookmark-file-1/i.test(text) || /<DL>/i.test(text)) return parseBookmarksHtml(text);
  const json = safeReadJson(file);
  if (json && json.roots) return readBookmarksJson(file);
  throw new Error('这个文件既不是书签 HTML，也不是 Chromium 的 Bookmarks JSON');
}

module.exports = {
  scanProfiles,
  readProfile,
  readBookmarksJson,
  parseBookmarksHtml,
  parsePasswordsCsv,
  readHistory,
  readLoginSummary,
  readBookmarkFile,
  webkitToMs,
  newId: () => crypto.randomUUID(),
};
