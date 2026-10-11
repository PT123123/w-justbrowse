'use strict';
/**
 * 同步客户端 — core/sync/SyncClient.kt 等价实现（fetch + 10s 超时）。
 * kotlinx.serialization 客户端 ignoreUnknownKeys=true，PC 侧多发字段安全。
 */

const TIMEOUT = 10000;

async function request(method, url, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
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

module.exports = {
  async healthCheck(host, port) {
    try {
      const r = await request('GET', `http://${host}:${port}/health`);
      return r.status === 200;
    } catch (_) {
      return false;
    }
  },

  /** 配对请求 → { ok, message } */
  async pair(host, port, { deviceId, deviceName, pairingCode }) {
    try {
      const r = await request('POST', `http://${host}:${port}/pairing`, { deviceId, deviceName, pairingCode });
      return r.json || { ok: false, message: `HTTP ${r.status}` };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  },

  /** 拉取远端快照 → SyncSnapshot | null */
  async pullSnapshot(host, port) {
    try {
      const r = await request('GET', `http://${host}:${port}/snapshot`);
      if (r.status === 200 && r.json?.ok) return r.json.snapshot;
      return null;
    } catch (_) {
      return null;
    }
  },

  /** 推送本地快照 */
  async pushSnapshot(host, port, snapshot) {
    try {
      const r = await request('POST', `http://${host}:${port}/push`, snapshot);
      return r.status === 200;
    } catch (_) {
      return false;
    }
  },
};
