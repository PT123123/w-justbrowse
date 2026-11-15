'use strict';
/**
 * 同步控制器 — 协议 v2 实时同步引擎（LocalSend 式体验，无配对流程）。
 *
 * 设计定位：**防明文传输的自动同步**——设备发现彼此（mDNS /health 识别出 JustBrowse v2）
 * 即自动接入同步，不需要输配对码；传输走内置共享密钥的 AES-256-GCM 信封（混淆级，
 * 见 crypto.js）。用户不想跟某台设备同步时，在同步页「忽略」它即可。
 *
 * 数据流：
 *   起 HTTP 服务 + mDNS 注册/发现 → 发现任意 JustBrowse v2 设备自动连接
 *   → 连接建立时双向全量快照交换（LWW 自愈）→ 本地数据一变，debounce 2.5s 增量推给在线对端。
 *
 * 空间：主空间与独立空间各自成块同步，各自有开关（settings.syncSpaceMain / syncSpacePrivate）。
 * 脚本全局共享，不分区。
 */

const os = require('os');
const { SyncServer } = require('./server');
const client = require('./client');
const { Discovery } = require('./discovery');
const { buildSnapshot, applySnapshot, KIND_FIELD } = require('./snapshot');
const crypto = require('./crypto');
const { SPACE_MAIN, SPACE_PRIVATE, SPACE_LABELS } = require('../store');
const { safeSend, reportError } = require('../diag');

const DEFAULT_PORT = 8765;
const PORT_SCAN_END = 8774;          // 手输 IP 添加设备时对端可能的端口范围（与服务端顺延一致）
const CHANGE_DEBOUNCE_MS = 2500;     // 本地变更 → 增量推送的合并窗口
const HEARTBEAT_MS = 30 * 1000;      // 掉线对端的探测周期
const PROBE_BACKOFF_BASE_MS = 30 * 1000;
const PROBE_BACKOFF_MAX_MS = 5 * 60 * 1000;
const FULL_RESYNC_MS = 10 * 60 * 1000; // 在线对端定期双向全量对账（自愈兜底）

class SyncController {
  /**
   * @param opts { store, deviceId, mainWindow, secureStore, peerStore }
   *  peerStore: PeerStore（已知设备 + 水位，普通 JSON 落盘）
   */
  constructor({ store, deviceId, mainWindow, secureStore = null, peerStore = null }) {
    this.store = store;
    this.deviceId = deviceId;
    this.secureStore = secureStore;
    this.peerStore = peerStore;
    this.mainWindow = mainWindow || null;

    this.discovery = new Discovery({ log: (m) => this.log(m) });
    this.discovery.onPeersChanged = () => {
      this.emit();
      this.scheduleProbe(1000); // 有新设备冒出来尽快接上
    };

    this.server = null;
    this.engineOn = false;
    this.serverPort = 0;
    this.mdnsError = null;
    /** deviceId → { deviceName, host, port, connected, lastSyncAt, lastError, failCount, nextProbeAt, busy } */
    this.conn = new Map();
    this.lastStats = null;
    this.lastError = null;
    this._state = {};
    this._probeTimer = null;
    this._heartTimer = null;
    this._changeTimer = null;
    this._flushBusy = false;
    this._syncBusy = false;
  }

  get state() {
    return {
      phase: this.engineOn ? 'Running' : 'Off',
      engineOn: this.engineOn,
      auto: this.autoEnabled(),
      deviceName: this.deviceName(),
      serverPort: this.serverPort,
      mdnsError: this.mdnsError,
      peers: this.engineOn ? this.discovery.listPeers() : [],
      devices: [...this.conn.values()].map((c) => ({
        deviceId: c.deviceId,
        deviceName: c.deviceName,
        host: c.host,
        port: c.port,
        connected: c.connected,
        ignored: c.ignored,
        lastSyncAt: c.lastSyncAt,
        lastError: c.lastError,
      })),
      spaces: this.enabledSpaces(),
      lastStats: this.lastStats,
      lastError: this.lastError,
    };
  }

