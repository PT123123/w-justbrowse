'use strict';
/**
 * 同步服务端 — core/sync/SyncServer.kt 的等价实现（Node http）。
 *
 * 端点（与 Android Ktor 版一致）：
 * - GET  /snapshot  → { ok, snapshot }
 * - POST /pairing   → 校验配对码 → { ok, message }（错码 403）
 * - POST /push      ← SyncSnapshot → { ok }
 * - GET  /health    → 200
 */

const http = require('http');
const crypto = require('crypto');

class SyncServer {
  /**
   * @param opts { port, getSnapshot(), onRemoteSnapshot(snapshot), log() }
   */
  constructor({ port, getSnapshot, onRemoteSnapshot, log = () => {} }) {
    this.port = port;
    this.getSnapshot = getSnapshot;
    this.onRemoteSnapshot = onRemoteSnapshot;
    this.log = log;
    this.pairingCode = String(100000 + crypto.randomInt(900000));
    this.server = null;
    this.actualPort = 0;
  }

  start() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.route(req, res));
      server.on('error', (e) => reject(e));
      server.listen(this.port, '0.0.0.0', () => {
        this.actualPort = server.address().port;
        this.server = server;
        this.log(`同步服务已启动，端口 ${this.actualPort}`);
        resolve(this.actualPort);
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
      this.server = null;
      this.log('同步服务已停止');
    });
  }

  json(res, code, body) {
    const data = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(data);
  }

  readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 64 * 1024 * 1024) { reject(new Error('payload too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  async route(req, res) {
    const url = (req.url || '/').split('?')[0];
    try {
      if (req.method === 'GET' && url === '/health') {
        return this.json(res, 200, { status: 'ok', app: 'justbrowse' });
      }

      if (req.method === 'GET' && url === '/snapshot') {
        const snapshot = this.getSnapshot();
        return this.json(res, 200, { ok: true, snapshot });
      }

      if (req.method === 'POST' && url === '/pairing') {
        const body = JSON.parse(await this.readBody(req));
        this.log(`配对请求来自 ${body.deviceName || body.deviceId || 'unknown'}`);
        if (String(body.pairingCode) === this.pairingCode) {
          return this.json(res, 200, { ok: true, message: 'Paired' });
        }
        return this.json(res, 403, { ok: false, message: 'Invalid pairing code' });
      }

      if (req.method === 'POST' && url === '/push') {
        const snapshot = JSON.parse(await this.readBody(req));
        if (!snapshot || typeof snapshot !== 'object' || !('deviceName' in snapshot)) {
          return this.json(res, 400, { ok: false, message: 'bad snapshot' });
        }
        this.log(`收到推送：${snapshot.deviceName}（书签 ${snapshot.bookmarks?.length || 0}，历史 ${snapshot.history?.length || 0}）`);
        this.onRemoteSnapshot(snapshot);
        return this.json(res, 200, { ok: true });
      }

      this.json(res, 404, { ok: false, message: 'not found' });
    } catch (e) {
      this.json(res, 400, { ok: false, message: e.message });
    }
  }
}

module.exports = { SyncServer };
