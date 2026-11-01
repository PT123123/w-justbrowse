'use strict';
/**
 * mDNS 局域网发现 — core/sync/NsdDiscovery.kt 等价实现（bonjour-service）。
 * 与 Android 端同为 _shellsync._tcp 服务类型。
 */

const os = require('os');
const { Bonjour } = require('bonjour-service');

const SERVICE_TYPE = 'shellsync';

class Discovery {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.bonjour = null;
    this.published = null;
    this.browser = null;
    /** 服务名 → { name, host, port, lastSeen } */
    this.peers = new Map();
    this.onPeersChanged = null;
  }

  /** 注册本机服务（让手机能发现 PC） */
  publish(port, name) {
    if (this.published) return;
    this.bonjour = this.bonjour || new Bonjour();
    const serviceName = name || `${os.hostname().split('.')[0]}（PC · JustBrowse）`;
    this.published = this.bonjour.publish({
      name: serviceName,
      type: SERVICE_TYPE,
      port,
      txt: { app: 'justbrowse', platform: 'windows' },
    });
    this.log(`mDNS 已注册：${serviceName} @ :${port}`);
  }

  unpublish() {
    return new Promise((resolve) => {
      if (!this.published) return resolve();
      this.published.stop(() => resolve());
      this.published = null;
    });
  }

  /** 开始浏览局域网内的 _shellsync._tcp 服务（含安卓设备） */
  startBrowse() {
    if (this.browser) return;
    this.bonjour = this.bonjour || new Bonjour();
    this.browser = this.bonjour.find({ type: SERVICE_TYPE });
    // 收到广播是异步回调：这里抛出去就是 bonjour 内部未捕获异常（整个主进程陪葬），
    // 所以一条设备记录坏了只丢这一条，别的照常
    this.browser.on('up', (svc) => {
      try {
        if (!svc.port || !svc.addresses?.length) return;
        const host = svc.addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || svc.host;
        const key = svc.fqdn || svc.name;
        this.peers.set(key, {
          key,
          name: svc.name || host,
          host,
          port: svc.port,
          lastSeen: Date.now(),
        });
        this.log(`发现设备：${svc.name} @ ${host}:${svc.port}`);
        this.onPeersChanged?.(this.listPeers());
      } catch (e) {
        console.warn('[discovery] 设备记录处理失败（忽略该条）:', e && e.message);
      }
    });
    this.browser.on('down', (svc) => {
      try {
        const key = svc.fqdn || svc.name;
        if (this.peers.delete(key)) {
          this.log(`设备离线：${svc.name}`);
          this.onPeersChanged?.(this.listPeers());
        }
      } catch (e) {
        console.warn('[discovery] 设备离线处理失败（忽略）:', e && e.message);
      }
    });
  }

  stopBrowse() {
    if (this.browser) {
      try { this.browser.stop(); } catch (_) { /* noop */ }
      this.browser = null;
    }
    this.peers.clear();
    try {
      this.onPeersChanged?.([]);
    } catch (_) { /* 通知失败不影响已停的浏览器 */ }
  }

  listPeers() {
    return [...this.peers.values()].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  }

  destroy() {
    this.stopBrowse();
    return this.unpublish().then(() => {
      this.bonjour?.destroy?.();
      this.bonjour = null;
    });
  }
}

module.exports = { Discovery, SERVICE_TYPE };
