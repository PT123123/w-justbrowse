'use strict';
/**
 * 下载管理 — will-download 监听 + 下载历史（session 内存 + 落盘 JSON）。
 */

const path = require('path');
const fs = require('fs');
const { shell, dialog } = require('electron');
const { JsonStore } = require('./store');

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
    const d = this.store.settings.data;
    if (d.askDownloadLocation) {
      const savePath = dialog.showSaveDialogSync(this.win, { defaultPath: item.getFilename() });
      if (!savePath) {
        item.cancel();
        return;
      }
      item.setSavePath(savePath);
    } else {
      item.setSavePath(uniquePath(path.join(defaultDownloadDir(), item.getFilename())));
    }
    this.track(item);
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
      rec.received = item.getReceivedBytes();
      rec.total = item.getTotalBytes();
      rec.state = state === 'interrupted' ? 'interrupted' : 'progressing';
      this.notify();
    });
    item.once('done', (_, state) => {
      rec.state = state; // completed / cancelled / interrupted
      rec.received = item.getReceivedBytes();
      rec.path = item.getSavePath();
      this.notify();
    });
    this.notify();
  }

  pushHistory(rec) {
    this.historyStore.data.items.unshift({ ...rec });
    if (this.historyStore.data.items.length > HISTORY_LIMIT) this.historyStore.data.items.length = HISTORY_LIMIT;
    this.historyStore.saveSoon();
  }

  list() {
    const live = [...this.items.values()].map((x) => x.rec);
    const liveIds = new Set(live.map((r) => r.id));
    const past = this.historyStore.data.items.filter((r) => !liveIds.has(r.id));
    return [...live, ...past].slice(0, 100);
  }

  open(id) {
    const rec = this.findById(id);
    if (rec?.path && rec.state === 'completed') shell.openPath(rec.path);
  }

  showInFolder(id) {
    const rec = this.findById(id);
    if (rec?.path) shell.showItemInFolder(rec.path);
  }

  clearFinished() {
    for (const [id, { item }] of this.items) {
      if (item.getState() !== 'progressing') this.items.delete(id);
    }
    this.historyStore.data.items = [];
    this.historyStore.saveNow();
    this.notify();
  }

  cancel(id) {
    const it = this.items.get(id);
    if (it) it.item.cancel();
  }

  findById(id) {
    return this.items.get(id)?.rec || this.historyStore.data.items.find((r) => r.id === id);
  }

  notify() {
    const list = this.list();
    const activeCount = list.filter((r) => r.state === 'progressing').length;
    this.win?.webContents?.send('downloads:state', { items: list, activeCount });
  }
}

/** 应用下载目录（同名自动加序号） */
function defaultDownloadDir() {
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
