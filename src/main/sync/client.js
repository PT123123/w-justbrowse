'use strict';
/**
 * 同步客户端 — 协议 v2（信封加密，混淆级：密钥内嵌两端 App）。
 * Android 端 kotlinx.serialization ignoreUnknownKeys=true，PC 侧多发字段安全。
 *
 * 所有数据请求都是「信封进、信封出」：请求体 = seal(from, payload)，
 * 响应体 = open(envelope) 解出（密钥两端内建，无需协商）。
 */

const TIMEOUT = 10000;
const SNAPSHOT_TIMEOUT = 20000;
const crypto = require('./crypto');

async function request(method, url, body, timeoutMs = TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      signal: controller.signal,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* ignore */ }
    return { status: res.status, ok: res.ok, json };
  } finally {
    clearTimeout(timer);
  }
}

/** 解响应信封；失败抛异常（调用方按失败处理） */
function openEnvelope(json) {
  if (!json || json.v !== crypto.PROTOCOL_VERSION) throw new Error('响应不是 v2 信封');
  return crypto.open(json);
}

module.exports = {
  TIMEOUT,

  /** 健康检查 → {app, protocolVersion, deviceId, deviceName} | null */
  async health(host, port) {
    try {
      const r = await request('GET', `http://${host}:${port}/health`);
      if (r.status === 200 && r.json && r.json.app === 'justbrowse') return r.json;
      return null;
    } catch (_) {
      return null;
    }
  },

  /** 兼容旧名：只探活 */
  async healthCheck(host, port) {
    return (await this.health(host, port)) !== null;
  },

  /**
   * 拉取对端快照（信封）。成功 → { snapshot }，失败 → { error, message }。
   * 注意：/snapshot 用 POST（信封要有请求体），与 v1 的 GET 不同。
   */
  async pullSnapshot(host, port, from) {
    try {
      const envelope = crypto.seal(from, {});
      const r = await request('POST', `http://${host}:${port}/snapshot`, envelope, SNAPSHOT_TIMEOUT);
      if (r.status !== 200 || !r.json) {
        return { error: r.status === 426 ? 'version' : 'http', message: r.json?.message || `HTTP ${r.status}` };
      }
      const payload = openEnvelope(r.json);
      if (!payload.ok || !payload.snapshot) return { error: 'bad', message: '响应缺少快照' };
      return { snapshot: payload.snapshot };
    } catch (e) {
      return { error: 'transport', message: e.message };
    }
  },

  /** 推送快照（增量或全量，对端 LWW 幂等合并）→ { ok } | { error, message } */
  async pushSnapshot(host, port, from, snapshot) {
    try {
      const envelope = crypto.seal(from, { snapshot });
      const r = await request('POST', `http://${host}:${port}/delta`, envelope, SNAPSHOT_TIMEOUT);
      if (r.status !== 200 || !r.json) {
        return { error: r.status === 426 ? 'version' : 'http', message: r.json?.message || `HTTP ${r.status}` };
      }
      const payload = openEnvelope(r.json);
      if (!payload.ok) return { error: 'bad', message: '对端拒收' };
      return { ok: true };
    } catch (e) {
      return { error: 'transport', message: e.message };
    }
  },
};
