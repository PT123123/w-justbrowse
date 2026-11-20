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
  space: 'MAIN',
  spaceLock: null,
  tabCountBySpace: { MAIN: 0, PRIVATE: 0 },
  settings: null,
  appInfo: null,
  history: [],
  bookmarks: [],
  passwords: [],
  scripts: [],
  sync: null,
  downloads: [],
  sniff: { items: [], pageUrl: '', pageTitle: '', tabId: null },
  fullscreen: false,
  dropdownOpen: false,
  findOpen: false,
};

let activePage = 'home'; // 当前内部页（供数据刷新判断）

/** ===== 主题 ===== */

function applyTheme() {
  const s = state.settings;
  const dark = s?.themeMode === 'DARK' || (s?.themeMode === 'SYSTEM' && s?.shouldUseDarkColors);
  document.body.classList.toggle('dark', !!dark);
  document.body.classList.toggle('amoled', !!dark && s?.darkThemeVariant === 'AMOLED');
}

/** ===== 空间（主空间 / 独立空间） ===== */

const isPrivateSpace = () => state.space === 'PRIVATE';
const spaceName = () => (isPrivateSpace() ? '独立空间' : '主空间');

function applySpace() {
  document.body.classList.toggle('space-private', isPrivateSpace());
  const pill = $('#btn-space');
  pill.textContent = isPrivateSpace() ? '🔒 独立空间' : '主空间';
  const other = isPrivateSpace() ? 'MAIN' : 'PRIVATE';
  const needAuth = !isPrivateSpace() && needsSpaceAuth();
  // 空间二选一：切走时这一边整批销毁，所以这里写的是「会关掉几个」而不是「那边还剩几个」
  pill.title = isPrivateSpace()
    ? `切回主空间（会关掉独立空间这边的 ${state.tabs.length} 个标签）`
    : `切到独立空间（会关掉主空间这边的 ${state.tabs.length} 个标签）${needAuth ? ' · 需要验证' : ''}`;
  pill.dataset.other = other;
}

/** 进独立空间要不要问口令：只有 PIN 档要问；「跟随 Windows 登录」档的闸门在 DPAPI 钥匙那边 */
const needsSpaceAuth = () => state.spaceLock ? state.spaceLock.mode === 'PIN' : false;

/** Hello 用不了时怎么说：把原因摊开，别让人以为锁坏了 */
function helloHint(lock) {
  if (!lock.helloEnabled) return '设置里没开启 Windows Hello，用 PIN 进入。';
  if (lock.hello.available) return '';
  return `Windows Hello 用不了：${lock.hello.reason}。用 PIN 进入。`;
}

async function switchSpace(target) {
  if (target === 'MAIN') {
    const r = await jbi.invoke('space:switch', { target: 'MAIN' });
    toast(`已切到${r.label}`);
    return;
  }
  await enterPrivateSpace();
}

/**
 * 进独立空间：默认档「跟随 Windows 登录」不问口令，直接切 —— 能不能切由主进程那把 DPAPI 钥匙决定，
 * 钥匙取不到（换过 Windows 账户）才会掉回验证框。开了 PIN 档才弹框，Hello 做成框里的按钮：
 * 安卓的系统弹窗一定看得见，PC 上非打包进程调 UserConsentVerifier 不保证弹（本机实测请求挂到超时、
 * 屏幕没有窗口），所以不在点按钮的瞬间替用户去等一个可能不来的系统框。
 */
async function enterPrivateSpace() {
  const lock = state.spaceLock = await jbi.invoke('space:lockStatus', {});
  if (lock.mode !== 'PIN') {
    const r = await jbi.invoke('space:switch', { target: 'PRIVATE' });
    if (!r.denied) { toast(`已切到${r.label}`); return; }
    return spaceLockDialog(lock, lock.privateConfigured ? 'unlock' : 'setup', r.error || null);
  }
  return spaceLockDialog(lock, lock.privateConfigured ? 'unlock' : 'setup', helloHint(lock) || null);
}

$('#btn-space').onclick = (e) => switchSpace(e.currentTarget.dataset.other);

/** ===== 独立空间验证对话框 ===== */

function spaceLockDialog(lock, mode, note) {
  const mask = el('div', 'modal-mask space-lock-dialog');
  mask.dataset.mode = mode;
  const modal = el('div', 'modal');
  modal.appendChild(el('h3', '', mode === 'setup' ? '第一次进独立空间：先设一个 PIN' : '进入独立空间'));
  modal.appendChild(el('p', 'muted', mode === 'setup'
    ? `独立空间有自己的历史、Cookie 和书签，进来要验证。设个至少 ${lock.minPinLength} 位的 PIN；忘了没法找回，只能重设。`
    : '独立空间有自己的历史、Cookie 和书签，进来要验证。'));
  if (note) modal.appendChild(el('p', 'muted lock-note', note));

  const err = el('p', 'lock-error');
  err.id = 'lock-error';
  err.style.cssText = 'color:var(--danger);margin:6px 0 0;min-height:1em';
  modal.appendChild(err);

  const pin = el('input');
  pin.id = 'lock-pin';
  pin.type = 'password';
  pin.placeholder = `PIN（至少 ${lock.minPinLength} 位）`;
  pin.style.cssText = 'width:100%;height:42px;font-size:18px;letter-spacing:4px;text-align:center;margin-top:8px;user-select:text';
  modal.appendChild(pin);

  let pin2 = null;
  if (mode === 'setup') {
    pin2 = el('input');
    pin2.id = 'lock-pin2';
    pin2.type = 'password';
    pin2.placeholder = '再输一遍确认';
    pin2.style.cssText = pin.style.cssText + ';margin-top:8px';
    modal.appendChild(pin2);
  }

  const row = el('div', 'row');
  row.style.marginTop = '12px';
  const cancel = el('button', 'btn ghost', '取消');
  cancel.onclick = () => mask.remove();
  const submit = el('button', 'btn', mode === 'setup' ? '设好并进入' : '进入');
  submit.id = 'lock-submit';
  row.appendChild(cancel);

  if (lock.helloEnabled && lock.hello.available) {
    const hello = el('button', 'btn ghost', '用 Windows Hello 验证');
    hello.id = 'lock-hello';
    hello.onclick = async () => {
      hello.disabled = true;
      hello.textContent = '等待系统验证…';
      const r = await jbi.invoke('space:switch', { target: 'PRIVATE', viaHello: true });
      if (!mask.isConnected) return; // 用户已经关了对话框，迟到的结果不用再嚷
      hello.disabled = false;
      hello.textContent = '用 Windows Hello 验证';
      if (!r.denied) { mask.remove(); toast(`已切到${r.label}`); return; }
      err.textContent = `${r.error || '验证没过'}；改用 PIN。`;
    };
    row.appendChild(hello);
  }
  row.appendChild(submit);
  modal.appendChild(row);
  mask.appendChild(modal);
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  document.body.appendChild(mask);
  setTimeout(() => pin.focus(), 50);

  async function go() {
    submit.disabled = true;
    err.textContent = '验证中…';
    let fail = null;
    try {
      if (mode === 'setup') {
        if (pin.value.length < lock.minPinLength) fail = `PIN 至少 ${lock.minPinLength} 位`;
        else if (pin.value !== pin2.value) fail = '两次输入不一样';
        else {
          const s = await jbi.invoke('space:setPin', { pin: pin.value });
          if (!s.ok) fail = s.error;
        }
      }
      if (!fail) {
        const r = await jbi.invoke('space:switch', { target: 'PRIVATE', pin: pin.value });
        if (r.denied) fail = r.error || 'PIN 错误，请重试';
        else {
          state.spaceLock = await jbi.invoke('space:lockStatus', {});
          mask.remove();
          toast(`已切到${r.label}`);
        }
      }
    } catch (e) {
      fail = `出错了：${e.message}`;
    } finally {
      submit.disabled = false;
      if (fail) err.textContent = fail; else if (mask.isConnected) err.textContent = '';
    }
  }

  submit.onclick = go;
  for (const input of [pin, pin2]) if (input) input.onkeydown = (e) => { if (e.key === 'Enter') go(); };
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
    // 出声/静音时给一个能点的喇叭：浏览器的网页静音入口就在标签上，别只留个看不懂的 🔇
    if (t.audible || t.muted) {
      const snd = el('button', 't-audio', t.muted ? '🔇' : '🔊');
      snd.title = t.muted ? '取消静音' : '静音此标签页';
      snd.onclick = (e) => { e.stopPropagation(); jbi.invoke('tabs:action', { cmd: 'mute', id: t.id }); };
      tab.appendChild(snd);
    }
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
  updateSniffEntry(t, isInternalPage);
}

