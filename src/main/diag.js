'use strict';
/**
 * 诊断与兜底 —— 让「一处出错」不再等于「整个应用没了」。
 *
 * 打包后的应用没有控制台，看不见报错就等于没报错，所以这一层管四件事：
 * - console.* 全量镜像到 `<userData>/logs/main.log`（超 2MB 轮转一代，关于页给得出路径）
 * - 主进程的 uncaughtException / unhandledRejection：记下 + 界面说一句，进程继续跑
 *   （浏览器壳里最坏的结果是「一个标签废了」，不该是「连同所有标签一起没了」）
 * - 给渲染层发消息先认窗口还在不在：关窗与退出时窗口是第一个没的
 * - webRequest 钩子必定回调：回调没执行 = Chromium 一直等 = 页面白屏卡死；
 *   钩子里的业务抛了异常也要放行原请求，异常只记一次（同签名 10 秒内不刷屏）
 */

const fs = require('fs');
const path = require('path');

const MAX_LOG_BYTES = 2 << 20;
const DUP_WINDOW_MS = 10_000;

let logPath = null;
let logBytes = 0;
/** 同一个错 repeated 时的抑制表：signature → { count, lastAt, logged } */
const recent = new Map();
let errorSink = null;

function initLogFile(userDataDir) {
  try {
    const dir = path.join(userDataDir, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    logPath = path.join(dir, 'main.log');
    logBytes = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
    mirrorConsole();
    append('log', `[diag] ===== 启动 v${appVersion()} electron ${process.versions.electron} ===== log=${logPath}`);
  } catch (e) {
    logPath = null; // 日志目录都建不了（磁盘满/权限）：只走 stdout，不能因此起不来
    try { console.warn('[diag] 日志文件不可用:', e.message); } catch (_) { /* noop */ }
  }
  return logPath;
}

function getLogPath() {
  return logPath;
}

function appVersion() {
  try { return require('../../package.json').version; } catch (_) { return '?'; }
}

function append(level, text) {
  if (!logPath) return;
  try {
    const line = `${new Date().toISOString()} ${level} ${text}\n`;
    if (logBytes > MAX_LOG_BYTES) {
      fs.renameSync(logPath, `${logPath}.old`); // 只留一代，够回溯上一轮
      logBytes = 0;
    }
    fs.appendFileSync(logPath, line, 'utf8');
    logBytes += Buffer.byteLength(line);
  } catch (_) {
    // 日志自己写不动不能把主进程带下去；关掉文件通道，stdout 照旧
  }
}

function mirrorConsole() {
  for (const level of ['log', 'info', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      append(level, args.map(fmt).join(' '));
    };
  }
}

function fmt(v) {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.stack || v.message;
  try { return JSON.stringify(v); } catch (_) { return String(v); }
}

/** 内部错误出口：日志 + 界面（sink 由 main.js 接线，把消息推给渲染层） */
function reportError(where, err) {
  const e = err instanceof Error ? err : new Error(String(err && err.message ? err.message : err));
  const sig = `${where}|${e.message}`;
  const now = Date.now();
  const hit = recent.get(sig);
  if (hit && now - hit.lastAt < DUP_WINDOW_MS) {
    hit.count += 1;
    hit.lastAt = now;
    return; // 同一个错在节拍上反复出现时，刷屏会把有用的行挤掉
  }
  const tail = hit && hit.count > 1 ? `（上一个 10 秒里同类重复 ${hit.count - 1} 次）` : '';
  recent.set(sig, { count: 1, lastAt: now });
  console.error(`[${where}] ${e.stack || e.message}${tail}`);
  try { if (errorSink) errorSink(where, e); } catch (_) { /* sink 自己坏了不能再抛 */ }
}

function setErrorSink(fn) {
  errorSink = fn;
}

/**
 * 主进程兜底。注意：记下并继续跑，不退进程 ——
 * 异常发生在事件回调里（webContents 正在销毁、窗口已经没了）时，
 * 退进程等于把用户正在看的所有标签一起丢掉，还留下一个没窗口的空壳。
 */
function installProcessGuards() {
  process.on('uncaughtException', (e) => reportError('uncaught', e));
  process.on('unhandledRejection', (reason) => {
    reportError('unhandled-rejection', reason instanceof Error ? reason : new Error(String(reason)));
  });
}

/** 窗口或它的文档已经没了 —— 关窗、退出、崩溃恢复期间都会撞上 */
function sendable(win) {
  return !!win && !win.isDestroyed() && !!win.webContents && !win.webContents.isDestroyed();
}

/** 返回值是「到底发出去了没有」，调用方要据此如实说，不要假装界面收到了 */
function safeSend(win, channel, payload) {
  if (!sendable(win)) return false;
  try {
    win.webContents.send(channel, payload);
    return true;
  } catch (e) {
    reportError(`send:${channel}`, e);
    return false;
  }
}

/**
 * 包一条 webRequest 钩子：业务异常绝不吞掉回调。
 * Chromium 在等 callback —— 不回调就是这条请求永远挂着、页面转圈到超时。
 */
function guardWebRequest(name, handler) {
  return (details, callback) => {
    let done = false;
    const once = (result) => {
      if (done) return;
      done = true;
      try { callback(result || {}); } catch (e) { reportError(`webRequest-callback:${name}`, e); }
    };
    try {
      handler(details, once);
    } catch (e) {
      reportError(`webRequest:${name}`, e);
    }
    once({}); // 处理器忘了回调（或半路抛了）—— 放行，不能让请求陪葬
  };
}

module.exports = { initLogFile, getLogPath, reportError, setErrorSink, installProcessGuards, safeSend, sendable, guardWebRequest };
