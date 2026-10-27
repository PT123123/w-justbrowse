'use strict';
/**
 * 同步控制器 — core/sync/SyncController.kt + SyncViewModel.kt 的等价编排。
 *
 * 状态机与 Android SyncState 对齐：
 * Idle / StartingServer / ServerRunning(port) / Discovering / PeerFound / Connecting / Connected / Syncing / Error
 *
 * 数据流：
 * - PC 作为发送端：SyncServer 暴露 /snapshot /pairing /push；远端 push 自动 LWW 合并入本地
 * - PC 作为接收端：mDNS 发现或手输 IP → 配对码校验 → 拉取并合并 / 推送本地
 * - 密码：仅在双方配置相同口令时以加密 vault 传输（vault.js，与 Android 兼容）
 */

const os = require('os');
const { SyncServer } = require('./server');
const client = require('./client');
const { Discovery } = require('./discovery');
const { buildSnapshot, applySnapshot } = require('./snapshot');
const { SPACE_MAIN } = require('../store');

const DEFAULT_PORT = 8765;

class SyncController {
  constructor({ store, deviceId, mainWindow, secureStore = null }) {
    this.store = store;
    this.deviceId = deviceId;
    this.secureStore = secureStore;
    this.mainWindow = mainWindow || null;
    this.discovery = new Discovery({
      log: (m) => console.log('[discovery]', m),
    });
    this.discovery.onPeersChanged = (peers) => {
      this.emit({ ...this.state, peers });
    };

    this.server = null;
    this.peer = null;              // { host, port, name }
    this.vault = { include: false, passphrase: null };
    this._state = { phase: 'Idle' };
  }

  get state() {
    return { ...this._state, peers: this.discovery.listPeers() };
  }

  setMainWindow(win) {
    this.mainWindow = win;
  }

  emit(state) {
    this._state = state;
    try {
      this.mainWindow?.webContents?.send('sync:state', state);
    } catch (_) { /* window closing */ }
  }

  log(msg) {
    console.log('[sync]', msg);
  }

  /** ===== 发送端 ===== */

  async startServer(port = DEFAULT_PORT) {
    if (this.server) return;
    this.emit({ phase: 'StartingServer' });
    // 端口被占时向上顺延，mDNS 会广播实际端口
    for (let p = port; p < port + 10; p++) {
      const server = new SyncServer({
        port: p,
        getSnapshot: () => this.buildLocalSnapshot(true),
        onRemoteSnapshot: (snapshot) => this.applyRemote(snapshot),
        log: (m) => this.log(m),
      });
      try {
        const actualPort = await server.start();
        this.server = server;
        this.discovery.publish(actualPort);
        this.emit({ phase: 'ServerRunning', port: actualPort, pairingCode: server.pairingCode });
        return;
      } catch (e) {
        this.log(`端口 ${p} 不可用：${e.message}`);
      }
    }
    this.emit({ phase: 'Error', error: `端口 ${port}-${port + 9} 均被占用` });
  }

  async stopServer() {
    await this.discovery.unpublish();
    await this.server?.stop();
    this.server = null;
    this.emit({ phase: 'Idle' });
  }

  /** ===== 接收端 ===== */

  startDiscovery() {
    this.discovery.startBrowse();
    this.emit({ phase: 'Discovering' });
  }

  stopDiscovery() {
    this.discovery.stopBrowse();
    if (this._state.phase === 'Discovering') this.emit({ phase: 'Idle' });
  }

  /** 连接指定 peer（mDNS 发现的或手输 IP），配对码校验 */
  async connect(host, port, pairingCode) {
    this.emit({ phase: 'Connecting' });
    const alive = await client.healthCheck(host, port);
    if (!alive) {
      this.emit({ phase: 'Error', error: `无法连接 ${host}:${port}（检查同一网络/防火墙）` });
      return;
    }
    const resp = await client.pair(host, port, {
      deviceId: this.deviceId,
      deviceName: this.deviceName(),
      pairingCode,
    });
    if (!resp.ok) {
      this.emit({ phase: 'Error', error: `配对失败：${resp.message || '配对码不正确'}` });
      return;
    }
    this.peer = { host, port, name: `${host}:${port}` };
    this.emit({ phase: 'Connected' });
  }

  selectPeer({ host, port, name }) {
    this.peer = { host, port, name: name || `${host}:${port}` };
  }

  /** 拉取远端快照并 LWW 合并入本地 */
  async pullAndMerge() {
    if (!this.peer) return;
    this.emit({ phase: 'Syncing', direction: 'pull' });
    const snapshot = await client.pullSnapshot(this.peer.host, this.peer.port);
    if (!snapshot) {
      this.emit({ phase: 'Error', error: '拉取失败：远端无响应或未启动服务' });
      return;
    }
    const stats = this.applyRemote(snapshot);
    this.store.syncLog.update((d) => {
      d.lastPull = Date.now();
      d.lastPeer = this.peer.name;
    });
    this.log(`拉取完成：书签+${stats.bookmarks} 历史+${stats.history} 脚本+${stats.scripts} 密码+${stats.passwords}`);
    this.emit({ phase: 'Connected', lastStats: stats });
  }

  /** 推送本地快照到远端（远端自行 LWW 合并） */
  async push() {
    if (!this.peer) return;
    this.emit({ phase: 'Syncing', direction: 'push' });
    const snapshot = this.buildLocalSnapshot(false);
    const ok = await client.pushSnapshot(this.peer.host, this.peer.port, snapshot);
    if (!ok) {
      this.emit({ phase: 'Error', error: '推送失败：远端无响应或未启动服务' });
      return;
    }
    this.store.syncLog.update((d) => {
      d.lastPush = Date.now();
      d.lastPeer = this.peer.name;
    });
    this.log(`推送完成：书签 ${snapshot.bookmarks.length} 历史 ${snapshot.history.length} 脚本 ${snapshot.scripts.length}`);
    this.emit({ phase: 'Connected' });
  }

  /** ===== 密码 vault 配置（内存持有，不持久化） ===== */

  configureVault(include, passphrase) {
    this.vault = { include, passphrase: include && passphrase ? String(passphrase) : null };
  }

  /** ===== 内部 ===== */

  deviceName() {
    return `${os.hostname().split('.')[0]}（PC）`;
  }

  buildLocalSnapshot(includeVaultInServer) {
    return buildSnapshot(this.store, {
      deviceId: this.deviceId,
      deviceName: this.deviceName(),
      includeVault: this.vault.include,
      passphrase: this.vault.passphrase,
      // 发送端快照是否带 vault 由口令开关决定；服务端被拉取时同理
      ...(includeVaultInServer ? {} : {}),
    });
  }

  /** 远端快照 → LWW 合并入本地（push 被动接收 / pull 主动拉取共用） */
  applyRemote(snapshot) {
    const stats = applySnapshot(this.store, snapshot, { passphrase: this.vault.passphrase });
    // 密码库不在 JsonStore 的落盘链路里（SecureStore 单独加密写），同步来的条目必须当场落盘，
    // 否则界面显示「密码 +N」而重启就没了。
    if (stats.passwords && this.secureStore) {
      this.secureStore.save(this.store.listPasswords(SPACE_MAIN), SPACE_MAIN);
    }
    return stats;
  }

  async dispose() {
    await this.discovery.destroy();
    await this.server?.stop();
    this.server = null;
  }
}

module.exports = { SyncController, DEFAULT_PORT };
