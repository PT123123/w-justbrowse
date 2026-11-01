'use strict';
/**
 * 下载管理 — will-download 监听 + 下载历史（session 内存 + 落盘 JSON）。
 */

const path = require('path');
const fs = require('fs');
const { shell, dialog } = require('electron');
const { JsonStore } = require('./store');
const { safeSend, sendable, reportError } = require('./diag');

const HISTORY_LIMIT = 200;

class DownloadManager {
  constructor({ win, store, userDataDir }) {
    this.win = win;
    this.store = store;
    this.items = new Map(); // electron DownloadItem id → 记录
    this.historyStore = new JsonStore(path.join(userDataDir, 'downloads.json'), { items: [] });
  }

  /** 由 TabManager.setupSession 注册到持久 session */
  handle(event, item, wc) {
    // 这个监听器抛了就等于「点了下载但什么都没发生」：路径、对话框、任意一步出问题都自己收着
    try {
      const d = this.store.settings.data;
      if (d.askDownloadLocation) {
        // 窗口正在销毁时 showSaveDialogSync 会抛，那种情况下没什么可问的，直接按设置里的目录落
        const parent = sendable(this.win) ? this.win : null;
        const savePath = dialog.showSaveDialogSync(parent, { defaultPath: item.getFilename() });
        if (!savePath) {
          item.cancel();
          return;
        }
        item.setSavePath(savePath);
      } else {
        item.setSavePath(uniquePath(path.join(defaultDownloadDir(d), item.getFilename())));
      }
      this.track(item);
    } catch (e) {
      reportError('will-download', e);
      try { item.cancel(); } catch (_) { /* 已经不在了 */ }
    }
  }

  track(item) {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const rec = {
      id,
      filename: item.getFilename(),
      url: item.getURL(),
      path: item.getSavePath(),
      total: item.getTotalBytes(),
      received: 0,
      state: 'progressing',
      startTime: Date.now(),
    };
    this.items.set(id, { item, rec });
    this.pushHistory(rec);

    item.on('updated', (_, state) => {
      try {
        rec.received = item.getReceivedBytes();
        rec.total = item.getTotalBytes();
        rec.state = state === 'interrupted' ? 'interrupted' : 'progressing';
      } catch (e) {
        reportError('download-updated', e);
        return;
      }
      this.notify();
    });
    item.once('done', (_, state) => {
      try {
        rec.state = state; // completed / cancelled / interrupted
        rec.received = item.getReceivedBytes();
        rec.path = item.getSavePath();
      } catch (e) {
        reportError('download-done', e);
        return;
      }
      this.notify();
    });
    this.notify();
  }

  pushHistory(rec) {
    this.historyStore.data.items.unshift({ ...rec });
    if (this.historyStore.data.items.length > HISTORY_LIMIT) this.historyStore.data.items.length = HISTORY_LIMIT;
    this.historyStore.saveSoon();
  }

  /** 当前实际落盘的目录（设置页与目录选择框都读它） */
  currentDir() {
    return defaultDownloadDir(this.store.settings.data);
  }

  list() {    const live = [...this.items.values()].map((x) => x.rec);
    const liveIds = new Set(live.map((r) => r.id));
    const past = this.historyStore.data.items.filter((r) => !liveIds.has(r.id));
    return [...live, ...past].slice(0, 100);
  }

  open(id) {
    const rec = this.findById(id);
    if (rec?.path && rec.state === 'completed') shell.openPath(rec.path).catch((e) => reportError('downloads:open', e));
  }

  showInFolder(id) {
    const rec = this.findById(id);
    if (!rec?.path) return;
    try {
      shell.showItemInFolder(rec.path);
    } catch (e) {
      reportError('downloads:show', e);
    }
  }

  clearFinished() {
    for (const [id, { item }] of this.items) {
      // 下载项在应用退出/被取消后是个空壳，getState 会抛 —— 抛了就当它已经完事了
      try {
        if (item.getState() !== 'progressing') this.items.delete(id);
      } catch (_) {
        this.items.delete(id);
      }
    }
    this.historyStore.data.items = [];
    this.historyStore.saveNow();
    this.notify();
  }

  cancel(id) {
    const it = this.items.get(id);
    if (!it) return;
    try {
      it.item.cancel();
    } catch (e) {
      reportError('downloads:cancel', e);
    }
  }

  findById(id) {
    return this.items.get(id)?.rec || this.historyStore.data.items.find((r) => r.id === id);
  }

  notify() {
    const list = this.list();
    const activeCount = list.filter((r) => r.state === 'progressing').length;
    safeSend(this.win, 'downloads:state', { items: list, activeCount });
  }
}

/** 应用下载目录：设置里指过就用它，否则退回系统「下载」；同名自动加序号 */
function defaultDownloadDir(settings = {}) {
  const custom = String(settings.downloadPath || '').trim();
  if (custom) {
    try {
      fs.mkdirSync(custom, { recursive: true });
      return custom;
    } catch (e) {
      console.warn(`[downloads] 下载目录「${custom}」用不了，退回系统目录：${e.message}`);
    }
  }
  const dir = path.join(require('os').homedir(), 'Downloads');
  return fs.existsSync(dir) ? dir : require('os').homedir();
}

function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return p;
}

module.exports = { DownloadManager, defaultDownloadDir };
