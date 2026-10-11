'use strict';
/**
 * JustBrowse PC — chrome UI 渲染层。
 * 职责：标签条 / 工具栏 / 地址栏与联想 / 菜单 / 查找条 / 内部页（主页·历史·书签·密码·脚本·同步·设置·下载·关于）。
 * 网页内容由主进程的 WebContentsView 绘制，内部页渲染在 #internal-page。
 */

const jbi = window.jb;
const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const INTERNAL_PREFIX = 'jb://';

/** 与 Android DefaultSites.kt 一致的默认站点 */
const DEFAULT_SITES = [
  ['百度', 'https://www.baidu.com'], ['哔哩哔哩', 'https://www.bilibili.com'], ['GitHub', 'https://github.com'],
  ['知乎', 'https://www.zhihu.com'], ['微博', 'https://weibo.com'], ['淘宝', 'https://www.taobao.com'],
  ['京东', 'https://www.jd.com'], ['抖音', 'https://www.douyin.com'], ['微信', 'https://weixin.qq.com'],
  ['QQ', 'https://www.qq.com'], ['网易', 'https://www.163.com'], ['搜狐', 'https://www.sohu.com'],
  ['新浪', 'https://www.sina.com.cn'], ['豆瓣', 'https://www.douban.com'], ['小红书', 'https://www.xiaohongshu.com'],
  ['美团', 'https://www.meituan.com'], ['高德地图', 'https://www.amap.com'], ['携程', 'https://www.ctrip.com'],
  ['CSDN', 'https://www.csdn.net'], ['掘金', 'https://juejin.cn'], ['V2EX', 'https://www.v2ex.com'],
  ['Stack Overflow', 'https://stackoverflow.com'], ['YouTube', 'https://www.youtube.com'], ['Reddit', 'https://www.reddit.com'],
  ['Wikipedia', 'https://zh.wikipedia.org'], ['Google', 'https://www.google.com'], ['Bing', 'https://www.bing.com'],
];

const ENGINE_LABEL = { GOOGLE: '谷歌', BING: '必应', DUCKDUCKGO: 'DuckDuckGo', BAIDU: '百度' };

/** ===== 全局状态 ===== */

const state = {
  tabs: [],
  activeId: null,
  settings: null,
  appInfo: null,
  history: [],
  bookmarks: [],
  sync: null,
  downloads: [],
  fullscreen: false,
  dropdownOpen: false,
  findOpen: false,
  zoom: 1,
};

let activePage = 'home'; // 当前内部页（供数据刷新判断）

/** ===== 主题 ===== */

function applyTheme() {
  const s = state.settings;
  const dark = s?.themeMode === 'DARK' || (s?.themeMode === 'SYSTEM' && s?.shouldUseDarkColors);
  document.body.classList.toggle('dark', !!dark);
  document.body.classList.toggle('amoled', !!dark && s?.darkThemeVariant === 'AMOLED');
}

/** ===== 布局上报（主进程据此摆放 WebContentsView） ===== */

const chromeEl = $('#chrome');
function reportLayout() {
  const h = state.fullscreen ? 0 : chromeEl.offsetHeight;
  jbi.invoke('chrome:layout', { height: h });
}
new ResizeObserver(reportLayout).observe(chromeEl);

/** ===== Tab 条 ===== */

function renderTabstrip() {
  const strip = $('#tabstrip');
  strip.innerHTML = '';
  for (const t of state.tabs) {
    const tab = el('div', `tab${t.id === state.activeId ? ' active' : ''}${t.incognito ? ' incognito' : ''}`);
    const icon = el('img', 't-icon');
    if (t.loading) {
      const spinner = el('div', 't-icon');
      spinner.textContent = '◌';
      spinner.style.cssText = 'text-align:center;color:var(--primary);animation:spin 1s linear infinite';
      tab.appendChild(spinner);
    } else {
      icon.src = t.favicon || faviconFallback(t);
      icon.onerror = () => { icon.src = faviconFallback(t); };
      tab.appendChild(icon);
    }
    tab.appendChild(el('span', 't-title', esc(t.title || t.url)));
    if (t.incognito) tab.appendChild(el('span', 't-badge', '无痕'));
    if (t.muted) tab.appendChild(el('span', 't-badge', '🔇'));
    const close = el('button', 't-close', '✕');
    close.title = '关闭标签页';
    close.onclick = (e) => { e.stopPropagation(); jbi.invoke('tabs:action', { cmd: 'close', id: t.id }); };
    tab.appendChild(close);
    tab.onclick = () => jbi.invoke('tabs:action', { cmd: 'activate', id: t.id });
    tab.onauxclick = (e) => { if (e.button === 1) jbi.invoke('tabs:action', { cmd: 'close', id: t.id }); };
    strip.appendChild(tab);
  }
}

