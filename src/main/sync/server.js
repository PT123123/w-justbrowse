'use strict';
/**
 * 同步服务端 — 协议 v2（信封加密，混淆级：密钥内嵌两端 App，无配对流程）。
 *
 * 端点：
 * - GET  /health    → 明文 {app, protocolVersion:2, deviceId, deviceName}（识别/版本探测，无用户数据）
 * - POST /snapshot  → 信封{} → 信封{ok, snapshot}
 * - POST /delta     → 信封{snapshot} → 信封{ok}（增量/全量推送，LWW 幂等合并）
 * - v1 旧端点（GET /snapshot、POST /push 明文）→ 426，提示两端升级
 *
 * 所有请求与响应都是信封：用内置共享密钥解请求、封响应；解不开/时间戳过期一律拒绝。
 * 没有 /pairing：设备发现彼此即自动同步，「忽略某台设备」由控制器在应用层把关。
 */

const http = require('http');
const { reportError } = require('../diag');
const crypto = require('./crypto');

class SyncServer {
  /**
   * @param opts { port, deviceId, deviceName, getSnapshot(), onDelta({fromDeviceId, snapshot}), log() }
   */
  constructor({ port, deviceId, deviceName, getSnapshot, onDelta, log = () => {} }) {
    this.port = port;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.getSnapshot = getSnapshot;
    this.onDelta = onDelta || (() => {});
    this.log = log;
    this.server = null;
    this.actualPort = 0;
  }

  start() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        // route 是 async：漏到这里的 rejection 没人接就是主进程未捕获异常，
        // 而对面只看到一个永远不结束的请求
        this.route(req, res).catch((e) => {
          reportError('sync-route', e);
          this.respond(res, 500, { ok: false, message: e.message });
        });
      });
      // 局域网里任何一句畸形请求（扫描器、半开的 socket）默认会走 socket 的 error 事件，
      // 而这里的 'error' 监听是 start() 的 reject —— 服务已经跑起来了，只能静默断开
      server.on('clientError', (err, socket) => {
        this.log(`丢弃畸形请求：${err && err.message}`);
        socket.destroy();
      });
      server.on('error', (e) => reject(e));
      server.listen(this.port, '0.0.0.0', () => {
        this.actualPort = server.address().port;
        this.server = server;
        this.log(`同步服务已启动（协议 v2），端口 ${this.actualPort}`);
        resolve(this.actualPort);
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      const server = this.server;
      this.server = null;
      // close() 在有挂起监听/异常时同步抛；resolve 只能有一次，否则退出流程等不到
      try {
        server.close(() => resolve());
        server.closeAllConnections?.();
      } catch (e) {
        reportError('sync-server-stop', e);
        resolve();
      }
      this.log('同步服务已停止');
    });
  }

  /**
   * 唯一出口：对端随时可能断链，写一个已经结束的响应对局域网来说很正常，
   * 但对主进程是异常。任何一次响应都不许把异常传回调用方。
   */
  respond(res, code, body) {
    try {
      if (res.writableEnded || res.destroyed) return;
      if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    } catch (e) {
      this.log(`响应写失败（对端已断开）：${e && e.message}`);
    }
  }

  /** 用内置共享密钥封一个响应信封 */
  respondSealed(res, payload) {
    try {
      if (res.writableEnded || res.destroyed) return;
      const envelope = crypto.seal(this.deviceId, payload);
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(envelope));
    } catch (e) {
      this.log(`响应封包失败（对端已断开）：${e && e.message}`);
    }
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
      // 半开的连接：body 永远收不完，不接 aborted 就是一条吊死的 Promise
      req.on('aborted', () => reject(new Error('连接中断')));
    });
  }

  /** 解开请求信封：返回 payload，失败返回 { error: status, message } */
  unsealRequest(envelope) {
    const from = envelope && typeof envelope === 'object' ? String(envelope.from || '') : '';
    if (!from) return { error: 400, message: '信封缺少 from' };
    if (!crypto.isFresh(envelope.ts)) return { error: 401, message: '信封时间戳过期（检查两端系统时钟）' };
    try {
      return { from, payload: crypto.open(envelope) };
    } catch (e) {
      return { error: 403, message: `信封解密失败：${e.message}` };
    }
  }

  async route(req, res) {
    const url = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && url === '/health') {
      return this.respond(res, 200, {
        app: 'justbrowse',
        protocolVersion: crypto.PROTOCOL_VERSION,
        deviceId: this.deviceId,
        deviceName: this.deviceName,
      });
    }

    // v1 旧端点：明文快照拉取/推送。协议 v2 已无明文通道，明说「要升级」而不是静默 404
    if ((req.method === 'GET' && url === '/snapshot') || (req.method === 'POST' && url === '/push')) {
      return this.respond(res, 426, {
        ok: false,
        error: 'version',
        message: '对端是旧版（协议 v1 明文通道已停用），请两端都升级 JustBrowse',
      });
    }

    if (req.method === 'POST' && url === '/snapshot') {
      let body;
      try {
        body = JSON.parse(await this.readBody(req));
      } catch (e) {
        return this.respond(res, 400, { ok: false, message: e.message });
      }
      const un = this.unsealRequest(body);
      if (un.error) return this.respond(res, un.error, { ok: false, error: 'envelope', message: un.message });
      let snapshot;
      try {
        snapshot = this.getSnapshot();
      } catch (e) {
        reportError('sync-snapshot', e);
        return this.respond(res, 500, { ok: false, message: `本机快照构建失败：${e.message}` });
      }
      return this.respondSealed(res, { ok: true, snapshot });
    }

    if (req.method === 'POST' && url === '/delta') {
      let body;
      try {
        body = JSON.parse(await this.readBody(req));
      } catch (e) {
        return this.respond(res, 400, { ok: false, message: e.message });
      }
      const un = this.unsealRequest(body);
      if (un.error) return this.respond(res, un.error, { ok: false, error: 'envelope', message: un.message });
      const snapshot = un.payload && un.payload.snapshot;
      if (!snapshot || typeof snapshot !== 'object' || !('deviceName' in snapshot)) {
        return this.respond(res, 400, { ok: false, message: 'bad snapshot' });
      }
      // 合并失败是本地的问题，不能让对端误以为「推成功了」，也不能报成「你的数据不对」
      try {
        this.onDelta({ fromDeviceId: un.from, snapshot });
      } catch (e) {
        reportError('sync-apply-push', e);
        this.log(`推送合并失败：${e.message}`);
        return this.respond(res, 500, { ok: false, message: `本机合并失败：${e.message}` });
      }
      return this.respondSealed(res, { ok: true });
    }

    this.respond(res, 404, { ok: false, message: 'not found' });
  }
}

module.exports = { SyncServer };