  setMainWindow(win) {
    this.mainWindow = win;
  }

  emit() {
    this._state = this.state;
    safeSend(this.mainWindow, 'sync:state', this._state);
  }

  log(msg) {
    console.log('[sync]', msg);
  }

  deviceName() {
    return `${os.hostname().split('.')[0]}（PC）`;
  }

  autoEnabled() {
    return this.store.settings.data.syncAuto !== false;
  }

  enabledSpaces() {
    return {
      [SPACE_MAIN]: this.store.settings.data.syncSpaceMain !== false,
      [SPACE_PRIVATE]: this.store.settings.data.syncSpacePrivate !== false,
    };
  }

  setSpaceEnabled(space, enabled) {
    const key = space === SPACE_PRIVATE ? 'syncSpacePrivate' : 'syncSpaceMain';
    this.store.settings.update((d) => { d[key] = !!enabled; });
    // 空间开关变化立刻跟在线对端对一次账（关掉的空间对端也不再收到我们的数据）
    this.scheduleProbe(0);
    this.emit();
  }

  setAuto(enabled) {
    this.store.settings.update((d) => { d.syncAuto = !!enabled; });
    if (enabled) this.start().catch((e) => reportError('sync-engine-start', e));
    else this.stopEngine().catch((e) => reportError('sync-engine-stop', e));
    this.emit();
  }

  /** ===== 引擎生命周期 ===== */

  /** App 启动即调用（auto=false 时只挂空）；重复调用安全 */
  async start() {
    if (this.engineOn) return;
    if (!this.autoEnabled()) { this.emit(); return; }
    this.engineOn = true;
    this.lastError = null;
    try {
      await this.startServer();
    } catch (e) {
      this.engineOn = false;
      this.lastError = `同步服务启动失败：${e.message}`;
      reportError('sync-server-start', e);
      this.emit();
      return;
    }
    try {
      this.discovery.publish(this.serverPort || DEFAULT_PORT);
      this.discovery.startBrowse();
      this.mdnsError = null;
    } catch (e) {
      // 网卡异常/组播被挡时服务照跑，把失败写进状态里让界面提示手输 IP
      reportError('mdns-publish', e);
      this.mdnsError = e.message;
    }
    this._heartTimer = setInterval(() => {
      this.probeAll().catch((e) => reportError('sync-heartbeat', e));
      this.probeDisconnected();
    }, HEARTBEAT_MS);
    this.emit();
    this.scheduleProbe(500); // 起来就先探一轮，见过的设备马上接上
  }

  /** 只停引擎（可再 start）；App 退出走 dispose */
  async stopEngine() {
    this.engineOn = false;
    if (this._heartTimer) { clearInterval(this._heartTimer); this._heartTimer = null; }
    if (this._probeTimer) { clearTimeout(this._probeTimer); this._probeTimer = null; }
    if (this._changeTimer) { clearTimeout(this._changeTimer); this._changeTimer = null; }
    for (const c of this.conn.values()) c.connected = false;
    try { await this.discovery.stopBrowse(); } catch (e) { reportError('mdns-stop', e); }
    try { await this.discovery.unpublish(); } catch (e) { reportError('mdns-unpublish', e); }
    try { await this.server?.stop(); } catch (e) { reportError('sync-server-stop', e); }
    this.server = null;
    this.serverPort = 0;
    this.emit();
  }

  async dispose() {
    await this.stopEngine();
    // 收尾各自吞异常：退出路径上抛一个就把进程挂在这儿，
    // 残留进程还占着单实例锁，用户下次点开是「闪一下没窗口」
    try { await this.discovery.destroy(); } catch (e) { reportError('mdns-destroy', e); }
  }