function faviconFallback(t) {
  const u = t.url || '';
  if (u.startsWith(INTERNAL_PREFIX)) {
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(
      `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect width='16' height='16' rx='4' fill='%233370ff'/><text x='8' y='12' font-size='10' fill='white' text-anchor='middle'>J</text></svg>`);
  }
  const ch = (t.title || '网').trim()[0] || '网';
  const hue = [...(t.title || u)].reduce((a, c) => a + c.charCodeAt(0), 0) % 360;
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect width='16' height='16' rx='4' fill='hsl(${hue},55%,55%)'/><text x='8' y='12' font-size='10' fill='white' text-anchor='middle'>${ch}</text></svg>`);
}

// 旋转动画
const style = document.createElement('style');
style.textContent = '@keyframes spin{to{transform:rotate(360deg)}}';
document.head.appendChild(style);

/** ===== 工具栏 / 地址栏 ===== */

function activeTab() {
  return state.tabs.find((t) => t.id === state.activeId);
}

function isInternal(tab) {
  return tab && String(tab.url).startsWith(INTERNAL_PREFIX);
}

function renderToolbar() {
  const t = activeTab();
  const isInternalPage = isInternal(t);
  $('#btn-back').disabled = isInternalPage || !t?.canBack;
  $('#btn-forward').disabled = isInternalPage || !t?.canForward;
  $('#btn-reload').textContent = t?.loading ? '✕' : '⟳';
  $('#loading-bar').hidden = !t?.loading;

  const addr = $('#address');
  if (document.activeElement !== addr) {
    addr.value = displayUrl(t);
  }
  const starred = t && /^https?:/i.test(t.url) && state.bookmarks.some((b) => b.url === t.url);
  $('#btn-star').classList.toggle('starred', !!starred);
  $('#btn-star').textContent = starred ? '★' : '☆';
  $('#btn-star').disabled = !t || !/^https?:/i.test(t.url || '');
  $('#addr-icon').textContent = isInternalPage ? '🏠' : (/^https:/i.test(t?.url || '') ? '🔒' : '⚠️');
}

function displayUrl(t) {
  if (!t) return '';
  if (isInternal(t)) {
    const name = t.url.slice(INTERNAL_PREFIX.length).split('/')[0];
    return { home: '', history: 'justbrowse://历史', bookmarks: 'justbrowse://书签', passwords: 'justbrowse://密码', scripts: 'justbrowse://脚本', sync: 'justbrowse://同步', settings: 'justbrowse://设置', downloads: 'justbrowse://下载', about: 'justbrowse://关于' }[name] ?? t.url;
  }
  return t.url === 'about:blank' ? '' : t.url;
}

function navigateActive(url) {
  const t = activeTab();
  if (!t) return;
  jbi.invoke('tabs:action', { cmd: 'navigate', id: t.id, url });
}

/** 地址联想 */
const addrInput = $('#address');
const dropdown = $('#addr-dropdown');
let suggestionItems = [];
let sugIndex = -1;

async function updateSuggestions(q) {
  const query = q.trim().toLowerCase();
  suggestionItems = [];
  if (query) {
    suggestionItems.push({ type: 'search', text: q, label: q, sub: `在 ${ENGINE_LABEL[state.settings?.searchEngine] || '必应'} 中搜索`, icon: '🔍' });
    const histMatch = state.history.filter((h) => (h.title || '').toLowerCase().includes(query) || h.url.toLowerCase().includes(query)).slice(0, 5);
    for (const h of histMatch) suggestionItems.push({ type: 'url', label: h.title || h.url, sub: h.url, icon: '🕘' });
    const siteMatch = DEFAULT_SITES.filter(([name, url]) => name.toLowerCase().includes(query) || url.toLowerCase().includes(query)).slice(0, 3);
    for (const [name, url] of siteMatch) suggestionItems.push({ type: 'url', label: name, sub: url, icon: '⭐' });
    if (/^https?:\/\//i.test(q) || /^[\w-]+(\.[\w-]+)+/.test(q)) {
      suggestionItems.push({ type: 'url', label: q, sub: '打开网址', icon: '🌐' });
    }
  } else {
    for (const h of state.history.slice(0, 8)) {
      suggestionItems.push({ type: 'url', label: h.title || h.url, sub: h.url, icon: '🕘' });
    }
  }
  renderDropdown();
}

function renderDropdown() {
  dropdown.innerHTML = '';
  sugIndex = -1;
  if (!suggestionItems.length) {
    closeDropdown();
    return;
  }
  suggestionItems.forEach((item, i) => {
    const row = el('button', 'addr-item');
    row.innerHTML = `<span class="a-icon">${item.icon}</span><span class="a-main">${esc(item.label)}</span><span class="a-sub">${esc(item.sub || '')}</span>`;
    row.onmouseenter = () => { sugIndex = i; highlightSug(); };
    row.onclick = () => {
      closeDropdown();
      addrInput.value = item.type === 'search' ? item.text : item.sub || item.label;
      navigateActive(addrInput.value);
    };
    dropdown.appendChild(row);
  });
  dropdown.hidden = false;
  state.dropdownOpen = true;
  reportLayout();
}

function highlightSug() {
  [...dropdown.children].forEach((c, i) => c.classList.toggle('hover', i === sugIndex));
}

function closeDropdown() {
  if (dropdown.hidden) return;
  dropdown.hidden = true;
  state.dropdownOpen = false;
  reportLayout();
}

addrInput.addEventListener('focus', () => {
  addrInput.select();
  updateSuggestions(addrInput.value === displayUrl(activeTab()) ? '' : addrInput.value);
});
addrInput.addEventListener('input', () => updateSuggestions(addrInput.value));
addrInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' && suggestionItems.length) {
    e.preventDefault();
    sugIndex = (sugIndex + 1) % suggestionItems.length;
    highlightSug();
  } else if (e.key === 'ArrowUp' && suggestionItems.length) {
    e.preventDefault();
    sugIndex = (sugIndex - 1 + suggestionItems.length) % suggestionItems.length;
    highlightSug();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    closeDropdown();
    navigateActive(addrInput.value.trim());
    addrInput.blur();
  } else if (e.key === 'Escape') {
    closeDropdown();
    addrInput.value = displayUrl(activeTab());
    addrInput.blur();
  }
});
addrInput.addEventListener('blur', () => setTimeout(() => { closeDropdown(); renderToolbar(); }, 150));

$('#btn-back').onclick = () => jbi.invoke('tabs:action', { cmd: 'back' });
$('#btn-forward').onclick = () => jbi.invoke('tabs:action', { cmd: 'forward' });
$('#btn-reload').onclick = () => {
  const t = activeTab();
  if (!t) return;
  jbi.invoke('tabs:action', { cmd: t.loading ? 'stop' : 'reload' });
  if (isInternal(t)) renderInternalPage(t.url);
};
$('#btn-newtab').onclick = () => jbi.invoke('tabs:action', { cmd: 'new' });
$('#btn-star').onclick = toggleBookmark;

async function toggleBookmark() {
  const t = activeTab();
  if (!t || !/^https?:/i.test(t.url)) return;
  const existing = state.bookmarks.find((b) => b.url === t.url);
  if (existing) {
    await jbi.invoke('bookmarks:remove', { id: existing.id });
    toast('已从书签移除');
  } else {
    await jbi.invoke('bookmarks:add', { url: t.url, title: t.title || t.url });
    toast('已添加书签');
  }
  await refreshData();
}

/** ===== 菜单 ===== */

const menuPanel = $('#menu-panel');
$('#btn-menu').onclick = () => {
  menuPanel.hidden = !menuPanel.hidden;
  if (!menuPanel.hidden) refreshZoomLabel();
  reportLayout();
};
document.addEventListener('click', (e) => {
  if (!menuPanel.hidden && !menuPanel.contains(e.target) && e.target !== $('#btn-menu')) {
    menuPanel.hidden = true;
    reportLayout();
  }
});

menuPanel.addEventListener('click', async (e) => {
  const item = e.target.closest('.menu-item');
  if (!item) return;
  menuPanel.hidden = true;
  reportLayout();
  const map = {
    newtab: () => jbi.invoke('tabs:action', { cmd: 'new' }),
    incognito: () => jbi.invoke('tabs:action', { cmd: 'newIncognito' }),
    bookmarks: () => openInternal('bookmarks'),
    history: () => openInternal('history'),
    downloads: () => openInternal('downloads'),
    passwords: () => openInternal('passwords'),
    scripts: () => openInternal('scripts'),
    sync: () => openInternal('sync'),
    settings: () => openInternal('settings'),
    about: () => openInternal('about'),
    quit: () => window.close(),
  };
  await map[item.dataset.cmd]?.();
});

async function refreshZoomLabel() {
  state.zoom = await jbi.invoke('tabs:action', { cmd: 'zoomGet' });
  $('#zoom-level').textContent = Math.round(state.zoom * 100) + '%';
}
$('#zoom-in').onclick = async () => { await jbi.invoke('tabs:action', { cmd: 'zoomIn' }); refreshZoomLabel(); };
$('#zoom-out').onclick = async () => { await jbi.invoke('tabs:action', { cmd: 'zoomOut' }); refreshZoomLabel(); };
$('#zoom-reset').onclick = async () => { await jbi.invoke('tabs:action', { cmd: 'zoomReset' }); refreshZoomLabel(); };

/** ===== 查找条 ===== */

const findbar = $('#findbar');
$('#find-close').onclick = closeFind;
$('#find-prev').onclick = () => jbi.invoke('find:start', { text: $('#find-input').value, forward: false });
$('#find-next').onclick = () => jbi.invoke('find:start', { text: $('#find-input').value, forward: true });
$('#find-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') jbi.invoke('find:start', { text: e.target.value });
  if (e.key === 'Escape') closeFind();
});

function openFind() {
  findbar.hidden = false;
  reportLayout();
  $('#find-input').focus();
}
function closeFind() {
  findbar.hidden = true;
  $('#find-count').textContent = '';
  jbi.invoke('find:stop', {});
  reportLayout();
}

jbi.on('find:result', (r) => {
  $('#find-count').textContent = r.matches ? `${r.activeMatchOrdinal}/${r.matches}` : '无结果';
});

/** ===== Toast ===== */

function toast(msg, isErr = false) {
  const box = $('#toast-box');
  const t = el('div', `toast${isErr ? ' err' : ''}`, esc(msg));
  box.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

/** ===== 内部页路由 ===== */

function openInternal(name) {
  navigateActive(INTERNAL_PREFIX + name);
}

function renderInternalPage(url) {
  const name = url.slice(INTERNAL_PREFIX.length).split('/')[0];
  activePage = name;
  const host = $('#internal-page');
  host.innerHTML = '';
  const page = el('div', 'page');
  host.appendChild(page);
  ({
    home: renderHome, history: renderHistoryPage, bookmarks: renderBookmarksPage,
    passwords: renderPasswordsPage, scripts: renderScriptsPage, sync: renderSyncPage,
    settings: renderSettingsPage, downloads: renderDownloadsPage, about: renderAboutPage,
  }[name] || renderHome)(page);
}

function showWeb() {
  $('#internal-page').innerHTML = '';
}

/** ===== 主页 ===== */

function tileColor(name) {
  const hue = [...name].reduce((a, c) => a + c.charCodeAt(0), 0) % 360;
  return `hsl(${hue}, 52%, 52%)`;
}

function renderHome(page) {
  page.className = 'page home';
  page.appendChild(el('div', 'logo', 'JustBrowse'));
  const t = activeTab();
  if (t?.incognito) {
    page.appendChild(el('div', 'incognito-banner', '🕶 无痕浏览：不会保存历史记录，下载与书签仍会保留'));
  }

  const search = el('div', 'home-search');
  const input = el('input');
  input.placeholder = `在 ${ENGINE_LABEL[state.settings?.searchEngine] || '必应'} 中搜索，或输入网址`;
  const go = el('button', '', '搜索');
  const submit = () => {
    const v = input.value.trim();
    if (!v) return;
    navigateActive(v);
  };
  go.onclick = submit;
  input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
  search.appendChild(input);
  search.appendChild(go);
  page.appendChild(search);

  const grid = el('div', 'site-grid');
  for (const [name, url] of DEFAULT_SITES) {
    const tile = el('button', 'site-tile');
    const icon = el('div', 's-icon', esc(name.slice(0, 2)));
    icon.style.background = tileColor(name);
    tile.appendChild(icon);
    tile.appendChild(el('span', 's-name', esc(name)));
    tile.onclick = () => navigateActive(url);
    grid.appendChild(tile);
  }
  page.appendChild(grid);

  const recent = state.history.filter((h) => /^https?:/i.test(h.url)).slice(0, 8);
  if (recent.length) {
    const chips = el('div', 'recent-chips');
    for (const h of recent) {
      const a = el('a', '', esc(h.title || h.url));
      a.title = h.url;
      a.onclick = () => navigateActive(h.url);
      chips.appendChild(a);
    }
    page.appendChild(chips);
  }
}

/** ===== 历史页 ===== */

function fmtDate(ts) {
  const d = new Date(ts);
  const today = new Date();
  const isToday = d.toDateString() === today.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (isToday) return `今天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

function renderHistoryPage(page) {
  page.appendChild(el('h1', '', '历史记录'));
  const actions = el('div', 'row');
  const search = el('input');
  search.placeholder = '搜索历史…';
  search.style.cssText = 'flex:1;height:32px;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:0 12px;outline:none;user-select:text';
  const clearBtn = el('button', 'btn ghost', '清空历史');
  clearBtn.onclick = async () => {
    if (confirm('确定清空全部历史记录？（不影响手机端）')) {
      await jbi.invoke('history:clear', {});
      await refreshData();
      renderInternalPage(INTERNAL_PREFIX + 'history');
    }
  };
  actions.appendChild(search);
  actions.appendChild(clearBtn);
  page.appendChild(actions);
  page.appendChild(el('p', 'muted', '局域网同步只合并不删除：清空本机不会删除手机上的历史。'));

  const listBox = el('div', 'card');
  listBox.style.marginTop = '14px';
  page.appendChild(listBox);

  const render = () => {
    const q = search.value.trim().toLowerCase();
    const items = state.history.filter((h) => !q || (h.title || '').toLowerCase().includes(q) || h.url.toLowerCase().includes(q));
    listBox.innerHTML = '';
    if (!items.length) {
      listBox.appendChild(el('div', 'empty', '暂无历史记录'));
      return;
    }
    for (const h of items.slice(0, 400)) {
      const row = el('div', 'list-item');
      row.innerHTML = `<div class="li-main"><div class="li-title">${esc(h.title || h.url)}</div><div class="li-sub">${esc(h.url)} · ${fmtDate(h.visitedAt)} · 访问 ${h.visitCount} 次</div></div>`;
      const open = el('button', 'btn ghost', '打开');
      open.onclick = () => navigateActive(h.url);
      const del = el('button', 'btn danger', '删除');
      del.onclick = async () => {
        await jbi.invoke('history:remove', h.id);
        await refreshData();
        render();
      };
      row.appendChild(open);
      row.appendChild(del);
      listBox.appendChild(row);
    }
  };
  search.oninput = render;
  render();
}

/** ===== 书签页 ===== */

function renderBookmarksPage(page) {
  page.appendChild(el('h1', '', '书签'));
  const card = el('div', 'card');
  page.appendChild(card);
  if (!state.bookmarks.length) {
    card.appendChild(el('div', 'empty', '暂无书签 — 网页里按 Ctrl+D 或点地址栏右侧 ☆ 添加'));
    return;
  }
  for (const b of state.bookmarks) {
    const row = el('div', 'list-item');
    row.innerHTML = `<div class="li-main"><div class="li-title">${esc(b.title || b.url)}</div><div class="li-sub">${esc(b.url)}</div></div>`;
    const open = el('button', 'btn ghost', '打开');
    open.onclick = () => navigateActive(b.url);
    const del = el('button', 'btn danger', '删除');
    del.onclick = async () => {
      await jbi.invoke('bookmarks:remove', { id: b.id });
      await refreshData();
      renderInternalPage(INTERNAL_PREFIX + 'bookmarks');
    };
    row.appendChild(open);
    row.appendChild(del);
    card.appendChild(row);
  }
}

/** ===== 密码页 ===== */

function renderPasswordsPage(page) {
  page.appendChild(el('h1', '', '密码管理'));
  page.appendChild(el('p', 'muted', '本机加密存储；同步时以「口令派生密钥」整体加密传输（见局域网同步页）。在网页密码输入框右键可快速填充。'));

  // 新增表单
  const addCard = el('div', 'card');
  addCard.innerHTML = `<h2 style="margin-top:0">添加密码</h2>
    <div class="field"><label>站点（如 github.com）</label><input id="pw-origin" placeholder="example.com"></div>
    <div class="field"><label>用户名</label><input id="pw-user"></div>
    <div class="field"><label>密码</label><input id="pw-pass" type="password"></div>`;
  const addBtn = el('button', 'btn', '保存');
  addBtn.onclick = async () => {
    const origin = $('#pw-origin').value.trim();
    const username = $('#pw-user').value.trim();
    const password = $('#pw-pass').value;
    if (!origin || !password) return toast('站点与密码不能为空', true);
    await jbi.invoke('passwords:add', { origin, username, password, title: origin });
    toast('已保存');
    await refreshData();
    renderInternalPage(INTERNAL_PREFIX + 'passwords');
  };
  addCard.appendChild(addBtn);
  page.appendChild(addCard);

  const listCard = el('div', 'card');
  page.appendChild(listCard);
  if (!state.passwords.length) {
    listCard.appendChild(el('div', 'empty', '暂无保存的密码'));
    return;
  }
  for (const p of state.passwords) {
    const row = el('div', 'list-item');
    row.innerHTML = `<div class="li-main"><div class="li-title">${esc(p.origin)}</div><div class="li-sub">${esc(p.username || '—')}</div></div>`;
    const fill = el('button', 'btn ghost', '填充');
    fill.title = '在当前网页的密码框中填充';
    fill.onclick = async () => {
      const ok = await jbi.invoke('passwords:fill', p.id);
      toast(ok ? '已填充到当前页面' : '当前不是网页标签，无法填充', !ok);
    };
    const reveal = el('button', 'btn ghost', '显示');
    reveal.onclick = async () => {
      const pw = await jbi.invoke('passwords:reveal', p.id);
      row.querySelector('.li-sub').textContent = `${p.username || '—'} · 密码：${pw}`;
      reveal.textContent = '隐藏';
      reveal.onclick = () => {
        row.querySelector('.li-sub').textContent = p.username || '—';
        reveal.textContent = '显示';
      };
    };
    const del = el('button', 'btn danger', '删除');
    del.onclick = async () => {
      await jbi.invoke('passwords:remove', p.id);
      await refreshData();
      render();
    };
    row.appendChild(fill);
    row.appendChild(reveal);
    row.appendChild(del);
    listCard.appendChild(row);
  }
  function render() { renderInternalPage(INTERNAL_PREFIX + 'passwords'); }
}

/** ===== 脚本页 ===== */

function renderScriptsPage(page) {
  page.appendChild(el('h1', '', '脚本管理'));
  const actions = el('div', 'row');
  const importBtn = el('button', 'btn', '导入 .user.js 文件');
  importBtn.onclick = async () => {
    const r = await jbi.invoke('scripts:importFile', {});
    if (r) {
      toast(`已导入：${r.name}`);
      await refreshData();
      renderInternalPage(INTERNAL_PREFIX + 'scripts');
    }
  };
  actions.appendChild(importBtn);
  page.appendChild(actions);
  page.appendChild(el('p', 'muted', '与 Android 端共享同一套 Greasemonkey 子集：@match/@include/@exclude/@grant/@run-at，GM_* API 由主进程代为执行。'));

  const listCard = el('div', 'card');
  page.appendChild(listCard);
  if (!state.scripts.length) {
    listCard.appendChild(el('div', 'empty', '暂无脚本'));
    return;
  }
  for (const s of state.scripts) {
    const row = el('div', 'list-item');
    const sw = el('label', 'switch');
    sw.innerHTML = `<input type="checkbox" ${s.enabled ? 'checked' : ''}><span class="track"></span>`;
    sw.querySelector('input').onchange = async (e) => {
      await jbi.invoke('scripts:toggle', { id: s.id, enabled: e.target.checked });
      toast(e.target.checked ? '已启用（新打开的页面生效）' : '已禁用');
    };
    row.appendChild(sw);
    row.appendChild(el('div', 'li-main',
      `<div class="li-title">${esc(s.name)} ${s.version ? `<span style="color:var(--text-3);font-size:11px">v${esc(s.version)}</span>` : ''}</div>
       <div class="li-sub">${esc(s.matches?.join('  ') || s.description || '未声明 @match')}</div>`));
    const view = el('button', 'btn ghost', '查看源码');
    view.onclick = () => showScriptSource(s);
    const del = el('button', 'btn danger', '删除');
    del.onclick = async () => {
      await jbi.invoke('scripts:remove', s.id);
      await refreshData();
      renderInternalPage(INTERNAL_PREFIX + 'scripts');
    };
    row.appendChild(view);
    row.appendChild(del);
    listCard.appendChild(row);
  }
}

async function showScriptSource(s) {
  const source = await jbi.invoke('scripts:source', s.id);
  const mask = el('div', 'modal-mask');
  const modal = el('div', 'modal');
  modal.appendChild(el('h3', '', esc(s.name)));
  const pre = el('pre', 'source-view');
  pre.textContent = source || '（空）';
  modal.appendChild(pre);
  const close = el('button', 'btn', '关闭');
  close.style.marginTop = '12px';
  close.onclick = () => mask.remove();
  modal.appendChild(close);
  mask.appendChild(modal);
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  document.body.appendChild(mask);
}

/** ===== 同步页（与 Android SyncScreen 对应） ===== */

function renderSyncPage(page) {
  page.appendChild(el('h1', '', '局域网同步'));
  page.appendChild(el('p', 'muted', '手机与电脑连同一个 Wi-Fi 即可互通书签 / 历史 / 脚本 / 密码。协议与 Android 版完全一致（mDNS 发现 + JSON 快照 + LWW 合并）。'));

  const statusCard = el('div', 'card');
  page.appendChild(statusCard);

  const vaultCard = el('div', 'card');
  page.appendChild(vaultCard);

  const actionCard = el('div', 'card');
  page.appendChild(actionCard);

  const render = () => {
    const s = state.sync || { phase: 'Idle', peers: [] };
    const log = s.syncLog || {};
    statusCard.innerHTML = `<h2 style="margin-top:0">本机：<b>${esc(s.deviceName || state.appInfo?.deviceName || 'PC')}</b></h2>`;

    const phaseText = {
      Idle: '未启动', StartingServer: '正在启动服务…', ServerRunning: '服务运行中', Discovering: '正在搜索设备…',
      Connecting: '正在连接…', Connected: '已连接对端', Syncing: `正在同步（${s.direction === 'pull' ? '拉取' : '推送'}）…`,
      Error: `出错了：${s.error || ''}`,
    }[s.phase] || s.phase;

    statusCard.appendChild(el('p', 'status-line', `状态：${phaseText}${s.port ? `，端口 ${s.port}` : ''}`));
    if (log.lastPull) statusCard.appendChild(el('p', 'status-line', `上次拉取：${fmtDate(log.lastPull)}（来自 ${esc(log.lastPeer || '')}）`));
    if (log.lastPush) statusCard.appendChild(el('p', 'status-line', `上次推送：${fmtDate(log.lastPush)}（发往 ${esc(log.lastPeer || '')}）`));

    if (s.phase === 'ServerRunning' || s.serverRunning) {
      statusCard.appendChild(el('p', 'status-line', '在手机 JustBrowse → 局域网同步 → 搜索设备，找到本机后输入下面的配对码：'));
      statusCard.appendChild(el('div', 'sync-code', esc(s.pairingCode || '')));
    }

    // 密码 vault
    vaultCard.innerHTML = `<div class="row">
      <div class="grow"><b>同步密码库</b><div class="muted">开启后推送/拉取会携带密码库（AES-GCM 加密，两端需相同口令；口令不落盘）</div></div>
      <label class="switch"><input type="checkbox" id="sync-vault-sw" ${state.vaultInclude ? 'checked' : ''}><span class="track"></span></label>
    </div>`;
    const vaultRow = el('div');
    if (state.vaultInclude) {
      const row = el('div', 'row');
      row.style.marginTop = '10px';
      const pass = el('input');
      pass.type = 'password';
      pass.placeholder = '同步口令（两端一致）';
      pass.value = state.vaultPassphrase || '';
      pass.style.cssText = 'flex:1;height:32px;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:0 10px;outline:none;user-select:text';
      pass.oninput = () => { state.vaultPassphrase = pass.value; pushVault(); };
      const gen = el('button', 'btn ghost', '生成口令');
      gen.onclick = async () => {
        state.vaultPassphrase = await jbi.invoke('sync:generatePassphrase', {});
        pass.value = state.vaultPassphrase;
        pushVault();
      };
      row.appendChild(pass);
      row.appendChild(gen);
      vaultRow.appendChild(row);
    }
    vaultCard.appendChild(vaultRow);
    vaultCard.querySelector('#sync-vault-sw').onchange = (e) => {
      state.vaultInclude = e.target.checked;
      if (!state.vaultInclude) state.vaultPassphrase = '';
      pushVault();
      render();
    };

    // 操作区
    actionCard.innerHTML = '';
    if (s.phase === 'Idle' || s.phase === 'Error') {
      const b1 = el('button', 'btn', '作为发送端启动（让手机连电脑）');
      b1.onclick = () => jbi.invoke('sync:startServer', {});
      const b2 = el('button', 'btn ghost', '搜索局域网设备（电脑连手机）');
      b2.style.marginLeft = '8px';
      b2.onclick = () => jbi.invoke('sync:startDiscovery', {});
      actionCard.appendChild(b1);
      actionCard.appendChild(b2);
    }
    if (s.phase === 'ServerRunning') {
      const stop = el('button', 'btn danger', '停止服务');
      stop.onclick = () => jbi.invoke('sync:stopServer', {});
      actionCard.appendChild(stop);
    }
    if (s.phase === 'Discovering') {
      const stop = el('button', 'btn ghost', '停止搜索');
      stop.onclick = () => jbi.invoke('sync:stopDiscovery', {});
      actionCard.appendChild(stop);
    }
    if (s.phase === 'Error' && s.error) {
      actionCard.appendChild(el('p', 'status-line', '')).style.color = 'var(--danger)';
    }

    // 发现的设备
    if (s.peers?.length) {
      actionCard.appendChild(el('h2', '', '发现的设备'));
      for (const p of s.peers) {
        const row = el('div', 'list-item peer-item');
        row.innerHTML = `<div class="li-main"><div class="li-title">📱 ${esc(p.name)}</div><div class="li-sub">${esc(p.host)}:${p.port}</div></div>`;
        const connect = el('button', 'btn', '连接');
        connect.onclick = () => promptPair(p);
        row.appendChild(connect);
        actionCard.appendChild(row);
      }
    }

    // 已配对对端
    if (s.phase === 'Connected' || s.phase === 'Syncing') {
      const peerName = s.peerName || (s.peer ? `${s.peer.host}:${s.peer.port}` : '对端设备');
      actionCard.appendChild(el('h2', '', `已连接：${esc(peerName)}`));
      const b1 = el('button', 'btn', '⬇ 拉取并合并（手机 → 电脑）');
      b1.onclick = () => jbi.invoke('sync:pull', {});
      const b2 = el('button', 'btn ghost', '⬆ 推送到远端（电脑 → 手机）');
      b2.style.marginLeft = '8px';
      b2.onclick = () => jbi.invoke('sync:push', {});
      actionCard.appendChild(b1);
      actionCard.appendChild(b2);
      if (s.lastStats) {
        const st = el('div', 'sync-stats');
        st.innerHTML = `<span>书签 +${s.lastStats.bookmarks}</span><span>历史 +${s.lastStats.history}</span><span>脚本 +${s.lastStats.scripts}</span><span>密码 +${s.lastStats.passwords}</span>${s.lastStats.vaultSkipped ? '<span style="color:var(--danger)">密码库已跳过（未设置口令）</span>' : ''}${s.lastStats.vaultFailed ? '<span style="color:var(--danger)">密码库解密失败（口令不一致？）</span>' : ''}`;
        actionCard.appendChild(st);
      }
    }
  };

  function pushVault() {
    jbi.invoke('sync:setVault', { include: state.vaultInclude, passphrase: state.vaultPassphrase || null });
  }

  function promptPair(peer) {
    const mask = el('div', 'modal-mask');
    const modal = el('div', 'modal');
    modal.appendChild(el('h3', '', `连接 ${esc(peer.name)}`));
    modal.appendChild(el('p', 'muted', `请输入 ${esc(peer.host)} 上显示的 6 位配对码`));
    const field = el('div', 'field');
    field.style.marginTop = '10px';
    const input = el('input');
    input.placeholder = '6 位数字配对码';
    input.maxLength = 6;
    input.style.cssText = 'font-size:20px;letter-spacing:6px;text-align:center;height:44px;user-select:text';
    field.appendChild(input);
    modal.appendChild(field);
    const row = el('div', 'row');
    const cancel = el('button', 'btn ghost', '取消');
    cancel.onclick = () => mask.remove();
    const ok = el('button', 'btn', '配对');
    ok.onclick = async () => {
      if (input.value.length !== 6) return toast('请输入 6 位配对码', true);
      await jbi.invoke('sync:selectPeer', { host: peer.host, port: peer.port, name: peer.name });
      await jbi.invoke('sync:connect', { host: peer.host, port: peer.port, code: input.value });
      mask.remove();
    };
    row.appendChild(cancel);
    row.appendChild(ok);
    modal.appendChild(row);
    mask.appendChild(modal);
    mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
    document.body.appendChild(mask);
    setTimeout(() => input.focus(), 50);
  }

  render();
}

/** ===== 设置页 ===== */

function renderSettingsPage(page) {
  page.appendChild(el('h1', '', '设置'));
  const s = state.settings;

  // 外观
  const themeCard = el('div', 'card');
  themeCard.innerHTML = `<h2 style="margin-top:0">外观</h2>`;
  const mk = (label, key, opts) => {
    const row = el('div', 'row');
    row.style.margin = '8px 0';
    row.appendChild(el('span', 'grow', label));
    const sel = el('select');
    for (const [v, name] of opts) {
      const o = el('option', '', name);
      o.value = v;
      sel.appendChild(o);
    }
    sel.value = s[key];
    sel.onchange = () => setSetting(key, sel.value);
    row.appendChild(sel);
    themeCard.appendChild(row);
  };
  mk('主题模式', 'themeMode', [['SYSTEM', '跟随系统'], ['LIGHT', '浅色'], ['DARK', '深色']]);
  mk('深色变体', 'darkThemeVariant', [['DEFAULT', '默认'], ['AMOLED', '纯黑（OLED）']]);
  page.appendChild(themeCard);

  // 搜索与浏览
  const browseCard = el('div', 'card');
  browseCard.innerHTML = `<h2 style="margin-top:0">搜索与浏览</h2>`;
  const mkSwitch = (card, label, key, note) => {
    const row = el('div', 'row');
    row.style.margin = '8px 0';
    const left = el('div', 'grow');
    left.appendChild(el('div', '', label));
    if (note) left.appendChild(el('div', 'muted', note));
    row.appendChild(left);
    const sw = el('label', 'switch');
    sw.innerHTML = `<input type="checkbox" ${s[key] ? 'checked' : ''}><span class="track"></span>`;
    sw.querySelector('input').onchange = (e) => setSetting(key, e.target.checked);
    row.appendChild(sw);
    card.appendChild(row);
  };
  const engRow = el('div', 'row');
  engRow.style.margin = '8px 0';
  engRow.appendChild(el('span', 'grow', '默认搜索引擎'));
  const engSel = el('select');
  for (const [v, name] of Object.entries(ENGINE_LABEL)) {
    const o = el('option', '', name);
    o.value = v;
    engSel.appendChild(o);
  }
  engSel.value = s.searchEngine;
  engSel.onchange = () => setSetting('searchEngine', engSel.value);
  engRow.appendChild(engSel);
  browseCard.appendChild(engRow);

  const zoomRow = el('div', 'row');
  zoomRow.style.margin = '8px 0';
  zoomRow.appendChild(el('span', 'grow', '页面缩放'));
  const zoomLabel = el('span', '', `${s.textZoom}%`);
  const zoomRange = el('input');
  zoomRange.type = 'range';
  zoomRange.min = 50; zoomRange.max = 200; zoomRange.step = 10;
  zoomRange.value = s.textZoom;
  zoomRange.style.flex = '2';
  zoomRange.oninput = () => { zoomLabel.textContent = `${zoomRange.value}%`; };
  zoomRange.onchange = () => setSetting('textZoom', Number(zoomRange.value));
  zoomRow.appendChild(zoomRange);
  zoomRow.appendChild(zoomLabel);
  browseCard.appendChild(zoomRow);

  mkSwitch(browseCard, '启用 JavaScript', 'javaScriptEnabled', '关闭后对新打开的标签页生效');
  mkSwitch(browseCard, '载入图片', 'loadImages');
  mkSwitch(browseCard, 'Do Not Track', 'doNotTrack', '向网站发送「请勿追踪」请求头');
  page.appendChild(browseCard);

  // 广告过滤
  const adCard = el('div', 'card');
  adCard.id = 'adblock-card';
  page.appendChild(adCard);

  // 下载
  const dlCard = el('div', 'card');
  dlCard.innerHTML = '<h2 style="margin-top:0">下载</h2>';
  mkSwitch(dlCard, '每次下载前询问保存位置', 'askDownloadLocation');
  page.appendChild(dlCard);

  // 数据
  const dataCard = el('div', 'card');
  dataCard.innerHTML = '<h2 style="margin-top:0">数据</h2>';
  const clearRow = el('div', 'row');
  const clearAll = el('button', 'btn danger', '清空本机历史记录');
  clearAll.onclick = async () => {
    if (confirm('确定清空本机全部历史？（不影响手机端）')) {
      await jbi.invoke('history:clear', {});
      await refreshData();
      toast('已清空');
    }
  };
  clearRow.appendChild(clearAll);
  dataCard.appendChild(clearRow);
  page.appendChild(dataCard);

  renderAdblockCard();
}

function renderAdblockCard() {
  const card = $('#adblock-card');
  if (!card) return;
  jbi.invoke('adblock:stats', {}).then((st) => {
    card.innerHTML = `<h2 style="margin-top:0">广告过滤</h2>`;
    const row = el('div', 'row');
    row.style.margin = '8px 0';
    row.appendChild(el('div', 'grow', `<div>启用广告拦截</div><div class="muted">规则来源：${st.source === 'easylist' ? '完整 EasyList' : '内置兜底规则'}（${st.ruleCount} 行）· 本次启动已拦截 ${st.blockedSession} 个请求</div>`));
    const sw = el('label', 'switch');
    sw.innerHTML = `<input type="checkbox" ${st.enabled ? 'checked' : ''}><span class="track"></span>`;
    sw.querySelector('input').onchange = async (e) => {
      await setSetting('adBlockingEnabled', e.target.checked);
      renderAdblockCard();
    };
    row.appendChild(sw);
    card.appendChild(row);

    const btnRow = el('div', 'row');
    btnRow.style.marginTop = '8px';
    if (st.source === 'easylist') {
      const rm = el('button', 'btn ghost', '移除 EasyList，恢复内置规则');
      rm.onclick = async () => {
        await jbi.invoke('adblock:removeEasyList', {});
        renderAdblockCard();
      };
      btnRow.appendChild(rm);
    } else {
      const fetchBtn = el('button', 'btn ghost', '下载完整 EasyList 规则');
      fetchBtn.onclick = async () => {
        fetchBtn.disabled = true;
        fetchBtn.textContent = '下载中…（约 2MB）';
        const r = await jbi.invoke('adblock:fetchEasyList', {});
        toast(r.ok ? 'EasyList 下载完成并已生效' : `下载失败：${r.error}`, !r.ok);
        renderAdblockCard();
      };
      btnRow.appendChild(fetchBtn);
    }
    card.appendChild(btnRow);
  });
}

async function setSetting(key, value) {
  await jbi.invoke('settings:set', { key, value });
  if (state.settings) state.settings[key] = value;
  applyTheme();
}

/** ===== 下载页 ===== */

function fmtBytes(n) {
  if (!n && n !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function renderDownloadsPage(page) {
  page.appendChild(el('h1', '', '下载内容'));
  const clear = el('button', 'btn ghost', '清空已完成');
  clear.onclick = async () => { await jbi.invoke('downloads:clearFinished', {}); };
  page.appendChild(clear);
  const card = el('div', 'card');
  card.style.marginTop = '12px';
  page.appendChild(card);
  if (!state.downloads.length) {
    card.appendChild(el('div', 'empty', '暂无下载'));
    return;
  }
  for (const d of state.downloads) {
    const row = el('div', 'list-item');
    const pct = d.total ? Math.round((d.received / d.total) * 100) : 0;
    const stateText = { progressing: `${fmtBytes(d.received)} / ${fmtBytes(d.total)}（${pct}%）`, completed: fmtBytes(d.total), cancelled: '已取消', interrupted: '已中断' }[d.state] || d.state;
    row.innerHTML = `<div class="li-main"><div class="li-title">${esc(d.filename)}</div>
      <div class="li-sub">${esc(d.url)} · ${stateText}</div>
      ${d.state === 'progressing' ? `<div class="dl-progress"><div style="width:${pct}%"></div></div>` : ''}</div>`;
    if (d.state === 'completed') {
      const open = el('button', 'btn ghost', '打开');
      open.onclick = () => jbi.invoke('downloads:open', d.id);
      const show = el('button', 'btn ghost', '所在文件夹');
      show.onclick = () => jbi.invoke('downloads:show', d.id);
      row.appendChild(open);
      row.appendChild(show);
    } else if (d.state === 'progressing') {
      const cancel = el('button', 'btn danger', '取消');
      cancel.onclick = () => jbi.invoke('downloads:cancel', d.id);
      row.appendChild(cancel);
    }
    card.appendChild(row);
  }
}

/** ===== 关于页 ===== */

function renderAboutPage(page) {
  page.appendChild(el('h1', '', '关于 JustBrowse'));
  page.appendChild(el('div', 'card', `
    <p style="font-size:15px"><b>JustBrowse PC</b> <span class="muted">v${esc(state.appInfo?.version || '')}</span></p>
    <p class="muted" style="margin-top:6px">Electron ${esc(state.appInfo?.electron || '')}（Chromium ${esc(state.appInfo?.chrome || '')}）</p>
    <p style="margin-top:14px">与 Android 版 <b>简浏览 JustBrowse</b> 数据互通：</p>
    <ul style="margin:8px 0 0 18px;line-height:1.9;color:var(--text-2)">
      <li>书签 / 历史 / 脚本 / 密码 — 局域网同步（同一协议：_shellsync._tcp + JSON 快照 + LWW 合并）</li>
      <li>密码同步使用相同口令加密 vault，两端一致即可互解</li>
      <li>油猴脚本与广告过滤规则语义一致，可互相推送</li>
    </ul>`));
}

/** ===== 数据刷新 ===== */

async function refreshData() {
  const [history, bookmarks, passwords, scripts] = await Promise.all([
    jbi.invoke('history:list', { limit: 500 }),
    jbi.invoke('bookmarks:list', {}),
    jbi.invoke('passwords:list', {}),
    jbi.invoke('scripts:list', {}),
  ]);
  state.history = history || [];
  state.bookmarks = bookmarks || [];
  state.passwords = passwords || [];
  state.scripts = scripts || [];
  renderToolbar();
}

/** ===== 事件接线 ===== */

jbi.on('tabs:state', async (s) => {
  const prevActive = state.activeId;
  state.tabs = s.tabs;
  state.activeId = s.activeId;
  renderTabstrip();
  renderToolbar();

  const t = s.tabs.find((x) => x.id === s.activeId);
  const url = t?.url || '';
  if (String(url).startsWith(INTERNAL_PREFIX)) {
    if (prevActive !== s.activeId || activePage !== url.slice(INTERNAL_PREFIX.length).split('/')[0]) {
      renderInternalPage(url);
    }
  } else {
    showWeb();
    activePage = '';
  }
  if (t?.loading === false && /^https?:/i.test(url) && activePage === '') {
    await refreshData(); // 页面加载完刷新主页最近访问等
  }
});

jbi.on('theme:changed', (t) => {
  if (state.settings) {
    state.settings.themeMode = t.mode;
    state.settings.darkThemeVariant = t.variant;
    state.settings.shouldUseDarkColors = t.shouldUseDarkColors;
  }
  applyTheme();
});

jbi.on('downloads:state', (d) => {
  state.downloads = d.items;
  if (activePage === 'downloads') renderInternalPage(INTERNAL_PREFIX + 'downloads');
});

jbi.on('sync:state', (s) => {
  state.sync = s;
  if (activePage === 'sync') {
    const page = $('#internal-page .page');
    if (page) renderSyncPage(page);
  }
});

jbi.on('chrome:fullscreen', (isFull) => {
  state.fullscreen = isFull;
  chromeEl.style.display = isFull ? 'none' : '';
  reportLayout();
});

jbi.on('chrome:command', (cmd) => {
  if (cmd === 'find') openFind();
  if (cmd === 'bookmark') toggleBookmark();
});

document.addEventListener('keydown', (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.key.toLowerCase() === 'l') {
    e.preventDefault();
    addrInput.focus();
  } else if (ctrl && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    openFind();
  } else if (ctrl && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    toggleBookmark();
  } else if (ctrl && e.key.toLowerCase() === 't') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'new' });
  } else if (ctrl && e.shiftKey && e.key.toLowerCase() === 't') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'newIncognito' });
  } else if (ctrl && e.key.toLowerCase() === 'w') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'close' });
  }
});

// 窗口控制
$('#wc-min').onclick = () => jbi.invoke('win:minimize', {});
$('#wc-max').onclick = () => jbi.invoke('win:maximize', {});
$('#wc-close').onclick = () => window.close();

/** ===== 启动 ===== */

(async function init() {
  state.settings = await jbi.invoke('settings:get', {});
  state.appInfo = await jbi.invoke('app:info', {});
  state.sync = await jbi.invoke('sync:getState', {});
  await jbi.invoke('tabs:get', {}); // 触发主进程重发 tabs:state
  applyTheme();
  await refreshData();
  reportLayout();
})();