/** ===== 视频嗅探入口 ===== */

function updateSniffEntry(t, isInternalPage) {
  const btn = $('#btn-sniff');
  const onPanel = activePage === 'videos';
  // 只在网页标签上出现；面板开着时（此时标签地址已切成 jb://videos）也要留着
  btn.hidden = !(onPanel || (t && /^https?:/i.test(t.url)));
  const n = state.sniff.items.length;
  btn.title = n ? `嗅到 ${n} 个视频，点开清单` : (isInternalPage ? '嗅探页面视频（先打开一个网页）' : '嗅探页面视频');
  $('#sniff-count').textContent = n ? (n > 99 ? '99+' : String(n)) : '';
}

$('#btn-sniff').onclick = () => openInternal('videos');

function displayUrl(t) {
  if (!t) return '';
  if (isInternal(t)) {
    const name = t.url.slice(INTERNAL_PREFIX.length).split('/')[0];
    return { home: '', history: 'justbrowse://历史', bookmarks: 'justbrowse://书签', passwords: 'justbrowse://密码', scripts: 'justbrowse://脚本', sync: 'justbrowse://同步', settings: 'justbrowse://设置', downloads: 'justbrowse://下载', about: 'justbrowse://关于', import: 'justbrowse://导入数据', videos: 'justbrowse://页面视频' }[name] ?? t.url;
  }
  return t.url === 'about:blank' ? '' : t.url;
}

function navigateActive(url) {
  const t = activeTab();
  if (!t) return;
  jbi.invoke('tabs:action', { cmd: 'navigate', id: t.id, url });
}

/**
 * Ctrl+Enter 补全：和其他浏览器一样，把裸词补成 https://www.<词>.com。
 * 带空格（按搜索处理）、已有协议（http:/jb:/file:）或本身已带顶级域时不多加后缀。
 */