  async startServer() {
    for (let p = DEFAULT_PORT; p < PORT_SCAN_END; p++) {
      const server = new SyncServer({
        port: p,
        deviceId: this.deviceId,
        deviceName: this.deviceName(),
        getSnapshot: () => this.buildLocalSnapshot(null),
        onDelta: (msg) => this.applyRemote(msg),
        log: (m) => this.log(m),
      });
      try {
        const actualPort = await server.start();
        this.server = server;
        this.serverPort = actualPort;
        return actualPort;
      } catch (e) {
        this.log(`端口 ${p} 不可用：${e.message}`);
      }
    }
    throw new Error(`端口 ${DEFAULT_PORT}-${PORT_SCAN_END - 1} 均被占用`);
  }

  /** ===== 设备表 ===== */

  /**
   * 见到一台 v2 设备就记住（自动信任）。已忽略的设备不参与同步，只留在表里给 UI 展示/恢复。
   * @returns 该设备的记录；被忽略则返回 null
   */
  rememberPeer(deviceId, deviceName, host, port) {
    if (!deviceId || deviceId === this.deviceId) return null;
    const existing = this.peerStore.get(deviceId);
    if (existing && existing.ignored) return null;
    const peer = this.peerStore.upsert({
      deviceId,
      deviceName: deviceName || existing?.deviceName || `${host}:${port}`,
      host: host ?? undefined,
      port: port ?? undefined,
    });
    return peer;
  }

  /** 手动添加设备（mDNS 被挡时手输 IP；端口留空则在 8765-8774 里扫） */
  async addPeer(host, port = 0) {
    let info = null;
    if (port) {
      info = await client.health(host, Number(port));
    } else {
      for (let p = DEFAULT_PORT; p < PORT_SCAN_END && !info; p++) {
        info = await client.health(host, p);
        if (info) port = p;
      }
    }
    if (!info) {
      this.lastError = `无法连接 ${host}${port ? `:${port}` : ''}（检查同一网络/防火墙）`;
      this.emit();
      return { ok: false, message: this.lastError };
    }
    if (info.protocolVersion !== crypto.PROTOCOL_VERSION) {
      this.lastError = '对端是旧版 App（协议 v1），请两端都升级到新版';
      this.emit();
      return { ok: false, message: this.lastError };
    }
    if (info.deviceId === this.deviceId) {
      this.lastError = '那是本机自己';
      this.emit();
      return { ok: false, message: this.lastError };
    }
    const peer = this.rememberPeer(info.deviceId, info.deviceName, host, Number(port));
    if (!peer) {
      this.lastError = '该设备在忽略列表里，先在下面恢复它';
      this.emit();
      return { ok: false, message: this.lastError };
    }
    this.lastError = null;
    await this.ensureConnected(info.deviceId, host, Number(port));
    this.emit();
    return { ok: true };
  }

  /** 忽略/恢复一台设备：忽略即断开且不再自动连接、收推都丢弃；恢复立刻重连对账（补上忽略期间漏掉的数据） */
  setIgnored(deviceId, ignored) {
    this.peerStore.upsert({ deviceId, ignored: !!ignored });
    const c = this.conn.get(deviceId);
    if (ignored) {
      if (c) { c.connected = false; c.ignored = true; }
    } else {
      if (c) c.ignored = false;
      // 立刻双向全量对一次账，别等心跳/10 分钟兜底
      this.ensureConnected(deviceId, c?.host, c?.port).catch((e) => reportError('sync-restore', e));
    }
    this.emit();
  }

  /** ===== 连接与对账 ===== */

  /** 心跳 + 立即探测（mDNS 变化、引擎启动后都会调） */
  scheduleProbe(delayMs) {
    if (this._probeTimer) clearTimeout(this._probeTimer);
    this._probeTimer = setTimeout(() => {
      this._probeTimer = null;
      this.probeAll().catch((e) => reportError('sync-probe', e));
    }, delayMs);
  }

