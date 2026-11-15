'use strict';
/**
 * 同步传输加密 — 协议 v2。与 Android core/sync/SyncCrypto.kt 逐字节对齐。
 *
 * 设计定位（用户拍板）：**防明文传输的混淆级加密**，不是严格保密——
 * 密钥由两端 App 内嵌的同一个常量 seed 派生（拿到源码即可解），不需要配对码，
 * 设备发现彼此即自动同步。信封格式与严格加密版完全一致：
 *
 *   key  = SHA-256(内嵌常量 seed)                      —— 32B，两端一致
 *   信封 = { v:2, from: deviceId, ts: epochMs, iv: b64(12B), data: b64(密文||tag) }
 *   AAD  = UTF-8(`${from}|${ts}`) —— 把发送者与时间戳绑进认证，防跨设备/跨时段重放
 *
 * 这层保证的是：局域网抓包看不到明文（书签/历史/密码不裸奔）、数据被篡改会被 GCM 挡下。
 * 不要把它当秘密通道用——同款 App 之外的人拿到 seed 就能解。
 */

const crypto = require('crypto');

const PROTOCOL_VERSION = 2;
const IV_LEN = 12;
const TAG_LEN = 16;
/** 时间戳容差：超出视为重放，拒收 */
const TS_SKEW_MS = 10 * 60 * 1000;

/** 内嵌密钥种子：两端必须逐字节一致。改它 = 换了一套混淆，新旧版本互不通 */
const KEY_SEED = 'JustBrowse LAN sync v2 / obfuscation key / 防明文混淆级，非严格保密';

let _sharedKey = null;

/** 内置共享密钥（32B）。混淆级：两端 App 自带，无需任何用户交互 */
function sharedKey() {
  if (!_sharedKey) {
    _sharedKey = crypto.createHash('sha256').update(KEY_SEED, 'utf8').digest();
  }
  return _sharedKey;
}

function aad(from, ts) {
  return Buffer.from(`${from}|${ts}`, 'utf8');
}

/** 明文对象 → 信封。from: 本机 deviceId。 */
function seal(from, payload) {
  const ts = Date.now();
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', sharedKey(), iv);
  cipher.setAAD(aad(from, ts));
  // Node 的 GCM final() 不输出 tag，要显式 getAuthTag() 追加成「密文||tag」（Java doFinal 的格式）
  const body = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final(), cipher.getAuthTag()]);
  return {
    v: PROTOCOL_VERSION,
    from,
    ts,
    iv: iv.toString('base64'),
    data: body.toString('base64'),
  };
}

/** 信封 → 明文对象。密钥不对/被篡改抛异常；调用方必须接住并回 403。 */
function open(envelope) {
  if (!envelope || typeof envelope !== 'object' || envelope.v !== PROTOCOL_VERSION) {
    throw new Error('不是 v2 信封');
  }
  const iv = Buffer.from(String(envelope.iv || ''), 'base64');
  const data = Buffer.from(String(envelope.data || ''), 'base64');
  if (iv.length !== IV_LEN || data.length < TAG_LEN) throw new Error('信封字段损坏');
  // data = 密文||tag（Java GCM doFinal 的拼接格式，与 Android 端对齐）；Node 要把 tag 拆出来喂 setAuthTag
  const body = data.subarray(0, data.length - TAG_LEN);
  const tag = data.subarray(data.length - TAG_LEN);
  const decipher = crypto.createDecipheriv('aes-256-gcm', sharedKey(), iv);
  decipher.setAAD(aad(String(envelope.from), envelope.ts));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(body), decipher.final()]);
  const payload = JSON.parse(plain.toString('utf8'));
  if (!payload || typeof payload !== 'object') throw new Error('信封明文不是对象');
  return payload;
}

/** 防重放：时间戳漂移超过容差即拒收 */
function isFresh(ts, skewMs = TS_SKEW_MS) {
  const n = Number(ts);
  return Number.isFinite(n) && Math.abs(Date.now() - n) <= skewMs;
}

module.exports = {
  PROTOCOL_VERSION, TS_SKEW_MS, IV_LEN, TAG_LEN, KEY_SEED,
  sharedKey, seal, open, isFresh,
};
