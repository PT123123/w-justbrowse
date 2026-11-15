'use strict';
/**
 * 主密钥 + 独立空间落盘加密。
 *
 * 主密钥由 `dpapi.js` 从「当前 Windows 登录」里取（DPAPI + 应用熵），本机明文密钥不落盘。
 * 每个私密文件再用 HKDF 派生一把自己的子密钥：这样动一个文件不会影响另一个的可读性。
 * 只有独立空间的文件走密文；主空间保持明文 —— 同步协议要能直接读那份快照（协议里也没有空间字段）。
 *
 * 换了 Windows 账户（或 DPAPI 主密钥被清）→ 主密钥解不开 → 私密库读不出来也**绝不覆盖**，
 * 界面上如实报「这份数据是用另一个 Windows 账户加密的」。
 */

const crypto = require('crypto');
const dpapi = require('./dpapi');

const HKDF_SALT = 'JustBrowse/private-store/v1';
/** 文件里认这个标记判「已加密」；改了它等于换了文件格式 */
const ENCRYPTED_TAG = '1';

function deriveKey(key, info) {
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.from(HKDF_SALT), Buffer.from(info), 32));
}

/** AES-256-GCM 信封：{jbx, iv, tag, data} 全 base64，附带防篡改 */
function makeCipher(key, info) {
  const k = deriveKey(key, info);
  return {
    encrypt(json) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', k, iv);
      const body = Buffer.concat([c.update(Buffer.from(json, 'utf8')), c.final()]);
      return JSON.stringify({
        jbx: ENCRYPTED_TAG,
        iv: iv.toString('base64'),
        tag: c.getAuthTag().toString('base64'),
        data: body.toString('base64'),
      }, null, 1);
    },
    open(env) {
      const iv = Buffer.from(env.iv, 'base64');
      const tag = Buffer.from(env.tag, 'base64');
      const body = Buffer.from(env.data, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', k, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(body), d.final()]).toString('utf8');
    },
  };
}

function isEnvelope(raw) {
  return !!raw && typeof raw === 'object' && raw.jbx === ENCRYPTED_TAG;
}

async function createKeyRing(dir) {
  const r = await dpapi.loadOrCreateKey(dir);
  const ciphers = new Map();
  return {
    key: r.key,
    source: r.source,
    error: r.error || null,
    usable: !!r.key,
    /** 主空间或主密钥不可用时返回 null（= 明文读写） */
    cipher(space, name) {
      if (space !== 'PRIVATE' || !r.key) return null;
      const id = `${space}:${name}`;
      if (!ciphers.has(id)) ciphers.set(id, makeCipher(r.key, `JustBrowse/private/${name}`));
      return ciphers.get(id);
    },
    /** 任意私密文件的信封（如同步配对表）；主密钥不可用时返回 null，调用方自己决定降级行为 */
    fileCipher(name) {
      if (!r.key) return null;
      const id = `file:${name}`;
      if (!ciphers.has(id)) ciphers.set(id, makeCipher(r.key, `JustBrowse/file/${name}`));
      return ciphers.get(id);
    },
  };
}

module.exports = { createKeyRing, makeCipher, isEnvelope, ENCRYPTED_TAG };