function ctrlEnterUrl(raw) {
  if (!raw || /\s/.test(raw) || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw;
  const m = /^([^/?#]+)([\s\S]*)$/.exec(raw);
  let host = m[1];
  const rest = m[2];
  if (!/^www\./i.test(host)) host = 'www.' + host;
  if (!/\.[a-z]{2,}$/i.test(host)) host += '.com';
  return 'https://' + host + rest;
}

/** 地址联想 */
const addrInput = $('#address');
const dropdown = $('#addr-dropdown');
let suggestionItems = [];
let sugIndex = -1;

/**
 * 网页是 WebContentsView（原生子视图），它的键盘焦点和渲染层的 DOM 焦点是两套。
 * 鼠标点顶栏只会改 DOM 焦点，键盘焦点可能还留在网页里 —— 地址栏看着已激活，打的字却全进网页
 * （最大化后实测必现：activeElement 是 #address，字符一个没进去）。所以顶栏里任何一次按下
 * 都先把界面层的键盘焦点要回来；DOM 焦点不受影响，该落到哪个输入框还落哪个。
 */
document.addEventListener('pointerdown', () => { jbi.invoke('chrome:focus').catch(() => {}); }, true);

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
    const raw = addrInput.value.trim();
    navigateActive(e.ctrlKey || e.metaKey ? ctrlEnterUrl(raw) : raw);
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

/**
 * 网页标签是 WebContentsView（原生子视图），画在 chrome 渲染层之上：DOM 菜单只要伸进内容区
 * 就会被整张网页盖住，表现为「点 ⋮ 弹不出来」。所以菜单交给主进程弹原生菜单，
 * 菜单项再把命令发回来，走下面这张表（空间验证、内部页跳转的逻辑都留在渲染层）。
 */
$('#btn-menu').onclick = async () => {
  let zoomPercent = 100;
  try { zoomPercent = Math.round((await jbi.invoke('tabs:action', { cmd: 'zoomGet' })) * 100); } catch (_) { /* 无活动标签时按 100% 显示 */ }
  const r = $('#btn-menu').getBoundingClientRect();
  await jbi.invoke('menu:popup', {
    x: Math.max(8, Math.round(r.right - 280)),
    y: Math.round(r.bottom + 4),
    // 菜单写「点了去哪儿」：顶栏胶囊写的是「我在哪儿」
    menuLabel: isPrivateSpace() ? '切回主空间' : '🔒 进入独立空间',
    menuHint: isPrivateSpace()
      ? `会关掉这边的 ${state.tabs.length} 个标签`
      : needsSpaceAuth() ? '要输 PIN' : '跟着 Windows 登录',
    zoomPercent,
  });
};

jbi.on('chrome:menu', (cmd) => {
  const map = {
    newtab: () => jbi.invoke('tabs:action', { cmd: 'new' }),
    incognito: () => jbi.invoke('tabs:action', { cmd: 'newIncognito' }),
    space: () => switchSpace(isPrivateSpace() ? 'MAIN' : 'PRIVATE'),
    bookmarks: () => openInternal('bookmarks'),
    history: () => openInternal('history'),
    downloads: () => openInternal('downloads'),
    passwords: () => openInternal('passwords'),
    import: () => openInternal('import'),
    scripts: () => openInternal('scripts'),
    sync: () => openInternal('sync'),
    settings: () => openInternal('settings'),
    zoomIn: () => jbi.invoke('tabs:action', { cmd: 'zoomIn' }),
    zoomOut: () => jbi.invoke('tabs:action', { cmd: 'zoomOut' }),
    zoomReset: () => jbi.invoke('tabs:action', { cmd: 'zoomReset' }),
    about: () => openInternal('about'),
    quit: () => window.close(),
  };
  map[cmd]?.();
});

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

/** 常驻一条：界面已经起不来的时候，2.6 秒就消失的浮条等于没说 */
function stickyError(msg) {
  $('#toast-box').appendChild(el('div', 'toast err', esc(msg)));
}

/** ===== 错误可见 ===== */

/**
 * 渲染层的异常和没人接的 IPC rejection 过去只留在 DevTools 里，用户看到的现象是「点了没反应」。
 * 这里统一换成一行红字：先说清是哪条通道失败，再给出日志入口。
 */
let lastErrorShownAt = 0;
function showError(msg) {
  const now = Date.now();
  // 一次失败常连着抛好几条（同一个 invoke 的整条 then 链），1.2 秒内只留最前面那条
  if (now - lastErrorShownAt < 1200) return;
  lastErrorShownAt = now;
  toast(msg, true);
}

window.addEventListener('unhandledrejection', (e) => {
  console.error('[ui] 未处理的异步失败:', e.reason);
  showError(`操作失败：${(e.reason && e.reason.message) || e.reason || '未知原因'}`);
});

window.addEventListener('error', (e) => {
  // 资源加载失败（图标/字体）没有 message，也不是用户能处理的，别拿去占一条浮条
  if (!e.message) return;
  console.error('[ui] 界面脚本异常:', e.message, e.filename, e.lineno);
  showError(`界面脚本异常：${e.message}`);
});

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
    import: renderImportPage, videos: renderVideosPage,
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
  if (isPrivateSpace()) {
    page.appendChild(el('div', 'space-banner',
      '🔒 独立空间：历史记录、Cookie 与站点数据、书签、密码都单独保存，油猴脚本和广告过滤照常生效；这里的数据不参与局域网同步，也不会随关闭消失。'));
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
  page.appendChild(el('h1', '', `历史记录 · ${spaceName()}`));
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
  page.appendChild(el('p', 'muted', isPrivateSpace()
    ? '独立空间的记录只存在本机这一库里，不参与局域网同步；同步只合并不删除，清空本机不会删除手机上的历史。'
    : '局域网同步只合并不删除：清空本机不会删除手机上的历史。独立空间另有一份历史，不参与同步。'));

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
  page.appendChild(el('h1', '', `书签 · ${spaceName()}`));
  const card = el('div', 'card');
  page.appendChild(card);
  if (!state.bookmarks.length) {
    card.appendChild(el('div', 'empty', '暂无书签 — 网页里按 Ctrl+D 或点地址栏右侧 ☆ 添加'));
    return;
  }
  for (const b of state.bookmarks) {
    const row = el('div', 'list-item');
    row.innerHTML = `<div class="li-main"><div class="li-title">${esc(b.title || b.url)}</div><div class="li-sub">${esc(b.url)}${b.folder ? ` · ${esc(b.folder)}` : ''}</div></div>`;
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
  page.appendChild(el('h1', '', `密码管理 · ${spaceName()}`));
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
      // 填不进去的原因得说清：关了 JavaScript 时页面脚本根本不跑，光说「当前不是网页标签」会把人引偏
      toast(ok ? '已填充到当前页面'
        : state.settings.javaScriptEnabled === false ? '这个标签关了 JavaScript，填不进去（设置里可以重新打开）' : '当前页面没有可填的密码框（或不是网页标签）', !ok);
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

/** ===== 从其他浏览器导入 ===== */

async function renderImportPage(page) {
  page.appendChild(el('h1', '', `从其他浏览器导入 · ${spaceName()}`));
  page.appendChild(el('p', 'muted',
    `来源只读、不改动；导入写进「${spaceName()}」这一份库。要放进独立空间，先验证进来到独立空间里再导 —— 主空间的身份进不了独立空间的库。`));

  const listCard = el('div', 'card');
  listCard.innerHTML = '<div class="empty">正在扫描本机浏览器档案…</div>';
  page.appendChild(listCard);

  const fileCard = el('div', 'card');
  fileCard.innerHTML = '<h2 style="margin-top:0">用文件导入</h2>';
  const fileRow = el('div', 'row');
  const bmFile = el('button', 'btn ghost', '书签文件（HTML / Bookmarks JSON）');
  bmFile.onclick = async () => {
    bmFile.disabled = true;
    const r = await jbi.invoke('import:bookmarksFile', {}).finally(() => { bmFile.disabled = false; });
    if (!r) return;
    toast(`书签：新增 ${r.result.added} 条，跳过 ${r.result.skipped} 条（同网址已存在）`);
    await refreshData();
  };
  const pwFile = el('button', 'btn ghost', '密码 CSV（浏览器「导出密码」）');
  pwFile.onclick = async () => {
    pwFile.disabled = true;
    const r = await jbi.invoke('import:passwordsFile', {}).finally(() => { pwFile.disabled = false; });
    if (!r) return;
    if (r.error) return toast(r.error, true);
    toast(`密码：新增 ${r.result.added} 条，跳过 ${r.result.skipped} 条`);
    await refreshData();
  };
  fileRow.appendChild(bmFile);
  fileRow.appendChild(pwFile);
  fileCard.appendChild(fileRow);
  fileCard.appendChild(el('div', 'muted', '密码只能走 CSV：Chromium 系在 Windows 上把口令做成应用绑定加密，第三方解不开，也不该去解。'));
  page.appendChild(fileCard);

  let scan;
  try {
    scan = await jbi.invoke('import:scan', {});
  } catch (e) {
    listCard.innerHTML = '';
    listCard.appendChild(el('div', 'empty', `扫描失败：${esc(e.message || String(e))}`));
    return;
  }
  listCard.innerHTML = '';
  if (!scan.profiles.length) {
    listCard.appendChild(el('div', 'empty', '没扫到 Brave / Chrome / Edge / Chromium / Vivaldi / Opera 的档案。上面的文件导入不受影响。'));
    return;
  }

  for (const p of scan.profiles) {
    const card = el('div', 'card');
    card.innerHTML = `<h2 style="margin-top:0">${esc(p.browser)} · ${esc(p.profile)}</h2>`;
    const pick = (label, key, count, extra, enabled) => {
      const row = el('div', 'row');
      row.style.margin = '8px 0';
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = enabled;
      cb.disabled = !enabled;
      const text = el('div', 'grow');
      text.appendChild(el('div', '', `${label}：${count} 条${extra ? ` · ${extra}` : ''}`));
      row.appendChild(cb);
      row.appendChild(text);
      card.appendChild(row);
      return cb;
    };
    const bm = pick('书签', 'bookmarks', p.bookmarks.count, `${p.bookmarks.folders} 个文件夹`, p.bookmarks.ok && p.bookmarks.count > 0);
    const hi = pick('历史', 'history', p.history.count, '', p.history.ok && p.history.count > 0);
    if (p.passwords.count) {
      const note = p.passwords.appBound === p.passwords.count
        ? `${p.passwords.count} 条都是应用绑定加密，这里读不出来 —— 在原浏览器「密码 → 导出密码」拿 CSV，再用上面的文件导入。`
        : `${p.passwords.count} 条，其中 ${p.passwords.appBound} 条应用绑定加密读不出来 —— 其余请同样走 CSV 导入。`;
      card.appendChild(el('div', 'muted', note));
    }
    if (!p.bookmarks.count && !p.history.count && !p.passwords.count) {
      card.appendChild(el('div', 'muted', '这个档案里没有可导的数据。'));
    }
    const go = el('button', 'btn', `导入到${scan.spaceLabel}`);
    go.onclick = async () => {
      const kinds = { bookmarks: bm.checked, history: hi.checked };
      if (!kinds.bookmarks && !kinds.history) return toast('至少勾一样', true);
      go.disabled = true;
      go.textContent = '导入中…';
      let r;
      try {
        r = await jbi.invoke('import:run', { id: p.id, kinds });
      } catch (e) {
        go.disabled = false;
        go.textContent = `导入到${scan.spaceLabel}`;
        return toast(`导入失败：${e.message || e}`, true);
      }
      go.disabled = false;
      go.textContent = `导入到${scan.spaceLabel}`;
      if (r.error) return toast(r.error, true);
      const parts = [];
      if (r.bookmarks) parts.push(`书签 +${r.bookmarks.added}（跳过 ${r.bookmarks.skipped}）`);
      if (r.history) parts.push(`历史 +${r.history.added}（并入 ${r.history.merged}）`);
      toast(`已导入${r.spaceLabel} · ${parts.join('，')}`);
      await refreshData();
    };
    const actionRow = el('div', 'row');
    actionRow.appendChild(go);
    card.appendChild(actionRow);
    page.appendChild(card);
  }

  page.appendChild(el('p', 'muted',
    `本机扫到 ${scan.profiles.length} 个档案 · 当前导入目标：${scan.spaceLabel}`));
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
  page.appendChild(el('p', 'muted', '与 Android 端共享同一套 Greasemonkey 子集：@match/@include/@exclude/@grant/@run-at，GM_* API 由主进程代为执行。这一份脚本库对主空间和独立空间都生效。'));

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

/** ===== 同步页（协议 v2 实时引擎，与 Android SyncScreen 对应） ===== */

/** ===== 同步页（协议 v2 实时引擎：自动发现自动同步，无配对流程） ===== */

function renderSyncPage(page) {
  page.appendChild(el('h1', '', '局域网同步'));
  page.appendChild(el('p', 'muted', '手机与电脑连同一个 Wi-Fi，引擎会自动发现彼此并实时互通：书签 / 历史 / 密码（主空间与独立空间）/ 脚本，数据一变约 2.5 秒内推到对端。无需配对码。'));
  page.appendChild(el('p', 'muted', '防明文说明：所有数据经 AES-GCM 信封加密传输（抓包看不到明文、篡改会被挡下）。这是混淆级加密——密钥内嵌在两端 App 里，不是严格保密，别拿它当秘密通道。'));

  const statusCard = el('div', 'card');
  page.appendChild(statusCard);

  const spaceCard = el('div', 'card');
  page.appendChild(spaceCard);

  const devicesCard = el('div', 'card');
  page.appendChild(devicesCard);

  const addCard = el('div', 'card');
  page.appendChild(addCard);

  const render = () => {
    const s = state.sync || { phase: 'Off', peers: [], devices: [] };

    // ===== 引擎状态 =====
    statusCard.innerHTML = `<h2 style="margin-top:0">实时同步引擎</h2>
      <div class="row"><div class="grow"><b>${esc(s.deviceName || state.appInfo?.deviceName || 'PC')}</b>
      <div class="muted">${s.engineOn
        ? `运行中${s.serverPort ? `，端口 ${s.serverPort}` : ''}，自动发现同网段的 JustBrowse 设备`
        : '已关闭（打开后与局域网内的 JustBrowse 设备自动同步）'}</div></div>
      <label class="switch"><input type="checkbox" id="sync-auto-sw" ${s.auto !== false ? 'checked' : ''}><span class="track"></span></label></div>`;
    statusCard.querySelector('#sync-auto-sw').onchange = (e) => {
      jbi.invoke('sync:setAuto', { enabled: e.target.checked }).then(render);
    };
    if (s.mdnsError) {
      const p = el('p', 'status-line', `局域网发现不可用（${esc(s.mdnsError)}）：可在下面手输对端 IP 添加设备，服务本身在跑。`);
      p.style.color = 'var(--warning, #c88)';
      statusCard.appendChild(p);
    }
    if (s.lastError) {
      const p = el('p', 'status-line', esc(s.lastError));
      p.style.color = 'var(--danger)';
      statusCard.appendChild(p);
    }

    // ===== 空间开关 =====
    const spaces = s.spaces || { MAIN: true, PRIVATE: true };
    spaceCard.innerHTML = '<h2 style="margin-top:0">同步哪些数据</h2>';
    const mkSpaceRow = (key, label, sub) => {
      const row = el('div', 'row');
      row.innerHTML = `<div class="grow"><b>${label}</b><div class="muted">${sub}</div></div>
        <label class="switch"><input type="checkbox" ${spaces[key] !== false ? 'checked' : ''}><span class="track"></span></label>`;
      row.querySelector('input').onchange = (e) => {
        jbi.invoke('sync:setSpace', { space: key, enabled: e.target.checked }).then(render);
      };
      spaceCard.appendChild(row);
    };
    mkSpaceRow('MAIN', '主空间', '书签、历史、密码');
    mkSpaceRow('PRIVATE', '独立空间', '独立空间自己的书签、历史、密码（同样加密传输，落到对端的独立空间）');
    spaceCard.appendChild(el('p', 'muted', '油猴脚本两端全局共享，不分区。密码在两端的落盘仍是各自加密（电脑 DPAPI、手机 Keystore）。'));

    // ===== 已知设备 =====
    devicesCard.innerHTML = '<h2 style="margin-top:0">设备</h2>';
    const devices = s.devices || [];
    if (!devices.length) {
      devicesCard.appendChild(el('p', 'muted', '还没发现设备。两端都开着本页引擎就会自动接上；搜不到时在下面手输对端 IP。'));
    }
    for (const p of devices) {
      const row = el('div', 'list-item peer-item');
      const status = p.ignored
        ? '<span class="muted">已忽略</span>'
        : (p.connected
          ? '<span style="color:var(--ok, #4a4)">● 在线</span>'
          : '<span class="muted">○ 离线</span>');
      row.innerHTML = `<div class="li-main"><div class="li-title">🔗 ${esc(p.deviceName || p.deviceId)}</div>
        <div class="li-sub">${esc(p.host || '?')}:${p.port || '?'} · ${status}${p.lastSyncAt && !p.ignored ? ` · 上次同步 ${fmtDate(p.lastSyncAt)}` : ''}${p.lastError && !p.ignored ? ` · <span style="color:var(--danger)">${esc(p.lastError)}</span>` : ''}</div></div>`;
      if (!p.ignored) {
        const syncBtn = el('button', 'btn', '立即同步');
        syncBtn.onclick = async () => { await jbi.invoke('sync:syncNow', {}); render(); };
        const ignoreBtn = el('button', 'btn ghost', '忽略');
        ignoreBtn.style.marginLeft = '8px';
        ignoreBtn.onclick = async () => { await jbi.invoke('sync:setIgnored', { deviceId: p.deviceId, ignored: true }); render(); };
        row.appendChild(syncBtn);
        row.appendChild(ignoreBtn);
      } else {
        const restoreBtn = el('button', 'btn ghost', '恢复同步');
        restoreBtn.onclick = async () => { await jbi.invoke('sync:setIgnored', { deviceId: p.deviceId, ignored: false }); render(); };
        row.appendChild(restoreBtn);
      }
      devicesCard.appendChild(row);
    }
    if (s.lastStats) {
      const st = el('div', 'sync-stats');
      st.innerHTML = `<span>上次合并：书签 +${s.lastStats.bookmarks}</span><span>历史 +${s.lastStats.history}</span><span>密码 +${s.lastStats.passwords}</span><span>脚本 +${s.lastStats.scripts}</span>${(s.lastStats.errors || []).length ? `<span style="color:var(--danger)">部分失败：${esc(s.lastStats.errors.join('；'))}</span>` : ''}`;
      devicesCard.appendChild(st);
    }

    // ===== 手动添加 + 发现中的设备 =====
    addCard.innerHTML = '';
    const head = el('h2', '', '添加设备');
    head.style.marginTop = '0';
    addCard.appendChild(head);

    const discovered = (s.peers || []).filter((p) => !(s.devices || []).some((q) => !q.ignored && q.host === p.host && q.port === p.port));
    if (s.engineOn && discovered.length) {
      for (const p of discovered) {
        const row = el('div', 'list-item peer-item');
        row.innerHTML = `<div class="li-main"><div class="li-title">📱 ${esc(p.name)}</div><div class="li-sub">${esc(p.host)}:${p.port}</div></div>`;
        const useBtn = el('button', 'btn', '填入');
        useBtn.onclick = () => {
          const host = addCard.querySelector('#sync-add-host');
          const port = addCard.querySelector('#sync-add-port');
          if (host) host.value = p.host;
          if (port) port.value = String(p.port);
        };
        row.appendChild(useBtn);
        addCard.appendChild(row);
      }
    }

    const tip = el('p', 'muted', '正常情况不用管这里：设备会被自动发现。搜不到（组播被挡/跨网段）时手输对端 IP，端口留空自动探测。');
    addCard.appendChild(tip);

    const row2 = el('div', 'row');
    const host = el('input');
    host.id = 'sync-add-host';
    host.placeholder = '对端 IP，如 192.168.1.23';
    host.style.cssText = 'flex:1.6;height:32px;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:0 10px;outline:none;user-select:text';
    const port = el('input');
    port.id = 'sync-add-port';
    port.placeholder = '端口(可选)';
    port.maxLength = 5;
    port.style.cssText = 'flex:1;height:32px;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:0 10px;outline:none;user-select:text';
    const addBtn = el('button', 'btn', '添加');
    addBtn.style.marginLeft = '8px';
    addBtn.onclick = async () => {
      if (!host.value.trim()) return toast('请输入对端 IP', true);
      addBtn.disabled = true;
      const resp = await jbi.invoke('sync:addPeer', { host: host.value.trim(), port: Number(port.value) || 0 });
      addBtn.disabled = false;
      if (!resp?.ok) toast(resp?.message || '添加失败', true);
      else toast('已添加，正在同步…');
      render();
    };
    row2.appendChild(host);
    row2.appendChild(port);
    row2.appendChild(addBtn);
    addCard.appendChild(row2);
  };
}

/** ===== 设置页 ===== */

function renderSettingsPage(page) {
  page.appendChild(el('h1', '', '设置'));
  const s = state.settings;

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
  themeCard.appendChild(el('div', 'muted', '「纯黑（OLED）」只把浏览器界面（工具栏、内部页）压成纯黑；网页那一侧是拿站点自己的白底去反相的，底色由站点决定，不跟着变纯黑。'));
  mkSwitch(themeCard, '网页强制深色', 'forceDarkPages',
    '浅色主题时不生效。切主题或改这里的开关，已打开的网页会立刻重新判定（站点自带深色配色、或页面背景本来就是黑的，会放过它）；唯一例外：关了 JavaScript 的标签只能当场撤掉反相，要加回来得重新加载那个页面');
  page.appendChild(themeCard);

  // 搜索与浏览
  const browseCard = el('div', 'card');
  browseCard.innerHTML = `<h2 style="margin-top:0">搜索与浏览</h2>`;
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

  mkSwitch(browseCard, '启用 JavaScript', 'javaScriptEnabled', '关掉后所有标签页都不执行网页脚本；油猴脚本、广告过滤、已注入的深色反相照旧，但该标签打不开开发者工具，密码自动填充与「站点本来就暗」的智能判定用不了');
  mkSwitch(browseCard, '载入图片', 'loadImages', '关掉后网页不再请求图片（实测：请求在出门前就被拦掉，站点侧收不到）；已经加载出来的那张不受影响，重新加载页面才生效');
  mkSwitch(browseCard, 'Do Not Track', 'doNotTrack', '向网站发送「请勿追踪」请求头');
  mkSwitch(browseCard, '页面视频嗅探', 'mediaSniffing', '在每条网络响应上认视频地址（m3u8 / mpd / mp4 / webm …），并扫页面里的 video 标签拿片名、封面、时长。清单只在内存里，跟着标签走、换页就清，不落盘；关掉后顶栏 🎬 不再计数，已收集的一律作废。');
  page.appendChild(browseCard);

  // 广告过滤
  const adCard = el('div', 'card');
  adCard.id = 'adblock-card';
  page.appendChild(adCard);

  // 下载
  const dlCard = el('div', 'card');
  dlCard.innerHTML = '<h2 style="margin-top:0">下载</h2>';
  mkSwitch(dlCard, '每次下载前询问保存位置', 'askDownloadLocation');
  const dirRow = el('div', 'row');
  dirRow.id = 'download-dir-row';
  dirRow.style.margin = '8px 0';
  dlCard.appendChild(dirRow);
  const renderDirRow = async () => {
    const cur = await jbi.invoke('settings:get', {});
    state.settings = { ...(state.settings || {}), ...cur };
    dirRow.textContent = '';
    const left = el('div', 'grow');
    left.appendChild(el('div', '', '下载目录'));
    const shown = cur.downloadPath ? `指定：${cur.downloadPath}` : `系统默认：${cur.downloadDir}`;
    left.appendChild(el('div', 'muted', `${shown}（「询问保存位置」开着时以你每次选的为准）`));
    dirRow.appendChild(left);
    const pick = el('button', 'btn ghost', cur.downloadPath ? '更改…' : '选择…');
    pick.id = 'btn-download-dir';
    pick.onclick = async () => {
      const dir = await jbi.invoke('downloads:chooseDir', {});
      if (dir) { await setSetting('downloadPath', dir); await renderDirRow(); toast(`下载目录已设为 ${dir}`); }
    };
    dirRow.appendChild(pick);
    if (cur.downloadPath) {
      const reset = el('button', 'btn ghost', '恢复默认');
      reset.id = 'btn-download-dir-reset';
      reset.onclick = async () => { await setSetting('downloadPath', ''); await renderDirRow(); };
      dirRow.appendChild(reset);
    }
  };
  renderDirRow();
  page.appendChild(dlCard);

  // 数据
  const dataCard = el('div', 'card');
  dataCard.innerHTML = `<h2 style="margin-top:0">数据 · ${spaceName()}</h2>`;
  const clearRow = el('div', 'row');
  const clearAll = el('button', 'btn danger', `清空「${spaceName()}」历史记录`);
  clearAll.onclick = async () => {
    if (confirm(`确定清空「${spaceName()}」的全部历史？（不影响另一个空间，也不影响手机端）`)) {
      await jbi.invoke('history:clear', {});
      await refreshData();
      toast('已清空');
    }
  };
  clearRow.appendChild(clearAll);
  dataCard.appendChild(clearRow);
  page.appendChild(dataCard);

  // 独立空间的验证锁
  const spaceCard = el('div', 'card');
  spaceCard.id = 'space-lock-card';
  page.appendChild(spaceCard);
  renderSpaceLockCard();

  renderAdblockCard();
}

/** ===== 独立空间验证锁（设置页） ===== */

async function renderSpaceLockCard() {
  const card = $('#space-lock-card');
  if (!card) return;
  const lock = state.spaceLock = await jbi.invoke('space:lockStatus', {});
  card.innerHTML = '<h2 style="margin-top:0">独立空间</h2>';

  const follow = lock.mode !== 'PIN';
  const st = el('div', 'muted');
  st.dataset.helloState = lock.hello.state;
  st.dataset.mode = lock.mode;
  st.dataset.pinConfigured = String(lock.privateConfigured);
  const helloLine = lock.helloEnabled
    ? `Windows Hello：${lock.hello.available ? '可用' : '不可用'} —— ${esc(lock.hello.reason)}`
    : 'Windows Hello：已关闭（下面开关可以再打开）';
  const keyLine = lock.keyError
    ? `<br>本机的主密钥：取不到（${esc(lock.keyError)}）—— 这时候「跟随 Windows 登录」兑现不了，会退回问 PIN。`
    : `<br>独立空间的书签、历史、密码落盘都用这把钥匙加密（来源：${esc(lock.keySource)}）。`
      + '换别的 Windows 账户、把资料目录拷走都读不出来。';
  st.innerHTML = `${follow
    ? '现在<b>不再问第二个口令</b>：独立空间跟着你的 Windows 登录走 —— 登着就能进，没登就只有一堆解不开的密文。'
      + '代价要说清楚：别人用你这台<b>已经登录</b>的电脑打开浏览器，照样能看见。<br>'
      + '想连这一点也挡住，就改成要 PIN。'
    : '现在每次进独立空间都要输 PIN，切回主空间不用；冷启动总在主空间。<br>'
      + '忘了 PIN 没法找回，只能输原 PIN 取消，或删掉资料目录里的 space-lock.json。'
  }${keyLine}<br>${helloLine}`;
  card.appendChild(st);

  const helloRow = el('div', 'row');
  helloRow.style.margin = '10px 0 4px';
  helloRow.appendChild(el('div', 'grow', '<div>用 Windows Hello 验证</div><div class="muted">开了 PIN 时，验证对话框里多一个按钮，点它走系统 PIN / 指纹 / 人脸</div>'));
  const sw = el('label', 'switch');
  sw.innerHTML = `<input type="checkbox" ${lock.helloEnabled ? 'checked' : ''}><span class="track"></span>`;
  sw.querySelector('input').onchange = async (e) => {
    state.spaceLock = await jbi.invoke('space:setHello', { enabled: e.target.checked });
    await renderSpaceLockCard();
  };
  helloRow.appendChild(sw);
  card.appendChild(helloRow);

  const btnRow = el('div', 'row');
  btnRow.style.marginTop = '8px';
  const pinBtn = el('button', 'btn ghost', lock.privateConfigured ? '修改 PIN' : '设置 PIN，进空间要输');
  pinBtn.onclick = () => pinDialog(lock);
  btnRow.appendChild(pinBtn);
  if (!follow) {
    const offBtn = el('button', 'btn ghost', '取消口令，改成跟随 Windows 登录');
    offBtn.onclick = () => removePinDialog(lock);
    btnRow.appendChild(offBtn);
  }
  const recheck = el('button', 'btn ghost', '重新检测 Windows Hello');
  recheck.onclick = async () => {
    recheck.disabled = true;
    recheck.textContent = '检测中…';
    state.spaceLock = await jbi.invoke('space:lockStatus', { force: true });
    await renderSpaceLockCard();
  };
  btnRow.appendChild(recheck);
  card.appendChild(btnRow);
}

/** 一个口令输入的小弹窗，字段由 specs 决定；onOk 返回 {ok,error} 或 {ok,toast} */
function pinModal({ title, note, specs, okLabel, onOk, after }) {
  const mask = el('div', 'modal-mask');
  const modal = el('div', 'modal');
  modal.appendChild(el('h3', '', title));
  if (note) modal.appendChild(el('p', 'muted', note));
  const err = el('p');
  err.id = 'pinmodal-error';
  err.style.cssText = 'color:var(--danger);margin:6px 0 0;min-height:1em';
  modal.appendChild(err);
  const inputs = specs.map((s, idx) => {
    const i = el('input');
    i.id = `pinmodal-${idx}`;
    i.type = 'password';
    i.placeholder = s.placeholder;
    i.style.cssText = 'width:100%;height:40px;font-size:17px;letter-spacing:4px;text-align:center;margin-top:8px;user-select:text';
    modal.appendChild(i);
    return i;
  });
  const row = el('div', 'row');
  row.style.marginTop = '12px';
  const cancel = el('button', 'btn ghost', '取消');
  cancel.onclick = () => mask.remove();
  const ok = el('button', 'btn', okLabel);
  ok.id = 'pinmodal-ok';
  row.appendChild(cancel);
  row.appendChild(ok);
  modal.appendChild(row);
  mask.appendChild(modal);
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  document.body.appendChild(mask);
  setTimeout(() => inputs[0].focus(), 50);

  async function go() {
    ok.disabled = true;
    err.textContent = '处理中…';
    let fail = null;
    try {
      const r = await onOk(inputs.map((i) => i.value));
      if (r && !r.ok) fail = r.error || '没成功';
      else {
        mask.remove();
        if (r && r.toast) toast(r.toast);
        if (after) await after();
      }
    } catch (e) {
      fail = `出错了：${e.message}`;
    } finally {
      ok.disabled = false;
      if (fail) err.textContent = fail; else if (mask.isConnected) err.textContent = '';
    }
  }
  ok.onclick = go;
  for (const i of inputs) i.onkeydown = (e) => { if (e.key === 'Enter') go(); };
}

function pinDialog(lock) {
  const needCurrent = lock.privateConfigured;
  const specs = [];
  if (needCurrent) specs.push({ placeholder: '原 PIN' });
  specs.push({ placeholder: `新 PIN（至少 ${lock.minPinLength} 位）` }, { placeholder: '再输一遍确认' });
  pinModal({
    title: needCurrent ? '修改独立空间 PIN' : '设置独立空间 PIN',
    note: needCurrent
      ? '改完下次进独立空间就用新 PIN；忘了没法找回。'
      : `至少 ${lock.minPinLength} 位；口令只存随机盐 + PBKDF2 哈希，明文不落盘，忘了没法找回。`,
    specs,
    okLabel: '保存',
    // 第一次设 PIN 时没有「原 PIN」那一栏，字段整体往前挪一位
    onOk: async (values) => {
      const current = needCurrent ? values[0] : null;
      const next = values[needCurrent ? 1 : 0];
      const again = values[needCurrent ? 2 : 1];
      if (next.length < lock.minPinLength) return { ok: false, error: `PIN 至少 ${lock.minPinLength} 位` };
      if (next !== again) return { ok: false, error: '两次输入不一样' };
      const r = await jbi.invoke('space:setPin', { pin: next, currentPin: current || null });
      return r.ok ? { ok: true, toast: 'PIN 已保存' } : r;
    },
    after: renderSpaceLockCard,
  });
}

function removePinDialog(lock) {
  pinModal({
    title: '取消口令验证',
    note: '改成「跟随 Windows 登录」：进独立空间不再问口令，数据仍用你这把 Windows 登录钥匙加密。'
      + '要改这一步得先输对现在的 PIN —— 不然坐到你电脑前的人一按就绕过了。',
    specs: [{ placeholder: '当前 PIN' }],
    okLabel: '取消口令验证',
    onOk: async ([pin]) => {
      const r = await jbi.invoke('space:removePin', { pin });
      return r.ok ? { ok: true, toast: '已改成跟随 Windows 登录' } : r;
    },
    after: async () => {
      state.spaceLock = await jbi.invoke('space:lockStatus', {});
      applySpace();
      await renderSpaceLockCard();
    },
  });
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

/** ===== 页面视频（嗅探清单） ===== */

function renderVideosPage(page) {
  const s = state.sniff;
  page.appendChild(el('h1', '', '页面视频'));

  const head = el('div', 'row');
  const rescan = el('button', 'btn', '重新嗅探');
  rescan.onclick = async () => {
    rescan.disabled = true;
    rescan.textContent = '嗅探中…';
    state.sniff = await jbi.invoke('sniff:rescan', {});
    renderInternalPage(INTERNAL_PREFIX + 'videos');
  };
  head.appendChild(rescan);
  if (s.pageUrl) {
    const back = el('button', 'btn ghost', '回到原页面');
    back.style.marginLeft = '8px';
    back.onclick = () => navigateActive(s.pageUrl);
    head.appendChild(back);
  }
  page.appendChild(head);
  page.appendChild(el('p', 'muted', `嗅探来源：${esc(s.pageUrl || '（这个标签还不是网页）')}`));

  if (!s.items.length) {
    const card = el('div', 'card');
    card.style.marginTop = '12px';
    card.appendChild(el('div', 'empty', '没嗅到可取用的视频地址'));
    card.appendChild(el('div', 'muted', '可以照这几条排查：① 先把页面里的视频点起来播一会儿（流媒体要等播放器发出请求才有货），再点上面「重新嗅探」；② 这个标签关了 JavaScript 时页面层扫不了，只剩网络层那条路；③ 只有 blob:/data: 的页面内对象地址拿不到手，这类本来也只在页面里播得起来。'));
    page.appendChild(card);
    updateSniffEntry(activeTab(), true);
    return;
  }

  const card = el('div', 'card');
  card.style.marginTop = '12px';
  page.appendChild(card);
  for (const it of s.items) {
    const row = el('div', 'list-item');
    const thumb = it.poster
      ? `<img class="sniff-thumb" src="${esc(it.poster)}" alt="">`
      : '<div class="sniff-thumb" style="text-align:center;line-height:54px;color:var(--text-3)">🎬</div>';
    const meta = [it.format, it.host, it.durationLabel, it.bytesLabel, it.viaNetwork ? '网络层' : '页面层'].filter(Boolean).join(' · ');
    row.innerHTML = `${thumb}<div class="li-main"><div class="li-title">${esc(it.displayName)}</div>
      <div class="li-sub">${esc(meta)}</div>
      <div class="li-sub" style="word-break:break-all;white-space:normal">${esc(it.url)}</div></div>`;
    const streamy = it.kind === 'hls' || it.kind === 'dash';
    const play = el('button', 'btn', it.playable ? '播放' : '系统播放器');
    play.title = it.playable ? '在新标签里用 Chromium 播' : 'Chromium 不播这种流，交给系统默认程序';
    play.onclick = async () => {
      const r = await jbi.invoke('sniff:action', { cmd: it.playable ? 'play' : 'external', url: it.url, tabId: s.tabId });
      if (!r.ok) toast(r.error || '没打开', true);
      else if (!it.playable) toast(`已交给系统默认程序打开（Chromium 放不了 ${it.format}）`);
    };
    const dl = el('button', 'btn ghost', '下载');
    dl.title = streamy ? '下的是清单文件（.m3u8/.mpd），不是视频本身；要整条流请用播放器或第三方下载器' : '下载到本机下载目录';
    dl.onclick = async () => {
      const r = await jbi.invoke('sniff:action', { cmd: 'download', url: it.url, tabId: s.tabId });
      if (r.ok) { dl.textContent = '已加入下载'; toast(streamy ? '清单已开始下载（那是个文本清单，不是视频）' : '已开始下载，进度在「下载内容」里'); }
      else toast(r.error || '下载没起来', true);
    };
    const cp = el('button', 'btn ghost', '复制链接');
    cp.onclick = async () => {
      const r = await jbi.invoke('sniff:action', { cmd: 'copy', url: it.url, tabId: s.tabId });
      toast(r.ok ? '已复制' : (r.error || '复制失败'), !r.ok);
    };
    row.appendChild(play);
    row.appendChild(dl);
    row.appendChild(cp);
    card.appendChild(row);
  }
  const fromNetwork = s.items.filter((x) => x.viaNetwork).length;
  page.appendChild(el('p', 'muted', `共 ${s.items.length} 条 · 网络层抓到 ${fromNetwork} 条 · 页面层扫出 ${s.items.length - fromNetwork} 条 · 换页就清空`));
  updateSniffEntry(activeTab(), true);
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
      <li>主空间 / 独立空间：Cookie、站点数据、历史、书签、密码各一份，脚本与过滤规则共用（同 Android 版）</li>
      <li>深色主题为默认值，浅色网页会自动反相成深色（设置 → 外观 → 网页强制深色）</li>
    </ul>`));

  // 出问题时第一件想要的是「过程记录在哪」，所以路径和入口都摆在这页
  const logPath = state.appInfo?.logPath || '';
  const diag = el('div', 'card');
  diag.appendChild(el('p', '', '<b>诊断</b>'));
  diag.appendChild(el('p', 'muted', logPath
    ? `主进程日志（启动、报错、崩溃恢复都写在这一份里）：<br><span style="word-break:break-all">${esc(logPath)}</span>`
    : '主进程日志没能建出来（磁盘或权限问题），报错只在控制台输出。'));
  const row = el('div', 'row');
  const openLog = el('button', 'btn ghost', '打开日志');
  openLog.onclick = async () => {
    openLog.disabled = true;
    try {
      const r = await jbi.invoke('app:openLog', {});
      if (r && r.ok === false) toast(r.error || '日志没能打开', true);
    } catch (e) {
      toast(`打开日志失败：${e.message}`, true);
    } finally {
      openLog.disabled = false;
    }
  };
  row.appendChild(openLog);
  diag.appendChild(row);
  page.appendChild(diag);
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
  const prevSpace = state.space;
  state.tabs = s.tabs;
  state.activeId = s.activeId;
  state.space = s.space || state.space;
  state.tabCountBySpace = s.tabCountBySpace || state.tabCountBySpace;
  applySpace();
  // 切空间等于换了一库数据，先刷新再画
  if (prevSpace !== state.space) await refreshData();
  // 每个标签各有一份嗅探清单，活动标签一变就要重新拉（主进程也会推，这里兜住先后顺序）
  if (prevActive !== s.activeId || prevSpace !== state.space) state.sniff = await jbi.invoke('sniff:list', {});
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

jbi.on('sniff:state', (d) => {
  state.sniff = d || { items: [], pageUrl: '', pageTitle: '', tabId: null };
  const t = activeTab();
  updateSniffEntry(t, isInternal(t));
  if (activePage === 'videos') renderInternalPage(INTERNAL_PREFIX + 'videos');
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
  if (cmd === 'focus-address') { addrInput.focus(); addrInput.select(); }
  if (cmd === 'history') openInternal('history');
  if (cmd === 'downloads') openInternal('downloads');
  if (cmd === 'bookmarks') openInternal('bookmarks');
  if (cmd === 'devtools-blocked') toast('这个标签占着调试器（设置里关了「启用 JavaScript」），要用开发者工具先把 JavaScript 打开');
  if (cmd === 'page-unresponsive') toast('这个页面长时间没响应：可以点刷新，或等它自己缓过来');
  if (cmd === 'main-error') toast('主进程处理出错（详情已写日志，关于页可打开）', true);
});

/** 在渲染层这一侧换标签（焦点在 chrome 时用；网页里的同类按键由主进程拦） */
function cycleTabs(delta) {
  const tabs = state.tabs;
  if (tabs.length < 2) return;
  const idx = tabs.findIndex((t) => t.id === state.activeId);
  const next = tabs[(idx + delta + tabs.length) % tabs.length];
  if (next) jbi.invoke('tabs:action', { cmd: 'activate', id: next.id });
}
/** Ctrl+1..8 定位第 n 个标签，Ctrl+9 去最后一个（和 Chrome 一致） */
function jumpToTab(n) {
  const tab = n === 9 ? state.tabs[state.tabs.length - 1] : state.tabs[n - 1];
  if (tab) jbi.invoke('tabs:action', { cmd: 'activate', id: tab.id });
}

document.addEventListener('keydown', (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  const shift = e.shiftKey;
  if (!ctrl) {
    if (key === 'f5') { e.preventDefault(); jbi.invoke('tabs:action', { cmd: 'reload' }); }
    return;
  }
  // 带 shift 的组合必须先判：Ctrl+Shift+T 不能被 Ctrl+T 那条吞掉
  if (!shift && key === 'l') {
    e.preventDefault();
    addrInput.focus();
    addrInput.select();
  } else if (!shift && key === 'f') {
    e.preventDefault();
    openFind();
  } else if (!shift && key === 'd') {
    e.preventDefault();
    toggleBookmark();
  } else if (!shift && key === 't') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'new' });
  } else if (shift && key === 't') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'newIncognito' });
  } else if (!shift && key === 'w') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'close' });
  } else if (!shift && key === 'r') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'reload' });
  } else if (!shift && key === 'h') {
    e.preventDefault();
    openInternal('history');
  } else if (!shift && key === 'j') {
    e.preventDefault();
    openInternal('downloads');
  } else if (shift && key === 'o') {
    e.preventDefault();
    openInternal('bookmarks');
  } else if (key === '=' || key === '+') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'zoomIn' });
  } else if (key === '-' || key === '_') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'zoomOut' });
  } else if (key === '0') {
    e.preventDefault();
    jbi.invoke('tabs:action', { cmd: 'zoomReset' });
  } else if (!shift && key === 'tab') {
    e.preventDefault();
    cycleTabs(1);
  } else if (shift && key === 'tab') {
    e.preventDefault();
    cycleTabs(-1);
  } else if (key === 'pagedown' || key === 'pageup') {
    e.preventDefault();
    cycleTabs(key === 'pagedown' ? 1 : -1);
  } else if (!shift && /^[1-9]$/.test(key)) {
    e.preventDefault();
    jumpToTab(Number(key));
  }
});

/** Ctrl+滚轮缩放：网页里的滚轮由主进程的 zoom-changed 接，这里只管焦点在顶栏时 */
let lastWheelZoom = 0;
window.addEventListener('wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey) || !e.deltaY) return;
  e.preventDefault();
  const now = Date.now();
  if (now - lastWheelZoom < 80) return;
  lastWheelZoom = now;
  jbi.invoke('tabs:action', { cmd: e.deltaY < 0 ? 'zoomIn' : 'zoomOut' });
}, { passive: false });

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
  applySpace();
  // 锁状态要问 Windows Hello（可能等 PowerShell 一秒），别挡住首屏：拿到后再刷徽标提示
  jbi.invoke('space:lockStatus', {}).then((lock) => { state.spaceLock = lock; applySpace(); }).catch(() => { /* 拿不到就照常输 PIN */ });
  await refreshData();
  reportLayout();
})().catch((e) => {
  // 首屏数据取不到时界面是死的，光靠 console 没人看得见
  console.error('[ui] 启动失败:', e);
  stickyError(`界面启动失败：${(e && e.message) || e}。重启应用试试；过程记录在「关于」页能打开的主进程日志里`);
});
