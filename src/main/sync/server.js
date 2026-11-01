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
const { reportError } = require('../diag');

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
        this.log(`同步服务已启动，端口 ${this.actualPort}`);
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

  async route(req, res) {
    const url = (req.url || '/').split('?')[0];
    // 兜底交给 createServer 的 .catch（回 500），这里只管把每步的失败说清楚
    if (req.method === 'GET' && url === '/health') {
      return this.respond(res, 200, { status: 'ok', app: 'justbrowse' });
    }

    if (req.method === 'GET' && url === '/snapshot') {
      // 本地数据读不出来（坏文件/内存不够）时也要给对端一个明确答复，而不是把请求吊住
      let snapshot;
      try {
        snapshot = this.getSnapshot();
      } catch (e) {
        reportError('sync-snapshot', e);
        return this.respond(res, 500, { ok: false, message: `本机快照构建失败：${e.message}` });
      }
      return this.respond(res, 200, { ok: true, snapshot });
    }

    if (req.method === 'POST' && url === '/pairing') {
      let body;
      try {
        body = parseJson(await this.readBody(req));
      } catch (e) {
        return this.respond(res, 400, { ok: false, message: e.message });
      }
      this.log(`配对请求来自 ${body.deviceName || body.deviceId || 'unknown'}`);
      if (String(body.pairingCode) === this.pairingCode) {
        return this.respond(res, 200, { ok: true, message: 'Paired' });
      }
      return this.respond(res, 403, { ok: false, message: 'Invalid pairing code' });
    }

    if (req.method === 'POST' && url === '/push') {
      let snapshot;
      try {
        snapshot = parseJson(await this.readBody(req));
      } catch (e) {
        return this.respond(res, 400, { ok: false, message: e.message });
      }
      if (!snapshot || typeof snapshot !== 'object' || !('deviceName' in snapshot)) {
        return this.respond(res, 400, { ok: false, message: 'bad snapshot' });
      }
      this.log(`收到推送：${snapshot.deviceName}（书签 ${countOf(snapshot.bookmarks)}，历史 ${countOf(snapshot.history)}）`);
      // 合并失败是本地的问题，不能让对端误以为「推成功了」，也不能报成「你的数据不对」
      try {
        this.onRemoteSnapshot(snapshot);
      } catch (e) {
        reportError('sync-apply-push', e);
        this.log(`推送合并失败：${e.message}`);
        return this.respond(res, 500, { ok: false, message: `本机合并失败：${e.message}` });
      }
      return this.respond(res, 200, { ok: true });
    }

    this.respond(res, 404, { ok: false, message: 'not found' });
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    const err = new Error('请求体不是合法 JSON');
    err.code = 'BAD_JSON';
    throw err;
  }
}

/** 日志里对畸形字段（字符串/对象）也要给个能看的数，别为了打日志抛异常 */
function countOf(list) {
  return Array.isArray(list) ? list.length : 0;
}

module.exports = { SyncServer };