  async probeAll() {
    if (!this.engineOn) return;

    // 候选：mDNS 发现的 + 设备表里记过的地址（mDNS 被挡时靠它重连）
    const seen = new Set();
    const candidates = [];
    for (const p of this.discovery.listPeers()) {
      const key = `${p.host}:${p.port}`;
      if (!seen.has(key)) { seen.add(key); candidates.push(p); }
    }
    for (const peer of this.peerStore.active()) {
      if (!peer.host || !peer.port) continue;
      const key = `${peer.host}:${peer.port}`;
      if (!seen.has(key)) { seen.add(key); candidates.push({ host: peer.host, port: peer.port, name: peer.deviceName }); }
    }

    for (const cand of candidates) {
      const info = await client.health(cand.host, cand.port);
      if (!info || info.protocolVersion !== crypto.PROTOCOL_VERSION || !info.deviceId) continue;
      if (info.deviceId === this.deviceId) continue;
      // 见到 v2 设备自动记住；被忽略的不接
      const peer = this.rememberPeer(info.deviceId, info.deviceName, cand.host, cand.port);
      if (!peer) continue;
      // 已在线的对端顺手更新地址（IP 变了跟着走）
      const c = this.conn.get(info.deviceId);
      if (c && c.connected) {
        c.host = cand.host; c.port = cand.port;
        this.peerStore.upsert({ deviceId: info.deviceId, host: cand.host, port: cand.port });
        continue;
      }
      await this.ensureConnected(info.deviceId, cand.host, cand.port);
    }
  }

  /** 与一台已记住设备建立连接：双向全量对账（幂等，掉线重连/首次发现/定期兜底共用） */
  async ensureConnected(deviceId, host, port) {
    if (!this.engineOn) return;
    const peer = this.peerStore.get(deviceId);
    if (!peer || peer.ignored) return;

    let c = this.conn.get(deviceId);
    if (!c) {
      c = { deviceId, deviceName: peer.deviceName, host, port, connected: false, lastSyncAt: 0, lastError: null, failCount: 0, nextProbeAt: 0, busy: false, ignored: false };
      this.conn.set(deviceId, c);
    }
    if (host) { c.host = host; }
    if (port) { c.port = port; }
    if (peer.deviceName) c.deviceName = peer.deviceName;
    if (c.busy || !c.host || !c.port) return;
    c.busy = true;
    try {
      // 全量快照只构建一次：推出去的和用来推水位的必须是同一份
      const fullSnapshot = this.buildLocalSnapshot(null);
      const pushRes = await client.pushSnapshot(c.host, c.port, this.deviceId, fullSnapshot);
      if (!pushRes.ok) throw new Error(`推送失败：${pushRes.message || pushRes.error}`);
      this.advanceWatermarksFromSnapshot(deviceId, fullSnapshot);

      const pullRes = await client.pullSnapshot(c.host, c.port, this.deviceId);
      if (pullRes.error) throw new Error(`拉取失败：${pullRes.message || pullRes.error}`);
      this.applyRemote({ fromDeviceId: deviceId, snapshot: pullRes.snapshot });

      c.connected = true;
      c.lastSyncAt = Date.now();
      c.lastError = null;
      c.failCount = 0;
      this.peerStore.upsert({ deviceId, host: c.host, port: c.port, lastSyncAt: c.lastSyncAt });
      this.store.syncLog.update((d) => { d.lastPull = Date.now(); d.lastPush = Date.now(); d.lastPeer = c.deviceName || `${c.host}:${c.port}`; });
      this.log(`已连接对端：${c.deviceName}（${c.host}:${c.port}）`);
    } catch (e) {
      c.connected = false;
      c.failCount = (c.failCount || 0) + 1;
      c.lastError = e.message;
      const backoff = Math.min(PROBE_BACKOFF_BASE_MS * 2 ** (c.failCount - 1), PROBE_BACKOFF_MAX_MS);
      c.nextProbeAt = Date.now() + backoff;
      this.log(`连接 ${c.deviceName} 失败：${e.message}（${Math.round(backoff / 1000)}s 后重试）`);
    } finally {
      c.busy = false;
    }
    this.emit();
  }

