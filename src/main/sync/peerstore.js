'use strict';
/**
 * 已知对端设备表 — sync-peers.json（普通 JSON 落盘）。
 *
 * v2 简化后没有配对密钥这回事（混淆级加密，密钥内嵌 App），这张表只管三件事：
 *   1. 记住见过的设备（deviceId → deviceName/host/port），UI 展示 + 掉线重连
 *   2. 每台设备的增量推送水位 watermarks（"MAIN:history" → 已同步到的最大时间戳）
 *   3. ignored 标记：用户不想跟某台设备同步时按它跳过（自动发现不连、收推也丢弃）
 */

const fs = require('fs');
const path = require('path');

class PeerStore {
  constructor(file) {
    this.file = file;
    this.items = [];
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.items = Array.isArray(data.items) ? data.items : [];
    } catch (e) {
      console.error(`[sync-peers] ${path.basename(this.file)} 读不出/坏了（${e.message}），按空表起步，且不覆盖原文件`);
      this.persistFailed = true;
    }
  }

  save() {
    if (this.persistFailed) return false;
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ items: this.items }, null, 1), 'utf8');
      fs.renameSync(tmp, this.file);
      return true;
    } catch (e) {
      console.error('[sync-peers] 落盘失败:', e.message);
      return false;
    }
  }

  list() {
    return this.items.map((p) => ({ ...p }));
  }

  /** 参与同步的设备（未忽略的） */
  active() {
    return this.items.filter((p) => !p.ignored).map((p) => ({ ...p }));
  }

  get(deviceId) {
    return this.items.find((p) => p.deviceId === deviceId) || null;
  }

  /** 新增或更新；新设备带 deviceId/deviceName，老设备只 patch 传入的字段 */
  upsert(entry) {
    if (!entry || !entry.deviceId) return null;
    let p = this.get(entry.deviceId);
    if (!p) {
      p = { deviceId: entry.deviceId, deviceName: '', host: null, port: 0, addedAt: Date.now(), lastSyncAt: 0, ignored: false, watermarks: {} };
      this.items.push(p);
    }
    if (entry.deviceName != null) p.deviceName = entry.deviceName || p.deviceName;
    if (entry.host !== undefined) p.host = entry.host;
    if (entry.port !== undefined) p.port = entry.port || p.port;
    if (entry.lastSyncAt !== undefined) p.lastSyncAt = entry.lastSyncAt || p.lastSyncAt;
    if (entry.ignored !== undefined) p.ignored = entry.ignored;
    if (!p.watermarks || typeof p.watermarks !== 'object') p.watermarks = {};
    this.save();
    return { ...p };
  }

  remove(deviceId) {
    const before = this.items.length;
    this.items = this.items.filter((p) => p.deviceId !== deviceId);
    if (this.items.length !== before) this.save();
    return this.items.length !== before;
  }

  watermark(deviceId, space, kind) {
    const p = this.get(deviceId);
    const v = p && p.watermarks ? p.watermarks[`${space}:${kind}`] : undefined;
    return Number.isFinite(v) ? v : 0;
  }

  /** 水位只前进不后退 */
  setWatermark(deviceId, space, kind, ts) {
    const p = this.get(deviceId);
    if (!p) return;
    const key = `${space}:${kind}`;
    const n = Number(ts) || 0;
    if (n > (p.watermarks[key] || 0)) {
      p.watermarks[key] = n;
      this.save();
    }
  }

  clearWatermarks(deviceId) {
    const p = this.get(deviceId);
    if (p) {
      p.watermarks = {};
      this.save();
    }
  }
}

module.exports = { PeerStore };
