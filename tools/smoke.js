'use strict';
/**
 * 真环境验收 — 启动真实 Electron（独立沙箱 userData + 本地 HTTP 站点），用 CDP 驱动，
 * 逐条量出数字：默认深色、网页强制深色的 light/dark 双臂、独立空间验证锁的两档（跟随 Windows 登录 / PIN，
 * 含 Windows Hello 可用性、DPAPI 主密钥真取到、独立空间落盘是密文）、
 * 主空间与独立空间的 Cookie / 历史 / 脚本 / 广告过滤隔离、越界切空间、GM_openInTab 归属、
 * 「启用 JavaScript」「载入图片」「Do Not Track」「页面缩放」「广告过滤」「默认搜索引擎」各开关的开/关双臂、
 * 「深色变体」的界面底色、关脚本标签里网页强制深色的加与撤（撤走 CDP 的 DOM 域，加只能等重新加载）。
 * 起进程前先验 CDP 端口是空的：上一轮跑剩的 electron 占着端口的话，这一轮每个「目标」都来自那个旧实例。
 * 最后换一个沙箱重开一次（coldStartPhase）：预先钉好 PIN、写好上次的标签，
 * 量冷启动有没有把没验证过的独立空间标签加载出来。产物落 .smoke/<时间戳>/（results.json + PNG + 两轮主进程日志）。
 *
 * 用法：npm run smoke
 */

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { derive } = require('../src/main/spacelock');
const { DataStore } = require('../src/main/store');
const { createKeyRing } = require('../src/main/keyring');
const { pngStats } = require('./pngstats');

const PROJECT = path.join(__dirname, '..');
const OUT = path.join(PROJECT, '.smoke', String(Date.now()));
const CDP_PORT = 9333;

const electronBin = require('electron');

/** WinRT UserConsentVerifier 的真状态取值；出现 Bridge* 说明 PowerShell 桥自己没跑通 */
const HELLO_STATES = ['Available', 'UnavailableDueToAbsentDevice', 'DeviceNotPresent', 'NotConfiguredForUser',
  'DisabledByPolicy', 'RetriesExhausted', 'Busy', 'SecurityDeviceLocked', 'NoUserPresent',
  'UnauthorizedApplication', 'DefinitionNotFound'];

/** ===== 断言记录 ===== */

const results = [];
let failures = 0;

function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  if (!pass) failures++;
  console.log(`${pass ? '  ✓' : '  ✗'} ${name}${detail !== undefined ? ` → ${JSON.stringify(detail)}` : ''}`);
}

/** control 臂：夹具自己也要自证，否则红灯分不清是被测代码坏还是脚本坏 */
function checkControl(name, pass, detail) {
  check(`[control] ${name}`, pass, detail);
  if (!pass) {
    console.error('\n[fatal] 夹具自检失败，后续断言不可信');
    finish();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** ===== 测试站点 ===== */

const LIGHT_PAGE = (arm) => `<!doctype html><meta charset="utf-8"><title>light-${arm}</title>
<style>html,body{margin:0;background:#ffffff;color:#111;font:14px system-ui}</style>
<h1 id="arm">LIGHT-${arm}</h1>
<script>
(async () => {
  const arm = new URLSearchParams(location.search).get('arm') || '?';
  document.cookie = 'jbmark=' + arm + '; path=/';
  const grab = async (p) => { try { const r = await fetch(p, { cache: 'no-store' }); return r.ok ? 'loaded' : 'blocked'; } catch (e) { return 'blocked'; } };
  const ok = await grab('/ping.txt');
  const ad = await grab('/ad.js');
  const notad = await grab('/notad.js');
  const p = document.createElement('div');
  p.id = 'probe';
  p.textContent = JSON.stringify({ arm, ok, ad, notad, cookie: document.cookie, href: location.href });
  document.body.appendChild(p);
})();
</script>`;

// 双臂对照用：整页背景本来就黑，强制深色应当放过它（不反相）
const DARK_PAGE = `<!doctype html><meta charset="utf-8"><title>dark-page</title>
<style>html,body{margin:0;height:100%;background:#0a0a0a;color:#eee;font:14px system-ui}main{min-height:100vh}</style>
<main><h1>DARK-PAGE</h1><p>背景亮度低于阈值，应当判定为「本来就是暗」</p></main>`;

// 「启用 JavaScript」双臂：脚本自己给 URL 加 #ran；脚本被禁时这个 hash 永远不出现
// （不用页面内求值取证 —— 关掉脚本后 CDP 的 Runtime.evaluate 也未必还跑得动）
const JS_PAGE = (arm) => `<!doctype html><meta charset="utf-8"><title>js-${arm}</title>
<body><h1>JS-${arm}</h1><script>location.hash = 'ran';</script></body>`;

// GM_openInTab 的载体页：页面自己不碰 GM，由 @match 到这里的用户脚本去开标签
const GM_OPEN_PAGE = (from) => `<!doctype html><meta charset="utf-8"><title>gmopen-${from}</title>
<body><h1 id="arm">GMOPEN-${from.toUpperCase()}</h1></body>`;

// 密码填充的靶页：静态登录框，页面自己不写脚本（填没填进去由 CDP 读 value，责任在填充这条路）
const PW_PAGE = `<!doctype html><meta charset="utf-8"><title>pwform</title>
<body><h1>PWFORM</h1><form><input type="text" name="u"><input type="password" name="p"></form></body>`;

// 图片开关的靶页：静态 <img>。服务端按 arm 计数 —— 请求在 onBeforeRequest 就被 cancel 掉的话压根到不了这里
const IMG_PAGE = (arm) => `<!doctype html><meta charset="utf-8"><title>img-${arm}</title>
<body><h1>IMG-${arm}</h1><img src="/px.gif?arm=${arm}" alt=""></body>`;

// DNT 的靶页：服务端把收到的请求头原样印进正文，收到没有由站点说了算
const DNT_PAGE = (arm, dnt) => `<!doctype html><meta charset="utf-8"><title>dnt-${arm}</title>
<body><h1>DNT-${arm}</h1><div id="dntval">${dnt === undefined ? 'ABSENT' : dnt}</div></body>`;

// 缩放的靶页：静态文本，取证读 devicePixelRatio / innerWidth
const ZOOM_PAGE = (arm) => `<!doctype html><meta charset="utf-8"><title>zoom-${arm}</title>
<body><h1>ZOOM-${arm}</h1></body>`;

// 1×1 透明 GIF
const GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/** 站点侧记账：图片请求到过哪几臂、每臂收到的 DNT 头是什么（开关有没有落地，看这两个表） */
const seen = { img: new Map(), dnt: new Map() };

function startSite() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const html = (s) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(s); };
    if (url.pathname === '/go') html(LIGHT_PAGE(url.searchParams.get('arm') || '?'));
    else if (url.pathname === '/dark') html(DARK_PAGE);
    else if (url.pathname === '/jscheck') html(JS_PAGE(url.searchParams.get('arm') || '?'));
    else if (url.pathname === '/gmopen') html(GM_OPEN_PAGE(url.searchParams.get('from') || '?'));
    else if (url.pathname === '/pwform') html(PW_PAGE);
    else if (url.pathname === '/imgcheck') html(IMG_PAGE(url.searchParams.get('arm') || '?'));
    else if (url.pathname === '/zoom') html(ZOOM_PAGE(url.searchParams.get('arm') || '?'));
    else if (url.pathname === '/dnt') {
      const arm = url.searchParams.get('arm') || '?';
      seen.dnt.set(arm, req.headers.dnt);
      html(DNT_PAGE(arm, req.headers.dnt));
    } else if (url.pathname === '/px.gif') {
      seen.img.set(url.searchParams.get('arm') || '?', Date.now());
      res.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'no-store' });
      res.end(GIF_1X1);
    } else if (url.pathname === '/ping.txt' || url.pathname === '/ad.js' || url.pathname === '/notad.js') {
      // /ad.js 与 /notad.js 同源同端口，只差一条过滤规则 → 拦住 /ad.js 只能是过滤器干的
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
    } else {
      res.writeHead(404); res.end('nope');
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}


/** ===== 最小 CDP 客户端 ===== */

class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
  }

  static async open(webSocketUrl) {
    const ws = new WebSocket(webSocketUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    return new CdpSession(ws);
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

  async screenshot(file) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }

  /** chrome UI 里跑 jbi 桥（contextBridge 暴露的最小接口） */
  bridge(channel, payload) {
    const arg = payload === undefined ? '' : `, ${JSON.stringify(payload)}`;
    return this.evaluate(`jbi.invoke(${JSON.stringify(channel)}${arg})`);
  }

  close() { try { this.ws.close(); } catch (_) { /* noop */ } }
}

async function listTargets() {
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
    return await res.json();
  } catch (_) {
    // Electron 还没起监听（或正在起）—— 轮询期间连接失败属于「还没就绪」，不是错误
    return [];
  }
}