  /** 掉线对端重连探测（心跳里调）；在线对端到点做一次全量对账兜底 */
  probeDisconnected() {
    if (!this.engineOn) return;
    const now = Date.now();
    for (const c of this.conn.values()) {
      if (c.ignored) continue;
      if (c.connected) {
        if (c.lastSyncAt && now - c.lastSyncAt > FULL_RESYNC_MS) {
          this.ensureConnected(c.deviceId, c.host, c.port).catch((e) => reportError('sync-resync', e));
        }
        continue;
      }
      if (now < c.nextProbeAt) continue;
      this.ensureConnected(c.deviceId, c.host, c.port).catch((e) => reportError('sync-reconnect', e));
    }
  }

  /** 手动「立即同步」：全部在线设备各做一次双向对账 + 增量补推 */
  async syncNow() {
    if (!this.engineOn) {
      this.lastError = '同步引擎未开启';
      this.emit();
      return { ok: false };
    }
    if (this._syncBusy) return { ok: false, message: '正在同步中' };
    this._syncBusy = true;
    try {
      await this.probeAll();
      this.probeDisconnected();
      await this.flushChanges(true);
      this.lastError = null;
    } finally {
      this._syncBusy = false;
    }
    this.emit();
    return { ok: true };
  }

  /** ===== 实时增量 ===== */

  /** DataStore 写钩子：本地数据一变就走这里（store.js onChange） */
  onLocalChange() {
    if (!this.engineOn) return;
    if (this._changeTimer) return;
    this._changeTimer = setTimeout(() => {
      this._changeTimer = null;
      this.flushChanges(false).catch((e) => reportError('sync-flush', e));
    }, CHANGE_DEBOUNCE_MS);
  }

  /** 对每台在线对端推一次「水位之后的增量」 */
  async flushChanges(force) {
    if (!this.engineOn || this._flushBusy) return;
    this._flushBusy = true;
    try {
      for (const c of this.conn.values()) {
        if (!c.connected || c.busy || c.ignored) continue;
        const since = this.sinceFor(c.deviceId);
        const snapshot = this.buildLocalSnapshot(since);
        if (snapshotIsEmpty(snapshot) && !force) continue;
        try {
          const res = await client.pushSnapshot(c.host, c.port, this.deviceId, snapshot);
          if (!res.ok) throw new Error(res.message || res.error || '推送失败');
          this.advanceWatermarksFromSnapshot(c.deviceId, snapshot);
          c.lastSyncAt = Date.now();
          this.store.syncLog.update((d) => { d.lastPush = Date.now(); d.lastPeer = c.deviceName || `${c.host}:${c.port}`; });
          this.log(`增量已推送 ${c.deviceName}: 书签 ${countOf(snapshot.spaces, 'bookmarks')} 历史 ${countOf(snapshot.spaces, 'history')} 密码 ${countOf(snapshot.spaces, 'passwords')} 脚本 ${snapshot.scripts.length}`);
        } catch (e) {
          c.connected = false;
          c.lastError = e.message;
          c.nextProbeAt = Date.now() + PROBE_BACKOFF_BASE_MS;
          this.log(`增量推送失败（${c.deviceName}）：${e.message}`);
        }
      }
    } finally {
      this._flushBusy = false;
    }
    this.emit();
  }

  /** 该对端已确认收到到哪儿了 → buildSnapshot 的 since 参数 */
  sinceFor(deviceId) {
    const since = {};
    for (const space of [SPACE_MAIN, SPACE_PRIVATE]) {
      for (const kind of ['bookmarks', 'history', 'passwords']) {
        since[`${space}:${kind}`] = this.peerStore.watermark(deviceId, space, kind);
      }
    }
    since.scripts = this.peerStore.watermark(deviceId, 'GLOBAL', 'scripts');
    return since;
  }

