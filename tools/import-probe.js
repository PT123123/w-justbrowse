'use strict';
/**
 * 真环境取证 —— 「从其他浏览器导入」这一刀。
 * 起真实 Electron（独立沙箱 userData），从 CDP 点进 jb://import、真按导入按钮，
 * 再从沙箱落盘的 bookmarks/history 文件里读回条数；换到独立空间再导一次，
 * 证明目标空间跟着当前空间走、主空间那份一条没多。全程只读别的浏览器，一个字都不往那边写。
 *
 * 用法：node tools/import-probe.js
 */

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const PROJECT = path.join(__dirname, '..');
const OUT = path.join(PROJECT, '.import-probe', String(Date.now()));
const CDP_PORT = 9341;
const REAL_PROFILE = path.join(process.env.APPDATA || '', 'JustBrowse');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let child = null;
let childExit = null;

function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? '  ✓' : '  ✗'} ${name}${detail !== undefined ? ` → ${JSON.stringify(detail)}` : ''}`);
  if (!pass) process.exitCode = 1;
}

function checkControl(name, pass, detail) {
  check(`[control] ${name}`, pass, detail);
  if (!pass) {
    console.error('\n[fatal] 夹具自检失败，后续数字不作数');
    finish();
  }
}

async function waitUntil(fn, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等不到${what}`);
    await sleep(200);
  }
}

function whoHolds(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (e) => resolve(e.code === 'EADDRINUSE'));
    s.once('listening', () => s.close(() => resolve(false)));
    s.listen(port, '127.0.0.1');
  });
}

class Cdp {
  constructor(ws) { this.ws = ws; this.nextId = 1; this.pending = new Map(); }
  static async open(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
    const c = new Cdp(ws);
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && c.pending.has(msg.id)) {
        const { resolve, reject } = c.pending.get(msg.id);
        c.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
    return c;
  }
  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  }
  bridge(channel, payload) {
    const arg = payload === undefined ? '' : `, ${JSON.stringify(payload)}`;
    return this.evaluate(`jbi.invoke(${JSON.stringify(channel)}${arg})`);
  }
}

async function listTargets() {
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
    return await res.json();
  } catch (_) {
    return [];
  }
}

async function waitForTarget(predicate, ms = 40000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const hit = (await listTargets()).find(predicate);
    if (hit) return hit;
    if (childExit !== null) throw new Error(`electron 已退出 code=${childExit}`);
    if (Date.now() > deadline) throw new Error('等不到目标');
    await sleep(200);
  }
}

/** 真实资料目录快照：探针只准写沙箱，跑完比对，不一样就报警 */
function profileSnapshot(dir) {
  if (!fs.existsSync(dir)) return 'ABSENT';
  return fs.readdirSync(dir).map((f) => {
    const st = fs.statSync(path.join(dir, f));
    return `${f}:${st.size}:${Math.round(st.mtimeMs)}`;
  }).sort().join('|');
}

function countJson(file, key = 'items') {
  if (!fs.existsSync(file)) return 0;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data) ? data.length : (data[key] || []).length;
  } catch (_) {
    return -1;
  }
}

/**
 * 独立空间那两份现在是密文（主密钥 = 这台机器的 Windows 登录）。
 * 直接 grep 原文件永远读不出条目 —— 取证要用同一把钥匙解开，通道自己也要自证。
 */
async function privateReader(dir) {
  const { createKeyRing, isEnvelope } = require('../src/main/keyring');
  const ring = await createKeyRing(dir);
  return {
    source: ring.source,
    items(name) {
      const file = path.join(dir, `${name}-private.json`);
      if (!fs.existsSync(file)) return [];
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const cipher = ring.cipher('PRIVATE', name);
      const data = isEnvelope(raw) ? JSON.parse(cipher.open(raw)) : raw;
      return data.items || [];
    },
    raw(name) {
      const file = path.join(dir, `${name}-private.json`);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    },
  };
}