async function waitForTarget(predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = (await listTargets()).find(predicate);
    if (hit) return hit;
    if (childExit !== null) throw new Error(`electron 已退出 code=${childExit}`);
    if (Date.now() > deadline) throw new Error(`等不到目标（${timeoutMs}ms）`);
    await sleep(200);
  }
}

/** 打开网页标签并拿到它的 CDP 会话（按 URL 里的 marker 认领，避免认错标签） */
async function openWebTab(host, { url, marker }) {
  await host.bridge('tabs:action', { cmd: 'new', url });
  const target = await waitForTarget((t) => t.url.includes(marker) && t.type === 'page');
  const sess = await CdpSession.open(target.webSocketDebuggerUrl);
  await sess.send('Page.enable');
  return { sess, target };
}

async function waitUntil(fn, timeoutMs = 20000, label = '条件') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`超时等不到${label}`);
    await sleep(250);
  }
}

/** 读取测试页探针（cookie / 广告请求 / 自身身份） */
async function readProbe(sess) {
  const raw = await waitUntil(() => sess.evaluate('document.getElementById("probe")?.textContent || ""'), 20000, '#probe');
  return JSON.parse(raw);
}

const darkStyleInfo = (sess) => sess.evaluate(`(() => {
  const s = document.getElementById('jb-dark');
  return s ? { early: s.hasAttribute('data-jb-early'), filter: getComputedStyle(document.documentElement).filter } : null;
})()`);

/**
 * 关脚本标签的反相状态取证：只用 DOM/CSS 域（纯节点与计算值查询，一行页面脚本都不跑）。
 * 每次重新 getDocument，免得拿到上一个客户端已经失效的 nodeId。
 */
async function overlayByDom(sess) {
  await sess.send('DOM.enable').catch(() => {});
  await sess.send('CSS.enable').catch(() => {});
  const { root } = await sess.send('DOM.getDocument', { depth: -1 });
  const overlay = (await sess.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#jb-dark' })).nodeId;
  const html = (await sess.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'html' })).nodeId;
  const cs = await sess.send('CSS.getComputedStyleForNode', { nodeId: html });
  const filter = (cs.computedStyle.find((p) => p.name === 'filter') || {}).value || '';
  // 这一臂的身份自证：DOM.getDocument 的 root 没有 title 字段，只能读静态标题文字（同样不跑脚本）
  const h1 = (await sess.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'h1' })).nodeId;
  const mark = h1 ? (await sess.send('DOM.getOuterHTML', { nodeId: h1 })).outerHTML : '';
  return { overlay, filter, mark };
}

/** 端口上有没有别人在监听；有就把它的身份带回来（/json/version 的 Browser 字段够认出是哪个 electron） */
async function whoHolds(port) {
  const open = await new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    setTimeout(() => { s.destroy(); resolve(false); }, 1000);
  });
  if (!open) return null;
  try {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    return `${v.Browser || '未知进程'} @ 127.0.0.1:${port}`;
  } catch (_) {
    return `127.0.0.1:${port} 上有监听（/json/version 读不动）`;
  }
}