  /** 推送成功后把水位推进到本次快照里各类别的最大时间戳 */
  advanceWatermarksFromSnapshot(deviceId, snapshot) {
    for (const space of Object.keys(snapshot.spaces || {})) {
      for (const kind of ['bookmarks', 'history', 'passwords']) {
        const list = snapshot.spaces[space][kind] || [];
        const field = KIND_FIELD[kind];
        let max = 0;
        for (const item of list) max = Math.max(max, Number(item[field]) || 0);
        if (max > 0) this.peerStore.setWatermark(deviceId, space, kind, max);
      }
    }
    let maxScript = 0;
    for (const s of snapshot.scripts || []) maxScript = Math.max(maxScript, Number(s.updatedAt) || 0);
    if (maxScript > 0) this.peerStore.setWatermark(deviceId, 'GLOBAL', 'scripts', maxScript);
  }

  buildLocalSnapshot(since) {
    return buildSnapshot(this.store, {
      deviceId: this.deviceId,
      deviceName: this.deviceName(),
      spaces: this.enabledSpaces(),
      since: since || null,
    });
  }

  /** 远端数据落地（被动接收推送 / 主动拉取共用）：LWW 合并 + 密码落盘 */
  applyRemote({ fromDeviceId, snapshot }) {
    if (!snapshot || fromDeviceId === this.deviceId) return null;
    const existing = this.peerStore.get(fromDeviceId);
    if (existing && existing.ignored) {
      // 被忽略的设备：一个字节都不进本地
      this.log(`丢弃已忽略设备的数据（${fromDeviceId}）`);
      return null;
    }
    if (!existing) {
      // 对端主动找上门：自动记住（自动信任模型）
      this.peerStore.upsert({ deviceId: fromDeviceId, deviceName: snapshot.deviceName || '未知设备' });
    }
    // 对端刚把这些数据发给我们 = 对端已有这些数据 → 推进推送水位，免得我们又原样推回去（乒乓）
    this.advanceWatermarksFromSnapshot(fromDeviceId, snapshot);
    const stats = applySnapshot(this.store, snapshot, { spaces: this.enabledSpaces(), secureStore: this.secureStore });
    // 密码库不在 JsonStore 的落盘链路里（SecureStore 单独加密写），同步来的条目必须当场落盘，
    // 否则界面显示「密码 +N」而重启就没了。两个空间各自 flush。
    if (this.secureStore) {
      for (const space of stats.passwordSpaces) {
        try {
          this.secureStore.save(this.store.listPasswords(space), space);
        } catch (e) {
          // 内存里已经有了，落盘失败只影响下次开机 —— 报出来但不能把整次同步判死
          reportError('vault-flush', e);
          stats.vaultFlushFailed = true;
        }
      }
    }
    this.lastStats = stats;
    const spaceSummary = stats.appliedSpaces.map((s) => SPACE_LABELS[s] || s).join('、');
    this.log(`合并完成（${spaceSummary || '无空间'}）：书签+${stats.bookmarks} 历史+${stats.history} 密码+${stats.passwords} 脚本+${stats.scripts}`);
    this.emit();
    return stats;
  }
}

function countOf(spaces, kind) {
  let n = 0;
  for (const space of Object.keys(spaces || {})) n += (spaces[space][kind] || []).length;
  return n;
}

function snapshotIsEmpty(snapshot) {
  return countOf(snapshot.spaces, 'bookmarks') === 0
    && countOf(snapshot.spaces, 'history') === 0
    && countOf(snapshot.spaces, 'passwords') === 0
    && (snapshot.scripts || []).length === 0;
}

module.exports = { SyncController, DEFAULT_PORT };