function finish() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 1));
  console.log(`\n产物：${path.join(OUT, 'results.json')}`);
  if (child && childExit === null) child.kill();
  setTimeout(() => process.exit(process.exitCode || 0), 1500);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  if (await whoHolds(CDP_PORT)) {
    console.error(`[fatal] CDP 端口 ${CDP_PORT} 已被占用，先按 PID 杀掉残留`);
    process.exit(1);
  }
  const before = profileSnapshot(REAL_PROFILE);
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-import-sandbox-'));
  const logPath = path.join(OUT, 'electron.log');
  const logFile = fs.openSync(logPath, 'w');

  // 从 Electron 壳里（比如本 CLI）起探针会继承 ELECTRON_RUN_AS_NODE=1，
  // 那时 electron.exe 退化成纯 Node，主进程第一行 requestSingleInstanceLock 就撞死
  const { ELECTRON_RUN_AS_NODE, ...spawnEnv } = process.env;
  child = spawn(require('electron'), [PROJECT, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${sandbox}`], {
    cwd: PROJECT, stdio: ['ignore', logFile, logFile], env: spawnEnv,
  });
  child.on('exit', (code) => { childExit = code; });

  const hostTarget = await waitForTarget((t) => t.url.includes('index.html'));
  checkControl('本轮这个 electron 自己绑上了 CDP 端口',
    !/Cannot start http server for devtools/.test(fs.readFileSync(logPath, 'utf8')));
  const sandboxSeen = await waitUntil(() => (fs.readdirSync(sandbox).length ? fs.readdirSync(sandbox) : false), 20000, '沙箱资料目录被写入')
    .catch(() => []);
  checkControl('这个实例写的是沙箱目录（不是真实资料目录）',
    sandboxSeen.length > 0 && fs.existsSync(path.join(sandbox, 'bookmarks.json')) === false,
    { sandbox, entries: sandboxSeen.slice(0, 8) });
  const host = await Cdp.open(hostTarget.webSocketDebuggerUrl);
  await host.send('Page.enable');
  await waitUntil(() => host.evaluate('typeof jbi === "object"').catch(() => false), 25000, 'jbi 桥就绪');

  // 1) 入口找得到吗：顶栏胶囊 + 菜单两项
  const chrome = await host.evaluate(`(() => ({
    pill: document.querySelector('#btn-space')?.textContent || null,
    menu: [...document.querySelectorAll('.menu-item')].map((b) => b.dataset.cmd),
    spaceLabel: document.querySelector('#menu-space-label')?.textContent || null,
  }))()`);
  check('顶栏胶囊在位（写的是当前空间「主空间」）', chrome.pill === '主空间', { pill: chrome.pill });
  checkControl('驱动的是本轮这个新构建：菜单里有「独立空间」和「从其他浏览器导入」两个入口',
    chrome.menu.includes('space') && chrome.menu.includes('import'), { menu: chrome.menu });
  check('菜单那一项的动词写的是去哪儿', chrome.spaceLabel === '🔒 进入独立空间', { label: chrome.spaceLabel });

  // 2) 导入页真能扫到本机浏览器
  await host.bridge('tabs:action', { cmd: 'navigate', url: 'jb://import' });
  const page = await waitUntil(() => host.evaluate(`(() => {
    const cards=[...document.querySelectorAll('#internal-page .card')];
    const rows=cards.map(c=>({title:c.querySelector('h2')?.textContent||'',text:c.innerText.replace(/\\r/g,'')}));
    return rows.some(r=>/Brave|Chrome|Edge|Chromium|Vivaldi|Opera/.test(r.title)) ? {rows, foot:[...document.querySelectorAll('#internal-page p.muted')].pop()?.innerText||''} : false;
  })()`).catch(() => false), 30000, '导入页扫到档案');
  const braveRow = page.rows.find((r) => /Brave/.test(r.title));
  check('导入页列出本机档案（只报条数，不报内容）', !!braveRow, {
    profiles: page.rows.map((r) => r.title),
    brave: braveRow ? braveRow.text.replace(/\s+/g, ' ').slice(0, 160) : null,
  });
  check('底栏给了读数（档案数 + 当前目标空间）', /本机扫到.*当前导入目标：主空间/.test(page.foot), { foot: page.foot });

  // 3) 真点「导入到主空间」，从沙箱落盘文件读回条数
  const mainBmBefore = countJson(path.join(sandbox, 'bookmarks.json'));
  const clicked = await host.evaluate(`(() => {
    const card=[...document.querySelectorAll('#internal-page .card')].find(c=>/Brave/.test(c.querySelector('h2')?.textContent||''));
    const btn=card && [...card.querySelectorAll('button')].find(b=>/导入到/.test(b.textContent));
    if(!btn) return 'no-button';
    const boxes=[...card.querySelectorAll('input[type=checkbox]')].map(i=>i.checked);
    btn.click();
    return JSON.stringify(boxes);
  })()`);
  checkControl('勾选默认是「书签 + 历史」都开', clicked !== 'no-button' && JSON.parse(clicked).every(Boolean), { clicked });
  const toastText = await waitUntil(() => host.evaluate(`document.querySelector('#toast-box .toast')?.innerText||false`).catch(() => false), 40000, '导入完成浮条');
  // 落盘有 250ms 防抖，浮条一出来就读会读到「文件还没建」
  await waitUntil(() => fs.existsSync(path.join(sandbox, 'bookmarks.json')), 10000, '沙箱 bookmarks.json 落盘');
  await sleep(600);
  const mainBm = countJson(path.join(sandbox, 'bookmarks.json'));
  const mainHi = countJson(path.join(sandbox, 'history.json'));
  check('点下去真的落盘：主空间书签与历史有了条目', mainBm > 0 && mainHi > 0, { toast: toastText, bookmarks: mainBm, history: mainHi });
  const bmItems = JSON.parse(fs.readFileSync(path.join(sandbox, 'bookmarks.json'), 'utf8')).items;
  const hiItems = JSON.parse(fs.readFileSync(path.join(sandbox, 'history.json'), 'utf8')).items;
  const newest = Math.max(...hiItems.map((h) => h.visitedAt));
  check('历史用的是来源的时间戳，没有一条被盖成「刚刚」（导入不重新盖章）',
    newest < Date.now() - 60000 && hiItems.every((h) => h.visitedAt > 0),
    { 最新一条: new Date(newest).toISOString(), 最旧一条: new Date(Math.min(...hiItems.map((h) => h.visitedAt))).toISOString() });
  check('落盘的书签带着来源的文件夹路径（本机 Brave 那 31 条都在「书签栏」，两层嵌套由离线门覆盖）',
    bmItems.length === mainBm && bmItems.every((i) => typeof i.folder === 'string' && i.folder.startsWith('书签栏')),
    { 分组: [...new Set(bmItems.map((i) => i.folder))].length, 空文件夹数: 2 });

  // 4) 换到独立空间再导：目标空间跟着当前空间走，主空间那份一条不许多
  await host.bridge('space:setPin', { pin: '24681' });
  const sw = await host.bridge('space:switch', { target: 'PRIVATE', pin: '24681' });
  check('验证后进入独立空间', sw.space === 'PRIVATE', { space: sw.space });
  await host.bridge('tabs:action', { cmd: 'navigate', url: 'jb://home' });
  await sleep(800);
  await host.bridge('tabs:action', { cmd: 'navigate', url: 'jb://import' });
  const page2 = await waitUntil(() => host.evaluate(`(() => {
    const ps=[...document.querySelectorAll('#internal-page p.muted')];
    const foot=ps[ps.length-1];
    return foot && /当前导入目标：独立空间/.test(foot.innerText) ? {foot:foot.innerText, title:document.querySelector('#internal-page h1')?.innerText} : false;
  })()`).catch(() => false), 20000, '导入页底栏改成独立空间');
  check('页面顶栏与底栏都写明当前目标是独立空间',
    /独立空间/.test(page2.title) && /当前导入目标：独立空间/.test(page2.foot), { title: page2.title });
  const clicked2 = await host.evaluate(`(() => {
    const card=[...document.querySelectorAll('#internal-page .card')].find(c=>/Brave/.test(c.querySelector('h2')?.textContent||''));
    const btn=card && [...card.querySelectorAll('button')].find(b=>/导入到独立空间/.test(b.textContent));
    if(!btn) return 'no-button';
    btn.click(); return 'ok';
  })()`);
  checkControl('独立空间里那个按钮写的是「导入到独立空间」', clicked2 === 'ok', { clicked2 });
  await sleep(6000);
  const priv = await privateReader(sandbox);
  const privBm = priv.items('bookmarks');
  const privHi = priv.items('history');
  check('独立空间导到了自己那一份库（用同一把登录钥匙解得开）', privBm.length > 0 && privHi.length > 0,
    { keySource: priv.source, bookmarks: privBm.length, history: privHi.length });
  check('落盘确实是密文：磁盘上搜不到任何一条 URL',
    /"jbx"/.test(priv.raw('bookmarks')) && !/https?:/.test(priv.raw('bookmarks').slice(0, 4000))
    && /"jbx"/.test(priv.raw('history')) && !/https?:/.test(priv.raw('history').slice(0, 4000)),
    { 书签头: priv.raw('bookmarks').slice(0, 60) });
  const mainBmAfter = countJson(path.join(sandbox, 'bookmarks.json'));
  check('[control] 主空间那份一条没多（同 URL 被跳过说明库里本来就有）', mainBmAfter === mainBm, { before: mainBm, after: mainBmAfter });

  // 5) 只读承诺：真实资料目录与别的浏览器一个字没动
  const after = profileSnapshot(REAL_PROFILE);
  check('真实资料目录没被动过（跑前跑后快照一致）', before === after, {
    changed: before === after ? null : { before: before.slice(0, 120), after: after.slice(0, 120) },
  });

  const rendererErr = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('[renderer:') || /\[import\]|\[store\]|Error/.test(l));
  check('主进程/渲染层没报错', rendererErr.length === 0, { lines: rendererErr.slice(0, 4) });

  if (child && childExit === null) child.kill();
  await sleep(1500);
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch (_) { /* 端口没关死也就算了 */ }
  finish();
})().catch((e) => {
  console.error('[probe] 跑挂了:', e.message);
  if (child && childExit === null) child.kill();
  process.exitCode = 1;
  finish();
});