/** 起一个真实 Electron（--user-data-dir 指到给定沙箱），返回宿主窗口的 CDP 会话 */
async function launch(dir, logName) {
  // 端口被占 = 上一轮跑剩的 electron 还活着。那时候下面每个「目标」都来自那个旧实例，
  // 它读的是旧沙箱、旧端口写的 easylist，红灯会红得莫名其妙 —— 当场拒绝，不拿假数据跑完一轮
  const squatter = await whoHolds(CDP_PORT);
  if (squatter) throw new Error(`CDP 端口 ${CDP_PORT} 已被占用（${squatter}）—— 先按 PID 杀掉残留的 electron 再跑`);
  childExit = null;
  const logPath = path.join(OUT, logName);
  const logFile = fs.openSync(logPath, 'w');
  child = spawn(electronBin, [PROJECT, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${dir}`], {
    cwd: PROJECT,
    stdio: ['ignore', logFile, logFile],
  });
  child.on('exit', (code) => { childExit = code; console.log(`[smoke] electron 退出 code=${code}`); });
  const hostTarget = await waitForTarget((t) => t.url.includes('index.html'), 40000);
  // 抢占端口的第二种走法：检查端口时还空着、spawn 之后被人抢先 —— 这个实例自己会写下这句
  const bindFail = /Cannot start http server for devtools/.test(fs.readFileSync(logPath, 'utf8'));
  checkControl('这个 electron 自己绑上了 CDP 端口（不是接着旧实例的目标跑）', !bindFail, { logPath });
  const host = await CdpSession.open(hostTarget.webSocketDebuggerUrl);
  await host.send('Page.enable');
  // 目标一出现就 attach，此时 preload 可能还没跑完，jbi 要等
  await waitUntil(() => host.evaluate('typeof jbi === "object"').catch(() => false), 25000, 'jbi 桥就绪');
  return { host, logPath };
}

function stopApp() {
  return new Promise((resolve) => {
    if (!child || childExit !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(resolve, 8000);
  });
}

const rendererErrors = (logPath) => fs.readFileSync(logPath, 'utf8')
  .split(/\r?\n/).filter((l) => l.startsWith('[renderer:'));

/** ===== 主流程 ===== */

let child = null;
let childExit = null;
let site = null;
let sandbox = null;
/** 本机真实资料目录：冒烟测试只准写沙箱，跑完比对快照，确认没污染用户数据 */
const REAL_PROFILE = path.join(process.env.APPDATA || '', 'JustBrowse');
let realProfileBefore = null;

function profileSnapshot(dir) {
  if (!fs.existsSync(dir)) return 'N/A';
  return fs.readdirSync(dir)
    .map((n) => { const s = fs.statSync(path.join(dir, n)); return `${n}:${s.size}:${Math.round(s.mtimeMs)}`; })
    .sort().join('|');
}

function cleanup() {
  try { child?.kill(); } catch (_) { /* noop */ }
  try { site?.close(); } catch (_) { /* noop */ }
  try { if (sandbox && failures === 0) fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* 留临时目录也无妨 */ }
}

function finish(code = 0) {
  cleanup();
  if (realProfileBefore !== null) {
    const after = profileSnapshot(REAL_PROFILE);
    if (after !== realProfileBefore) {
      failures++;
      console.error('[fatal] 冒烟测试改动了本机真实资料目录，沙箱没隔离住：', REAL_PROFILE);
    }
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ failures, results }, null, 1));
  console.log(`\n共 ${results.length} 项断言，失败 ${failures} 项`);
  console.log(`证据目录：${OUT}`);
  process.exit(failures ? 1 : code);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });

  // 1) 测试站点
  site = await startSite();
  const PORT = site.address().port;
  console.log(`[smoke] 本地站点 http://127.0.0.1:${PORT}`);

  // 2) 沙箱 userData：全新首启动的默认值 + 自定义过滤规则（--user-data-dir 指到这里，
  //    Windows 下改 APPDATA 环境变量没用，Electron 走的是系统「已知文件夹」）
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-smoke-'));
  fs.writeFileSync(path.join(sandbox, 'easylist.txt'), `http://127.0.0.1:${PORT}/ad.js\n`, 'utf8');
  realProfileBefore = profileSnapshot(REAL_PROFILE);

  // 3) 起真实 Electron
  const { host, logPath } = await launch(sandbox, 'electron.log');

  // 4) 默认值：内置深色
  const settings = await host.bridge('settings:get');
  check('默认主题 = DARK', settings.themeMode === 'DARK', settings.themeMode);
  check('默认「网页强制深色」= 开', settings.forceDarkPages === true, settings.forceDarkPages);
  check('chrome UI 已挂 dark 类', await host.evaluate('document.body.classList.contains("dark")'));
  const adStats = await host.bridge('adblock:stats');
  checkControl('沙箱 userData 生效（读到了本轮 easylist.txt）', adStats.source === 'easylist' && adStats.ruleCount === 1, adStats);

  // 5) 主空间白底页：早期反相 + 广告拦截 + 脚本库共享
  const scriptText = `// ==UserScript==
// @name smoke-marker
// @match http://127.0.0.1:${PORT}/*
// @grant GM_addStyle
// @run-at document-end
// ==/UserScript==
(function () {
  var d = document.createElement('div');
  d.id = 'gm-ran';
  d.textContent = 'gm-ran';
  document.body.appendChild(d);
})();`;
  await host.bridge('scripts:importSource', scriptText);
  // GM_openInTab 用的第二个脚本：按载体页的 from 参数开出一个可认领的 URL
  const gmOpenText = `// ==UserScript==
// @name smoke-gmopen
// @match http://127.0.0.1:${PORT}/gmopen*
// @grant GM_openInTab
// @run-at document-end
// ==/UserScript==
(function () {
  var f = new URLSearchParams(location.search).get('from') || '?';
  GM_openInTab('/go?arm=open-' + f, { active: false });
})();`;
  await host.bridge('scripts:importSource', gmOpenText);

  const mainArm = await openWebTab(host, { url: `http://127.0.0.1:${PORT}/go?arm=main`, marker: 'arm=main' });
  const mainProbe = await readProbe(mainArm.sess);
  checkControl('探针能读到自己身份', mainProbe.arm === 'main' && /jbmark=main/.test(mainProbe.cookie), mainProbe);
  check('同源同端口的对照请求能通（证明网络没坏）', mainProbe.ok === 'loaded' && mainProbe.notad === 'loaded', { ok: mainProbe.ok, notad: mainProbe.notad });
  checkControl('命中规则的那一条被拦下（这条同时证明驱动的是本轮实例：规则里写的是本轮那个随机端口）',
    mainProbe.ad === 'blocked', { ad: mainProbe.ad, stats: await host.bridge('adblock:stats') });
  check('白底页被强制反相', !!(await darkStyleInfo(mainArm.sess)), await darkStyleInfo(mainArm.sess));
  check('反相样式来自 document-start 早期注入', (await darkStyleInfo(mainArm.sess))?.early === true, await darkStyleInfo(mainArm.sess));
  check('油猴脚本在主空间生效', await mainArm.sess.evaluate('!!document.getElementById("gm-ran")'));
  await mainArm.sess.screenshot(path.join(OUT, 'main-light-inverted.png'));
  const mainPx = pngStats(path.join(OUT, 'main-light-inverted.png'));
  check('反相后实拍是黑底（暗像素 > 90%）', mainPx.darkShare > 0.9, mainPx);
  check('反相后字与底分得开（对比边界 > 500）', mainPx.contrastEdges > 500, mainPx);

  // 6) 黑底页 control：本来就暗 → 撤反相
  const darkArm = await openWebTab(host, { url: `http://127.0.0.1:${PORT}/dark`, marker: '/dark' });
  await waitUntil(() => darkArm.sess.evaluate('document.readyState === "complete"'), 20000, '页面加载完');
  await sleep(600);
  check('本来就暗的页面不被反相（撤掉样式）', (await darkStyleInfo(darkArm.sess)) === null);
  check('暗色页的早期反相就位过才被撤（撤≠没注入）', await darkArm.sess.evaluate('document.documentElement.getAttribute("data-jb-dark-early")') === '1');
  check('黑底页身份自证', await darkArm.sess.evaluate('document.querySelector("h1").textContent'), 'DARK-PAGE');
  await darkArm.sess.screenshot(path.join(OUT, 'main-dark-native.png'));
  const darkPx = pngStats(path.join(OUT, 'main-dark-native.png'));
  check('暗色页 control：原生黑底 + 字看得见', darkPx.darkShare > 0.9 && darkPx.contrastEdges > 500, darkPx);

  // 7) 独立空间的门：默认「跟随 Windows 登录」（DPAPI 主密钥），设了 PIN 才问口令。
  //    冒烟不弹系统框：Hello 只查可用性，PIN 走设置页那条 UI。
  const PRIV_PIN = '24680';
  const SECRET_URL = 'https://jb-plaintext-canary.example/private-only';
  const lock0 = await host.bridge('space:lockStatus', { force: true });
  checkControl('Hello 桥拿到的是 WinRT 真状态（不是桥自己挂了）', HELLO_STATES.includes(lock0.hello.state), lock0.hello);
  // 真环境这一条才算数：主密钥真是从 DPAPI 取的，不是「拿不到钥匙退回明文」那条兜底路
  check('主密钥真的走 DPAPI 取到（keySource 带 dpapi、没有兜底错误）',
    /^dpapi/.test(String(lock0.keySource)) && !lock0.keyError, { keySource: lock0.keySource, keyError: lock0.keyError });
  check('首启动沙箱里没设过 PIN，档位是「跟随 Windows 登录」',
    lock0.privateConfigured === false && lock0.mode === 'FOLLOW_LOGIN' && lock0.followLoginUsable === true, lock0);
  const blind = await host.bridge('space:switch', { target: 'PRIVATE' });
  check('没设 PIN 时不交凭证就进得去（闸门是那把登录钥匙，不是口令）',
    blind.space === 'PRIVATE' && blind.denied !== true && blind.mode === 'FOLLOW_LOGIN', blind);
  await host.bridge('bookmarks:add', { url: SECRET_URL, title: 'canary' });
  await sleep(900); // JsonStore 250ms 防抖，不等就是拿「还没写」当「没写」
  const privBmRaw = fs.readFileSync(path.join(sandbox, 'bookmarks-private.json'), 'utf8');
  check('独立空间书签落盘是密文：磁盘上搜不到那条 URL',
    /"jbx"/.test(privBmRaw) && !privBmRaw.includes('jb-plaintext-canary'), privBmRaw.slice(0, 60));
  await host.bridge('space:switch', { target: 'MAIN' });
  await host.bridge('bookmarks:add', { url: `http://127.0.0.1:${PORT}/go?arm=mainbm`, title: '主空间 canary' });
  await sleep(900);
  // [control] 主空间那一份必须还是明文 —— 同步快照要直接读它，加密范围没越界
  check('主空间书签仍是明文（同步协议直接读）—— control',
    fs.readFileSync(path.join(sandbox, 'bookmarks.json'), 'utf8').includes('arm=mainbm'));

  // 把档位升到 PIN：走设置页那颗按钮的真实 UI 路径
  await host.evaluate(`openInternal('settings'); 'opened'`);
  await waitUntil(() => host.evaluate('!!document.querySelector("#space-lock-card [data-hello-state]")'), 15000, '独立空间设置卡片');
  const cardFollow = await host.evaluate(`(() => { const s=document.querySelector('#space-lock-card [data-hello-state]');
    return { mode: s.dataset.mode, text: s.textContent }; })()`);
  check('卡片说清现在是跟随登录、并把代价写在脸上', cardFollow.mode === 'FOLLOW_LOGIN'
    && /不再问第二个口令/.test(cardFollow.text) && /已经登录/.test(cardFollow.text), cardFollow.text.slice(0, 120));
  await host.evaluate(`(() => { const b=[...document.querySelectorAll('#space-lock-card button')].find((x)=>/设置 PIN/.test(x.textContent));
    b.click(); return b.textContent; })()`);
  await waitUntil(() => host.evaluate('!!document.querySelector("#pinmodal-ok")'), 15000, 'PIN 弹窗');
  await host.evaluate(`(() => { document.querySelector('#pinmodal-0').value='12'; document.querySelector('#pinmodal-1').value='12';
    document.querySelector('#pinmodal-ok').click(); return 'sent'; })()`);
  const shortErr = await waitUntil(() => host.evaluate(`(() => { const t=document.querySelector('#pinmodal-error').textContent;
    return /至少 4 位/.test(t) ? t : null; })()`), 15000, '短 PIN 终态提示');
  check('PIN 不足 4 位时挡在弹窗里、没写盘',
    /至少 4 位/.test(shortErr) && (await host.bridge('space:lockStatus', {})).privateConfigured === false, shortErr);
  await host.evaluate(`(() => { const p=${JSON.stringify(PRIV_PIN)};
    document.querySelector('#pinmodal-0').value=p; document.querySelector('#pinmodal-1').value=p;
    document.querySelector('#pinmodal-ok').click(); return 'sent'; })()`);
  await waitUntil(() => host.evaluate(`document.querySelector('#space-lock-card [data-hello-state]').dataset.mode==='PIN'`), 25000, '档位翻到 PIN');
  const lockSet = await host.bridge('space:lockStatus', {});
  check('设好 PIN 后档位变成 PIN', lockSet.mode === 'PIN' && lockSet.privateConfigured === true, lockSet.mode);
  await host.bridge('space:setHello', { enabled: false });

  const lockRaw = fs.readFileSync(path.join(sandbox, 'space-lock.json'), 'utf8');
  check('锁状态落盘（存的是盐 + 哈希，带 mode）', /"pinSalt"/.test(lockRaw) && /"pinHash"/.test(lockRaw) && /"mode": "PIN"/.test(lockRaw), lockRaw.length);
  check('落盘文件里没有 PIN 明文', !lockRaw.includes(PRIV_PIN));

  const blind2 = await host.bridge('space:switch', { target: 'PRIVATE' });
  check('升到 PIN 档后不验证直接被拒，仍在主空间', blind2.denied === true && blind2.space === 'MAIN', blind2);
  await host.evaluate(`document.querySelector('#btn-space').click(); 'clicked'`);
  await waitUntil(() => host.evaluate('!!document.querySelector(".space-lock-dialog")'), 15000, '验证对话框');
  const dlgMode = await host.evaluate(`document.querySelector('.space-lock-dialog').dataset.mode`);
  check('PIN 档下点主空间徽标弹出验证对话框（已有 PIN → 解锁模式）', dlgMode === 'unlock', dlgMode);
  // 解锁模式的框只有一个输入（确认栏只在设置模式出现），填充要兼容这两种
  const fillLock = (v) => host.evaluate(`(() => { const set = (id) => { const e = document.querySelector(id); if (e) e.value = ${JSON.stringify(v)}; };
    set('#lock-pin'); set('#lock-pin2'); document.querySelector('#lock-submit').click(); return 'sent'; })()`);
  await fillLock('12');
  // 「验证中…」是中间态：21 万轮 PBKDF2 没跑完就点第二下，按钮还 disabled 着，那一次点击会被吞掉
  const wrongErr = await waitUntil(() => host.evaluate(`(() => { const t=document.querySelector('#lock-error').textContent;
    return /PIN 错误，请重试/.test(t) ? t : null; })()`), 15000, '框里的错 PIN 终态');
  check('解锁框里输错（含位数不足的 2 位 PIN）只报错、不放行，话术与 Android 一致',
    wrongErr === 'PIN 错误，请重试' && (await host.evaluate('document.body.classList.contains("space-private")')) === false, wrongErr);
  await fillLock(PRIV_PIN);
  await waitUntil(() => host.evaluate('document.body.classList.contains("space-private")'), 25000, '进入独立空间');
  check('对话框里输对 PIN 就进了独立空间', await host.evaluate('document.body.classList.contains("space-private")'));
  check('进入后对话框自动关闭', await host.evaluate('!document.querySelector(".space-lock-dialog")'));

  await host.bridge('space:switch', { target: 'MAIN' });
  check('切回主空间不验证', (await host.bridge('space:get')).space === 'MAIN');
  const wrong = await host.bridge('space:switch', { target: 'PRIVATE', pin: '11111' });
  check('错 PIN 被拒，错误话术与 Android 一致', wrong.denied === true && wrong.space === 'MAIN' && wrong.error === 'PIN 错误，请重试', wrong);
  const again = await host.bridge('space:switch', { target: 'PRIVATE' });
  check('第二次进入仍要验证（不留会话缓存，同 Android）', again.denied === true, again);
  const right = await host.bridge('space:switch', { target: 'PRIVATE', pin: PRIV_PIN });
  check('对 PIN 才放行', right.space === 'PRIVATE' && !right.denied, right);

  // 8) 空间隔离：Cookie / 历史 独立，脚本与广告过滤照旧
  const privSpace = await host.bridge('space:get');
  check('已在独立空间（标签不销毁，另一空间的视图只是摘掉）', privSpace.space === 'PRIVATE' && privSpace.label === '独立空间', privSpace);
  check('chrome UI 挂上 space-private', await host.evaluate('document.body.classList.contains("space-private")'));
  check('标签条只剩独立空间的标签', await host.evaluate('document.querySelectorAll("#tabstrip .tab").length') >= 1);

  const privArm = await openWebTab(host, { url: `http://127.0.0.1:${PORT}/go?arm=private`, marker: 'arm=private' });
  const privProbe = await readProbe(privArm.sess);
  check('独立空间读不到主空间的 Cookie', !/jbmark=main/.test(privProbe.cookie) && /jbmark=private/.test(privProbe.cookie), privProbe.cookie);
  check('独立空间里广告过滤同样生效', privProbe.ad === 'blocked' && privProbe.ok === 'loaded' && privProbe.notad === 'loaded', { ad: privProbe.ad, ok: privProbe.ok, notad: privProbe.notad });
  check('独立空间里油猴脚本生效', await privArm.sess.evaluate('!!document.getElementById("gm-ran")'));
  check('独立空间里强制深色同样生效', !!(await darkStyleInfo(privArm.sess)));
  await privArm.sess.screenshot(path.join(OUT, 'private-light-inverted.png'));
  const privPx = pngStats(path.join(OUT, 'private-light-inverted.png'));
  check('独立空间实拍同样是黑底', privPx.darkShare > 0.9, privPx);

  const privHistory = await host.bridge('history:list', { limit: 500 });
  const privUrls = privHistory.map((h) => h.url);
  check('独立空间历史只记自己的', privUrls.some((u) => u.includes('arm=private')) && !privUrls.some((u) => u.includes('arm=main')), privUrls);

  // 9) 切回主空间：另一份历史 + 主空间 Cookie 原样还在
  await host.bridge('space:switch', { target: 'MAIN' });
  check('切回主空间', await host.evaluate('document.body.classList.contains("space-private")') === false);
  const mainHistory = await host.bridge('history:list', { limit: 500 });
  const mainUrls = mainHistory.map((h) => h.url);
  check('主空间历史里没有独立空间的记录', mainUrls.some((u) => u.includes('arm=main')) && !mainUrls.some((u) => u.includes('arm=private')), mainUrls);
  check('分库文件落在沙箱里', fs.existsSync(path.join(sandbox, 'history-private.json')) && fs.existsSync(path.join(sandbox, 'history.json')));

  // 主空间那个标签重新加载：仍只看得见主空间的 cookie 桶
  await host.bridge('tabs:action', { cmd: 'navigate', url: `http://127.0.0.1:${PORT}/go?arm=main2`, marker: 'arm=main2' });
  const main2Target = await waitForTarget((t) => t.url.includes('arm=main2') && t.type === 'page');
  const main2 = await CdpSession.open(main2Target.webSocketDebuggerUrl);
  const main2Probe = await readProbe(main2);
  check('主空间 Cookie 桶不含独立空间写入', main2Probe.cookie === 'jbmark=main2', main2Probe.cookie);
  const mainTabId = await host.evaluate('state.tabs.find((t) => /arm=main2/.test(t.url))?.id');

  // 10) 独立空间的标签在切换后仍活着（不是无痕那种一次性）
  const backToPriv = await host.bridge('space:switch', { target: 'PRIVATE', pin: PRIV_PIN });
  check('再次用 PIN 进入独立空间', backToPriv.space === 'PRIVATE' && !backToPriv.denied, backToPriv);
  const stillAlive = await privArm.sess.evaluate('document.getElementById("gm-ran")?.textContent');
  check('切回独立空间后原标签页面还在（持久空间）', stillAlive === 'gm-ran');
  const privTabId = await host.evaluate('state.activeId');

  // 11) 设置页的锁卡片：状态说得清、Hello 结果看得见
  await host.bridge('space:switch', { target: 'MAIN' });
  await host.evaluate(`openInternal('settings'); 'opened'`);
  await waitUntil(() => host.evaluate('!!document.querySelector("#space-lock-card [data-hello-state]")'), 15000, '独立空间设置卡片');
  const cardInfo = await host.evaluate(`(() => {
    const card = document.querySelector('#space-lock-card');
    const line = card.querySelector('[data-hello-state]');
    return { helloState: line.dataset.helloState, mode: line.dataset.mode, pin: line.dataset.pinConfigured, text: line.textContent };
  })()`);
  check('设置页卡片写明现在是 PIN 档、并交代忘了 PIN 怎么办', cardInfo.pin === 'true'
    && cardInfo.mode === 'PIN' && /每次进独立空间都要输 PIN/.test(cardInfo.text) && /space-lock\.json/.test(cardInfo.text), cardInfo.text.slice(0, 160));
  check('卡片把加密落盘与主密钥来源讲清楚', /来源：dpapi/.test(cardInfo.text), (cardInfo.text.match(/来源：[a-z0-9-]+/) || [''])[0]);
  check('Hello 关着时卡片直说「已关闭」，不含糊', cardInfo.helloState === 'off' && /已关闭/.test(cardInfo.text), cardInfo.helloState);

  await host.bridge('space:setHello', { enabled: true });
  const lockOn = await host.bridge('space:lockStatus', { force: true });
  check('开关重新打开后 Hello 会自己再查一次', lockOn.hello.state === lock0.hello.state && lockOn.helloEnabled === true, lockOn.hello);

  // Hello 可用时只给按钮，不替用户自动去等系统框（非打包进程能否弹框本机不可靠）
  await host.evaluate(`document.querySelector('#btn-space').click(); 'clicked'`);
  await waitUntil(() => host.evaluate('!!document.querySelector(".space-lock-dialog")'), 15000, '再次弹出对话框');
  const helloBtn = await host.evaluate('!!document.querySelector("#lock-hello")');
  const autoSpace = await host.evaluate('document.body.classList.contains("space-private")');
  check('Hello 可用 → 对话框里有系统验证按钮', helloBtn === true, { helloBtn, state: lock0.hello.state });
  check('点徽标不会自动发起系统验证（仍停在主空间等用户选）', autoSpace === false);
  await host.evaluate(`document.querySelectorAll('.modal-mask').forEach((m) => m.remove()); 'closed'`);

  // 11b) 降回「跟随 Windows 登录」：这一步要当面证明知道原 PIN，否则坐到你电脑前的人一按就绕过了
  await host.evaluate(`openInternal('settings'); 'opened'`);
  await waitUntil(() => host.evaluate('!!document.querySelector("#space-lock-card [data-hello-state]")'), 15000, '回到设置页');
  await host.evaluate(`(() => { const b=[...document.querySelectorAll('#space-lock-card button')].find((x)=>/取消口令/.test(x.textContent));
    b.click(); return b.textContent; })()`);
  await waitUntil(() => host.evaluate('!!document.querySelector("#pinmodal-ok")'), 15000, '取消口令弹窗');
  await host.evaluate(`document.querySelector('#pinmodal-0').value='99999'; document.querySelector('#pinmodal-ok').click(); 'sent'`);
  const offWrong = await waitUntil(() => host.evaluate(`(() => { const t=document.querySelector('#pinmodal-error').textContent;
    return /PIN 错误/.test(t) ? t : null; })()`), 15000, '错 PIN 终态提示');
  check('原 PIN 输错时取消不了（弹窗留着、档位没动）', /PIN 错误/.test(offWrong)
    && (await host.bridge('space:lockStatus', {})).mode === 'PIN', offWrong);
  await host.evaluate(`(() => { document.querySelector('#pinmodal-0').value=${JSON.stringify(PRIV_PIN)};
    document.querySelector('#pinmodal-ok').click(); return 'sent'; })()`);
  await waitUntil(() => host.evaluate(`document.querySelector('#space-lock-card [data-hello-state]').dataset.mode==='FOLLOW_LOGIN'`), 25000, '档位回到跟随登录');
  const freed = await host.bridge('space:switch', { target: 'PRIVATE' });
  check('取消口令后不交凭证就能进，独立空间的数据还读得回（换档没动密文）',
    freed.space === 'PRIVATE' && !freed.denied && await host.evaluate(`document.body.classList.contains("space-private")`), freed);
  const canary = await host.bridge('bookmarks:list');
  check('之前写进独立空间那条书签还在', canary.some((b) => b.url === SECRET_URL), canary.map((b) => b.url));
  await host.bridge('space:switch', { target: 'MAIN' });

  // 12) 越界切空间：直接 activate 一个独立空间的标签，不许把当前空间带过去
  await host.bridge('tabs:action', { cmd: 'activate', id: privTabId });
  const afterCross = await host.bridge('space:get');
  check('直接 activate 独立空间的标签被拒，仍停在主空间',
    afterCross.space === 'MAIN' && (await host.evaluate('document.body.classList.contains("space-private")')) === false, afterCross);
  const activeNow = await host.evaluate('state.activeId');
  check('跨空间 activate 也没换掉当前标签', activeNow === mainTabId, { mainTabId, activeNow });

  // 13) GM_openInTab 跟着调用方走：无痕标签开出来的还是无痕
  await host.bridge('tabs:action', { cmd: 'new', url: `http://127.0.0.1:${PORT}/gmopen?from=maininc`, incognito: true });
  const opener = await waitUntil(() => host.evaluate('state.tabs.find((t) => /from=maininc/.test(t.url)) || null'), 20000, '无痕载体标签');
  checkControl('载体标签本身确实是无痕的（夹具自证）', opener?.incognito === true, { url: opener?.url, incognito: opener?.incognito });
  const gmInc = await waitUntil(() => host.evaluate('state.tabs.find((t) => /arm=open-maininc/.test(t.url)) || null'), 20000, 'GM 开出的标签');
  check('无痕标签里 GM_openInTab 开出的标签仍是无痕', gmInc?.incognito === true && gmInc?.space === 'MAIN', { incognito: gmInc?.incognito, space: gmInc?.space });

  // 14) 主空间后台标签跑脚本时当前空间已是独立空间：新标签要落回主空间
  await host.bridge('space:switch', { target: 'PRIVATE' });  // 已降到「跟随 Windows 登录」档，不交凭证
  const base = await host.evaluate('({ ...state.tabCountBySpace })');
  checkControl('基线标签数拿得到（两个空间各有）', base.MAIN >= 1 && base.PRIVATE >= 1, base);
  await host.bridge('tabs:action', { cmd: 'navigate', id: mainTabId, url: `http://127.0.0.1:${PORT}/gmopen?from=mainbg` });
  const after = await waitUntil(async () => {
    const c = await host.evaluate('({ ...state.tabCountBySpace })');
    return c.MAIN > base.MAIN ? c : null;
  }, 20000, '后台主空间标签开出的新标签计入主空间');
  check('脚本开出的标签落回它自己的空间，没混进当前独立空间', after.MAIN === base.MAIN + 1 && after.PRIVATE === base.PRIVATE, { base, after });
  await host.bridge('space:switch', { target: 'MAIN' });
  const strip = await host.evaluate('state.tabs.map((t) => t.url)');
  check('那条标签挂在主空间的标签条上，当前活动标签没被抢走', strip.some((u) => /arm=open-mainbg/.test(u)), strip.slice(0, 6));
  // 后台标签没挂进窗口 → 没有 CDP 页面目标，加载与否只能看它自己记的历史
  const mainHist2 = (await host.bridge('history:list', { limit: 500 })).map((h) => h.url);
  check('后台标签不显示也照样加载（主空间历史里有它）', mainHist2.some((u) => /arm=open-mainbg/.test(u)), mainHist2.slice(0, 6));

  // 15) 「启用 JavaScript」双臂：先立 control（开着时脚本会跑），再关掉量它真的不跑。
  //     实测：脚本被 CDP 关掉后，wc.executeJavaScript 与 CDP 的 Runtime.evaluate 都跑不动，
  //     所以这一步的取证一律不走页面内求值 —— 用 /json/list 的 URL+标题、GM 落盘的值、实拍照。
  mainArm.sess.close(); darkArm.sess.close(); privArm.sess.close(); main2.close();
  // 第三条脚本：往 GM 存储记一笔。它跑在 preload 的隔离世界里，
  // 值落了盘就说明「页面脚本关了、油猴照旧」这句 UI 上的承诺不是空话
  const gmMarkText = `// ==UserScript==
// @name smoke-jsarm
// @match http://127.0.0.1:${PORT}/jscheck*
// @grant GM_setValue
// @run-at document-end
// ==/UserScript==
(function () {
  var arm = new URLSearchParams(location.search).get('arm') || '?';
  GM_setValue('js_' + arm, '1');
})();`;
  await host.bridge('scripts:importSource', gmMarkText);

  const jsOn = await openJsArm(host, PORT, 'on');
  checkControl('JavaScript 开着时页面脚本会执行（URL 出现 #ran）', jsOn.found === true && /#ran/.test(jsOn.url), jsOn);
  // GM 值走 JsonStore 的 250ms 防抖，立刻读必然读到空 —— 先等它落盘，再拿它当通道
  const onMarks = await waitUntil(() => (gmMarks(sandbox).includes('js_on') ? gmMarks(sandbox) : null), 15000, '开着时那条 GM 值')
    || gmMarks(sandbox);
  checkControl('开着时那条 GM 值落盘了（gm-values 是可信通道）', onMarks.includes('js_on'), onMarks);

  await host.bridge('settings:set', { key: 'javaScriptEnabled', value: false });
  const jsOff = await openJsArm(host, PORT, 'off');
  check('关掉「启用 JavaScript」后页面脚本不执行（URL 没有 #ran）',
    jsOff.found === true && jsOff.title === 'js-off' && !/#ran/.test(jsOff.url), jsOff);
  const marks = await waitUntil(() => (gmMarks(sandbox).includes('js_off') ? gmMarks(sandbox) : null), 15000, '关脚本那条 GM 值')
    || gmMarks(sandbox);
  check('页面脚本关了，隔离世界的油猴脚本照旧跑', marks.includes('js_off'), marks);

  // 强制深色的反相样式由 preload 在 document-start 插，不吃页面脚本 → 关脚本后样式也该还在。
  // 取证用 DOM/CSS 域（纯节点与计算值查询，不执行页面脚本）；像素图在这一臂量不了，原因见下面注释。
  await sleep(400);
  const jsOffTarget = (await listTargets()).find((x) => x.id === jsOff.targetId);
  if (!jsOffTarget) {
    check('关脚本标签的取证通道拿得到页面目标', false, { targetId: jsOff.targetId, targets: (await listTargets()).map((t) => t.url) });
  } else {
    const jsOffSess = await CdpSession.open(jsOffTarget.webSocketDebuggerUrl);
    await jsOffSess.send('Page.enable').catch(() => {});
    await jsOffSess.send('DOM.enable').catch(() => {});
    await jsOffSess.send('CSS.enable').catch(() => {});
    const { root } = await jsOffSess.send('DOM.getDocument', { depth: -1 });
    const q = async (selector) => (await jsOffSess.send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId;
    const domInfo = { jbDark: await q('#jb-dark'), jbEarly: await q('#jb-dark[data-jb-early]'), gmRan: await q('#gm-ran'), darkMark: await q('html[data-jb-dark-early]') };
    checkControl('关脚本标签的 DOM 读得动（油猴插的 #gm-ran 找得到）', domInfo.gmRan > 0, domInfo);
    check('关脚本后反相样式还在 DOM 里（早期注入不吃页面脚本）', domInfo.jbDark > 0, domInfo);
    const rootStyle = await jsOffSess.send('CSS.getComputedStyleForNode', { nodeId: await q('html') });
    const filter = (rootStyle.computedStyle.find((p) => p.name === 'filter') || {}).value || '';
    check('关脚本后反相滤镜照样作用在根元素上（CSS 域读到的计算值）', /invert\(1\)/.test(filter) && /hue-rotate/.test(filter), { filter });
    // 「实拍黑底」这一臂在关脚本的标签上量不了：调试器被主进程占着，外部客户端截到的是没画过的一帧
    // （实测 meanLum=1、minLum=maxLum、contrastEdges=0 —— 全白空帧，不是页面白）。像素证据由开着脚本的那两臂给。
    jsOffSess.close();
  }

  // 开关拨回来 = detach，覆盖要当场失效：同一个标签重新加载，脚本恢复执行
  await host.bridge('settings:set', { key: 'javaScriptEnabled', value: true });
  const jsBack = await navigateJsArm(host, PORT, jsOff.tabId, 'back');
  check('重新打开 JavaScript 后同一标签的脚本恢复执行（URL 出现 #ran）', jsBack.found === true && /#ran/.test(jsBack.url), jsBack);

  // 16) 密码填充这条路的返回要说实话：填没填进去得看页面里的 value，不能由主进程自己点头
  const PW_SECRET = 'pw-secret-42';
  const PW_ORIGIN = `http://127.0.0.1:${PORT}`;
  const pwRec = await host.bridge('passwords:add', { origin: PW_ORIGIN, username: 'smoke-user', password: PW_SECRET, title: 'smoke' });
  checkControl('密码存进去了（reveal 读得回来）', (await host.bridge('passwords:reveal', pwRec.id)) === PW_SECRET, { id: pwRec.id });
  const pwTab = await openWebTab(host, { url: `${PW_ORIGIN}/pwform`, marker: '/pwform' });
  const pwValues = async () => JSON.parse(await pwTab.sess.evaluate('JSON.stringify([document.querySelector("input[type=text]").value, document.querySelector("input[type=password]").value])'));
  const filledOn = await host.bridge('passwords:fill', pwRec.id);
  const onVals = await pwValues();
  checkControl('JavaScript 开着时填充真的落进了 input（量的是页面 value）', filledOn === true && onVals[1] === PW_SECRET && onVals[0] === 'smoke-user', { filledOn, onVals });
  pwTab.sess.close();
  // 关掉脚本再填一次：这条路必须报失败，不能照样回「已填充」
  await host.bridge('settings:set', { key: 'javaScriptEnabled', value: false });
  const filledOff = await host.bridge('passwords:fill', pwRec.id);
  check('关了 JavaScript 时填充如实返回失败（不再谎报「已填充」）', filledOff === false, filledOff);
  await host.bridge('settings:set', { key: 'javaScriptEnabled', value: true });

  // 17) 剩下几个「UI 上承诺了」的开关逐条实测：载入图片、Do Not Track、页面缩放、广告过滤总开关、默认搜索引擎。
  //     取证一律走开关链路之外的通道（服务端记账 / 站点自己印回请求头 / 页面量出来的 dpr / 标签最终落成的 URL），
  //     不让被测的那条路自己说「我生效了」。
  const imgT0 = Date.now();
  await openWebTab(host, { url: `http://127.0.0.1:${PORT}/imgcheck?arm=imgon`, marker: 'arm=imgon' });
  let imgOnMs = null;
  try {
    await waitUntil(() => (seen.img.has('imgon') ? (imgOnMs = Date.now() - imgT0, true) : null), 15000, '开着时图片请求到达服务端');
  } catch (_) { /* 通道不成立由下面的 control 报 */ }
  checkControl('「载入图片」开着时 <img> 真的请求到了服务端', imgOnMs !== null, { imgOnMs, arms: [...seen.img.keys()] });

  await host.bridge('settings:set', { key: 'loadImages', value: false });
  await openWebTab(host, { url: `http://127.0.0.1:${PORT}/imgcheck?arm=imgoff`, marker: 'arm=imgoff' });
  // 关掉后同一张图不该到达站点；观察窗取对照臂耗时的 6 倍且不少于 4s，免得拿「还没到」当「被拦了」
  const imgOffWindow = Math.max(4000, imgOnMs * 6);
  await sleep(imgOffWindow);
  check('关掉「载入图片」后图片请求根本不出门（服务端没收到这一臂）', !seen.img.has('imgoff') && seen.img.has('imgon'),
    { windowMs: imgOffWindow, arms: [...seen.img.keys()] });
  await host.bridge('settings:set', { key: 'loadImages', value: true });
  await openWebTab(host, { url: `http://127.0.0.1:${PORT}/imgcheck?arm=imgback`, marker: 'arm=imgback' });
  const imgBack = await waitUntil(() => (seen.img.has('imgback') ? true : null), 15000, '拨回来图片又能加载').catch(() => false);
  check('重新打开「载入图片」后同一套页面又能加载', imgBack === true, [...seen.img.keys()]);

  // DNT：看站点收到的请求头，不看设置文件里写了什么
  await openWebTab(host, { url: `http://127.0.0.1:${PORT}/dnt?arm=dnton`, marker: 'arm=dnton' });
  const dntOn = await waitUntil(() => (seen.dnt.has('dnton') ? seen.dnt.get('dnton') : null), 15000, '站点收到 DNT').catch(() => null);
  checkControl('DNT 开着时站点收到 DNT: 1', dntOn === '1', { dntOn });
  await host.bridge('settings:set', { key: 'doNotTrack', value: false });
  await openWebTab(host, { url: `http://127.0.0.1:${PORT}/dnt?arm=dntoff`, marker: 'arm=dntoff' });
  await waitUntil(() => (seen.dnt.has('dntoff') ? true : null), 15000, '站点收到这一臂的文档请求').catch(() => null);
  const dntOff = seen.dnt.has('dntoff') ? (seen.dnt.get('dntoff') ?? 'ABSENT') : 'NO-REQUEST';
  check('关掉 DNT 后站点不再收到 DNT 头', dntOff === 'ABSENT', dntOff);
  await host.bridge('settings:set', { key: 'doNotTrack', value: true });

  // 缩放：量 devicePixelRatio（= 屏幕缩放 × 页面 zoomFactor，实测 1 → 1.5 → 1 跟着走）。
  // 不用 innerWidth 作判据：窗口被最小化时视图量到 0×0，而 dpr 照样跟着 zoom 变（实测），
  // 拿 iw>0 当前置会偶发假红灯（三轮里栽过一次，读到的就是 iw:0/dpr:1）。
  const readZoom = async (sess) => {
    try {
      return JSON.parse(await sess.evaluate('JSON.stringify({dpr: window.devicePixelRatio, iw: window.innerWidth})'));
    } catch (_) { return null; }
  };
  const near = (v, want) => !!v && v.dpr > 0 && Math.abs(v.dpr - want) < 0.03 * want;
  const readAt = async (sess, want) => {
    try {
      return await waitUntil(async () => {
        const v = await readZoom(sess);
        return near(v, want) ? v : null;
      }, 15000, `量到 dpr=${want}`);
    } catch (_) { return readZoom(sess); }
  };
  const zoomTab = await openWebTab(host, { url: `http://127.0.0.1:${PORT}/zoom?arm=zoombase`, marker: 'arm=zoombase' });
  let z0 = null;
  try {
    z0 = await waitUntil(async () => {
      const v = await readZoom(zoomTab.sess);
      return v && v.dpr > 0 ? v : null;
    }, 15000, '读到 dpr 基线');
  } catch (_) { z0 = await readZoom(zoomTab.sess); }
  checkControl('缩放基线读得到 dpr（>0）', !!z0 && z0.dpr > 0, z0);
  await host.bridge('settings:set', { key: 'textZoom', value: 150 });
  const z1 = await readAt(zoomTab.sess, z0.dpr * 1.5);
  check('改「页面缩放」立刻作用在已打开的标签上（量到 1.5 倍）', near(z1, z0.dpr * 1.5), { z0, z1, ratio: z1 && z1.dpr / z0.dpr });
  const zoomTab2 = await openWebTab(host, { url: `http://127.0.0.1:${PORT}/zoom?arm=zoomnew`, marker: 'arm=zoomnew' });
  const zNew = await readZoom(zoomTab2.sess);
  check('新建标签一建出来就带上缩放设置（不是只对老标签补一刀）', near(zNew, z0.dpr * 1.5), { z0, zNew });
  await host.bridge('settings:set', { key: 'textZoom', value: 100 });
  const zBack = await readAt(zoomTab2.sess, z0.dpr);
  check('缩放拨回 100% 也能落回去', near(zBack, z0.dpr), { z0, zBack });
  zoomTab.sess.close(); zoomTab2.sess.close();

  // 广告过滤总开关：上一轮已经证明「开着时 /ad.js 被拦」，这一轮补上「关了它就得放行」，否则这条开关是死的
  await host.bridge('settings:set', { key: 'adBlockingEnabled', value: false });
  const statsOff = await host.bridge('adblock:stats');
  check('关掉后 adblock:stats 如实报 enabled=false', statsOff.enabled === false, { enabled: statsOff.enabled, source: statsOff.source });
  const adbOff = await openWebTab(host, { url: `http://127.0.0.1:${PORT}/go?arm=adboff`, marker: 'arm=adboff' });
  const adbOffProbe = await readProbe(adbOff.sess);
  check('关掉广告过滤后 /ad.js 又能加载（同一条规则、同一个端口）', adbOffProbe.ad === 'loaded' && adbOffProbe.ok === 'loaded', { ad: adbOffProbe.ad, ok: adbOffProbe.ok });
  adbOff.sess.close();
  await host.bridge('settings:set', { key: 'adBlockingEnabled', value: true });
  const adbOn = await openWebTab(host, { url: `http://127.0.0.1:${PORT}/go?arm=adbon`, marker: 'arm=adbon' });
  const adbOnProbe = await readProbe(adbOn.sess);
  check('重新打开广告过滤后 /ad.js 又被拦下', adbOnProbe.ad === 'blocked', { ad: adbOnProbe.ad });
  adbOn.sess.close();

  // 搜索引擎：地址栏里一句不带域名的话该落成哪个模板。只看标签最终的那个 URL，
  // 不要求它真加载出来（navigate 先定 URL 再发请求），事后立刻把这个标签领回本地站。
  const tabIdOf = (marker) => host.evaluate(`state.tabs.find((t) => t.url.includes(${JSON.stringify(marker)}))?.id ?? null`);
  const tabUrlOf = (id) => host.evaluate(`state.tabs.find((t) => t.id === ${id})?.url || ''`);
  const SEARCH_QUERY = 'justbrowse smoke query';
  const searchTab = await tabIdOf('arm=zoombase');
  const goQuery = async (engine, host0) => {
    await host.bridge('settings:set', { key: 'searchEngine', value: engine });
    await host.bridge('tabs:action', { cmd: 'navigate', id: searchTab, url: SEARCH_QUERY });
    try {
      return await waitUntil(async () => {
        const u = await tabUrlOf(searchTab);
        return new RegExp(host0).test(u) ? u : null;
      }, 8000, `${engine} 的模板`);
    } catch (_) { return tabUrlOf(searchTab); }
  };
  checkControl('缩放靶标签的 id 拿得到（搜索这一臂借它用）', !!searchTab, { searchTab });
  const uBaidu = await goQuery('BAIDU', 'baidu\\.com');
  checkControl('一句查询词会走搜索：BAIDU 模板 + 编码后的词', uBaidu === `https://www.baidu.com/s?wd=${encodeURIComponent(SEARCH_QUERY)}`, uBaidu);
  const uDdg = await goQuery('DUCKDUCKGO', 'duckduckgo');
  check('换「默认搜索引擎」立刻作用到地址栏（同一个词换了模板）', uDdg === `https://duckduckgo.com/?q=${encodeURIComponent(SEARCH_QUERY)}`, uDdg);
  await host.bridge('tabs:action', { cmd: 'navigate', id: searchTab, url: `http://127.0.0.1:${PORT}/zoom?arm=zoodone` });
  await host.bridge('settings:set', { key: 'searchEngine', value: 'BING' });

  // 「深色变体」只作用在自己的界面上（网页不看它，与 Android 一致），所以取证读 chrome UI 的类名与计算背景色
  const uiBg = () => host.evaluate('getComputedStyle(document.body).backgroundColor');
  const bgBase = await uiBg();
  await host.bridge('settings:set', { key: 'darkThemeVariant', value: 'AMOLED' });
  const amoledOn = await waitUntil(async () => {
    const v = { cls: await host.evaluate('document.body.classList.contains("amoled")'), bg: await uiBg() };
    return v.cls && v.bg === 'rgb(0, 0, 0)' ? v : null;
  }, 10000, 'AMOLED 点亮且界面底色纯黑').catch(async () => ({ cls: await host.evaluate('document.body.classList.contains("amoled")'), bg: await uiBg() }));
  check('切「深色变体 = 纯黑」把界面底色真的改成纯黑（chrome UI 的计算值）', amoledOn.cls === true && amoledOn.bg === 'rgb(0, 0, 0)', { bgBase, amoledOn });
  await host.bridge('settings:set', { key: 'darkThemeVariant', value: 'DEFAULT' });
  const amoledOff = await waitUntil(async () => {
    const v = { cls: await host.evaluate('document.body.classList.contains("amoled")'), bg: await uiBg() };
    return !v.cls && v.bg === bgBase ? v : null;
  }, 10000, '变体拨回默认').catch(async () => ({ cls: await host.evaluate('document.body.classList.contains("amoled")'), bg: await uiBg() }));
  check('拨回「默认」变体后界面底色回到原值（不是只加不减）', amoledOff.cls === false && amoledOff.bg === bgBase, { bgBase, amoledOff });

  // 18) 两个开关叠在一起：设置里说「关掉 JavaScript 后网页强制深色照旧」，
  //     那这一臂里把「网页强制深色」拨掉也必须真的拨掉 —— 撤样式走的是 executeJavaScript，
  //     而这条路正被脚本开关堵着，只能改用 CDP 的 DOM 域摘节点。
  await host.bridge('settings:set', { key: 'javaScriptEnabled', value: false });
  const darkJsOff = await openWebTab(host, { url: `http://127.0.0.1:${PORT}/go?arm=jsdark`, marker: 'arm=jsdark' });
  const dPre = await overlayByDom(darkJsOff.sess);
  checkControl('关脚本 + 强制深色开着：这一臂身份认得出、早期反相在 DOM 里、滤镜作用到根元素',
    /LIGHT-jsdark/.test(dPre.mark) && dPre.overlay > 0 && /invert\(1\)/.test(dPre.filter), dPre);
  await host.bridge('settings:set', { key: 'forceDarkPages', value: false });
  const dOff = await waitUntil(async () => {
    const v = await overlayByDom(darkJsOff.sess);
    return v.overlay === 0 && !/invert\(1\)/.test(v.filter) ? v : null;
  }, 15000, '反相被撤掉').catch(() => overlayByDom(darkJsOff.sess));
  check('关脚本的标签里把「网页强制深色」拨掉，反相真的撤了（DOM 与计算值两路都空）', dOff.overlay === 0 && !/invert\(1\)/.test(dOff.filter), dOff);
  // 加回来在这一臂只能等重新加载：Chrome 130 的 CDP 没有「插节点又不跑脚本」的命令
  // （DOM.insertAdjacentHTML 实测 -32601 wasn't found），所以先证明「不重载确实不加」，再证明「重载会加」
  await host.bridge('settings:set', { key: 'forceDarkPages', value: true });
  await sleep(1500);
  const dSame = await overlayByDom(darkJsOff.sess);
  check('关脚本的标签里重新打开强制深色：当次导航确实加不回来（这条把上面的实测限制钉住）',
    /LIGHT-jsdark/.test(dSame.mark) && dSame.overlay === 0 && !/invert\(1\)/.test(dSame.filter), dSame);
  await darkJsOff.sess.send('Page.reload').catch(() => {});
  const dOn = await waitUntil(async () => {
    const v = await overlayByDom(darkJsOff.sess);
    return v.overlay > 0 && /invert\(1\)/.test(v.filter) ? v : null;
  }, 20000, '重新加载后反相回来了').catch(() => overlayByDom(darkJsOff.sess));
  check('同一个标签重新加载后，反相由 preload 补回来（DOM 与计算值两路都在）', dOn.overlay > 0 && /invert\(1\)/.test(dOn.filter), dOn);
  darkJsOff.sess.close();
  await host.bridge('settings:set', { key: 'javaScriptEnabled', value: true });

  await host.screenshot(path.join(OUT, 'chrome-settings.png'));
  const phase1Errors = rendererErrors(logPath);
  check('chrome UI 无渲染层报错', phase1Errors.length === 0, phase1Errors.slice(0, 3));
  host.close();
  await stopApp();

  await coldStartPhase(PORT);
  finish();
}

/**
 * 开一个 /jscheck 标签，取「页面脚本跑没跑」的证据。
 * 只做两件事：让 chrome 建新标签、从 /json/list 读 URL 与标题 —— 全程不 attach，
 * 因为脚本被禁时那个标签的调试器名额归主进程占着，而且页面内求值也跑不动。
 * found 与 title 是防「假通过」的：目标根本没建出来时 URL 里同样没有 #ran。
 */
async function openJsArm(host, PORT, arm) {
  const marker = `/jscheck?arm=${arm}`;
  await host.bridge('tabs:action', { cmd: 'new', url: `http://127.0.0.1:${PORT}${marker}` });
  let t;
  try {
    t = await waitForTarget((x) => x.url.includes(marker) && x.type === 'page', 25000);
  } catch (e) {
    return { found: false, url: `没有这个页面目标：${e.message}`, title: '', tabId: null, targetId: null };
  }
  const deadline = Date.now() + 6000;
  let cur = t;
  for (;;) {
    cur = (await listTargets()).find((x) => x.id === t.id) || cur;
    if (cur && /#ran/.test(cur.url)) break;
    if (Date.now() > deadline) break;
    await sleep(300);
  }
  const tabId = await host.evaluate(`state.tabs.find((t) => t.url.includes(${JSON.stringify(marker)}))?.id ?? null`);
  return { found: true, url: cur.url, title: cur.title, tabId, targetId: t.id };
}

/** 把已有标签导航到另一个 /jscheck 臂（用于验证 detach 后覆盖立即失效） */
async function navigateJsArm(host, PORT, tabId, arm) {
  const marker = `/jscheck?arm=${arm}`;
  if (!tabId) return { found: false, url: `拿不到标签 id（tabId=${String(tabId)}）`, title: '' };
  await host.bridge('tabs:action', { cmd: 'navigate', id: tabId, url: `http://127.0.0.1:${PORT}${marker}` });
  const deadline = Date.now() + 12000;
  let cur = null;
  for (;;) {
    cur = (await listTargets()).find((x) => x.type === 'page' && x.url.includes(marker));
    if (cur && /#ran/.test(cur.url)) return { found: true, url: cur.url, title: cur.title };
    if (Date.now() > deadline) return { found: !!cur, url: cur ? cur.url : '（没有这个页面目标）', title: cur ? cur.title : '' };
    await sleep(300);
  }
}

/** 沙箱里 gm-values.json 记了哪些键（不依赖脚本执行的取证通道） */
function gmMarks(dir) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dir, 'gm-values.json'), 'utf8'));
    return Object.values(d).flatMap((byKey) => Object.keys(byKey || {}));
  } catch (_) {
    return [];
  }
}

/**
 * 第二阶段：换一个沙箱，预先钉好 PIN、写好「上次开着的标签」（主空间一条 + 独立空间一条），
 * 重开一次 —— 看冷启动有没有把没验证过的那条加载出来。
 */
async function coldStartPhase(PORT) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-cold-'));
  const PIN2 = '31415';
  const salt = crypto.randomBytes(16);
  const hash = await derive(PIN2, salt);
  fs.writeFileSync(path.join(dir, 'space-lock.json'), JSON.stringify({
    privateConfigured: true,
    pinSalt: salt.toString('base64'),
    pinHash: hash.toString('base64'),
    helloEnabled: false,
  }, null, 1), 'utf8');
  const MAIN_URL = `http://127.0.0.1:${PORT}/go?arm=coldmain`;
  const PRIV_URL = `http://127.0.0.1:${PORT}/go?arm=coldpriv`;
  fs.writeFileSync(path.join(dir, 'open-tabs.json'), JSON.stringify({
    items: [
      { url: MAIN_URL, title: 'cold main', space: 'MAIN' },
      { url: PRIV_URL, title: 'cold priv', space: 'PRIVATE' },
    ],
  }, null, 1), 'utf8');

  const { host, logPath } = await launch(dir, 'electron-coldstart.log');
  // 后台标签没有 CDP 页面目标，「加载过没有」只能看它自己落的分库历史。
  // 独立空间那一份现在是密文，直接 grep 原文件永远「干净」—— 取证必须用同一把登录钥匙解开再读，
  // 不然「没加载」这个结论是假的（磁盘搜不到 ≠ 库里没有）。
  const ring = await createKeyRing(dir);
  const privUrls = () => new DataStore(dir, { cipher: (s, n) => ring.cipher(s, n) }).listHistory(0, 'PRIVATE').map((h) => h.url);
  const privLoaded = () => privUrls().some((u) => u.includes('arm=coldpriv'));
  const mainHistoryFile = path.join(dir, 'history.json');

  const coldMain = await waitForTarget((t) => t.url.includes('arm=coldmain') && t.type === 'page', 30000);
  const coldMainSess = await CdpSession.open(coldMain.webSocketDebuggerUrl);
  const coldProbe = await readProbe(coldMainSess);
  checkControl('冷启动把主空间那条加载了（探针读得到）', coldProbe.arm === 'coldmain', coldProbe);
  let mainChannelOk = false;
  try {
    await waitUntil(() => fs.existsSync(mainHistoryFile) && fs.readFileSync(mainHistoryFile, 'utf8').includes('arm=coldmain'),
      15000, '主空间历史落盘');
    mainChannelOk = true;
  } catch (_) { /* 通道不成立就由下面的 control 报 */ }
  checkControl('历史文件是可信的取证通道（主空间那条在里面）', mainChannelOk, mainHistoryFile);

  await waitUntil(() => host.evaluate('state.tabs.length > 0').catch(() => false), 25000, '标签状态到位');
  const counts0 = await host.evaluate('({ ...state.tabCountBySpace })');
  check('独立空间那条只是记着：徽标数得出，页面却没在跑', counts0.PRIVATE === 1 && counts0.MAIN === 1, counts0);
  await sleep(2000);
  check('没验证过就没有独立空间的页面在跑（解开密文后历史里干净）', privLoaded() === false, { file: fs.existsSync(path.join(dir, 'history-private.json')), keySource: ring.source });
  check('也没被错恢复到主空间（主空间历史里没有它）', !fs.readFileSync(mainHistoryFile, 'utf8').includes('arm=coldpriv'));

  const blind = await host.bridge('space:switch', { target: 'PRIVATE' });
  check('冷启动直接切独立空间被拒（要 PIN）', blind.denied === true && blind.needPin === true, blind);
  await sleep(800);
  check('被拒之后仍然没有加载', privLoaded() === false);

  const ok = await host.bridge('space:switch', { target: 'PRIVATE', pin: PIN2 });
  check('输对 PIN 才放进来', ok.space === 'PRIVATE' && !ok.denied, ok);
  const coldPriv = await waitForTarget((t) => t.url.includes('arm=coldpriv') && t.type === 'page', 25000);
  const privSess = await CdpSession.open(coldPriv.webSocketDebuggerUrl);
  const privProbe = await readProbe(privSess);
  check('验证过了才把那条标签加载出来', privProbe.arm === 'coldpriv', privProbe);
  check('它落在独立空间自己的 Cookie 桶里', privProbe.cookie === 'jbmark=coldpriv', privProbe.cookie);
  // [control] 同一个解密通道必须证明「窗内会写」：进得去之后这一条要翻成 true，
  // 否则上面那两条「没加载」只是通道本身读不到东西
  const loadedIn = await waitUntil(() => (privLoaded() ? true : null), 15000, '验证后独立空间历史解得开、且有那条')
    .catch(() => false);
  check('解得开独立空间历史，进来后那条真的落了库（取证通道自证）', loadedIn === true, privUrls());

  const tabsFile = JSON.parse(fs.readFileSync(path.join(dir, 'open-tabs.json'), 'utf8'));
  check('待恢复的条目没被这次写入抹掉', tabsFile.items.some((i) => i.space === 'PRIVATE' && /arm=coldpriv/.test(i.url)), tabsFile.items);
  const coldErrors = rendererErrors(logPath);
  check('冷启动这轮 chrome UI 无渲染层报错', coldErrors.length === 0, coldErrors.slice(0, 3));

  privSess.close(); coldMainSess.close(); host.close();
  await stopApp();
  try { if (failures === 0) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* 留着看 */ }
}

main().catch((e) => {
  console.error('[smoke] 崩了:', e.stack || e.message);
  finish(1);
});

// 卡死（等一个永远不来的条件）时别让 electron 挂在后台占着 CDP 端口 —— 下一轮就会连到那个旧实例上，
// 断言红得没道理。到点强制走一遍收尾：杀进程、关站点、按失败退出。
setTimeout(() => {
  console.error('\n[fatal] 冒烟超过 18 分钟没结束，按失败强制收尾');
  finish(1);
}, 18 * 60 * 1000).unref();

process.on('SIGINT', () => finish(1));
