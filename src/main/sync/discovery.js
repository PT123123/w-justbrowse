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
    this.browser.on('up', (svc) => {
      if (!svc.port || !svc.addresses?.length) return;
      const host = svc.addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || svc.host;
      const key = svc.fqdn || svc.name;
      this.peers.set(key, {
        key,
        name: svc.name,
        host,
        port: svc.port,
        lastSeen: Date.now(),
      });
      this.log(`发现设备：${svc.name} @ ${host}:${svc.port}`);
      this.onPeersChanged?.(this.listPeers());
    });
    this.browser.on('down', (svc) => {
      const key = svc.fqdn || svc.name;
      if (this.peers.delete(key)) {
        this.log(`设备离线：${svc.name}`);
        this.onPeersChanged?.(this.listPeers());
      }
    });
  }

  stopBrowse() {
    if (this.browser) {
      try { this.browser.stop(); } catch (_) { /* noop */ }
      this.browser = null;
    }
    this.peers.clear();
    this.onPeersChanged?.([]);
  }

  listPeers() {
    return [...this.peers.values()].sort((a, b) => a.name.localeCompare(b.name));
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
