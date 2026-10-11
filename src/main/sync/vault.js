'use strict';
/**
 * 密码 vault 加解密 — core/sync/VaultCipher.kt 的 1:1 兼容实现。
 *
 * 格式：口令 --PBKDF2-HmacSHA256(随机16B salt, 150000次, 256bit)-->
 *       --AES-256-GCM(随机12B IV, 128bit tag)--> 密文(Base64 标准无换行)
 * 明文为 PasswordSync 列表的 JSON 字节；Java GCM doFinal 输出 密文||tag 拼接，
 * Node 侧加密同样把 authTag 追加在密文尾部，两端密文格式一致、可互解。
 */

const crypto = require('crypto');

const FORMAT_VERSION = 1;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const KEY_BITS = 256;
const TAG_BITS = 128;
const KDF_ITERATIONS = 150000;

function deriveKey(passphrase, salt, iterations) {
  return crypto.pbkdf2Sync(String(passphrase), salt, iterations, KEY_BITS / 8, 'sha256');
}

/** 加密密码列表为 VaultBlob（每次重新随机 salt/IV） */
function encrypt(entries, passphrase, senderDeviceName) {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const key = deriveKey(passphrase, salt, KDF_ITERATIONS);

  const plain = Buffer.from(JSON.stringify(entries), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const cipherBytes = Buffer.concat([body, cipher.getAuthTag()]);

  return {
    formatVersion: FORMAT_VERSION,
    kdfSalt: salt.toString('base64'),
    kdfIterations: KDF_ITERATIONS,
    iv: iv.toString('base64'),
    ciphertext: cipherBytes.toString('base64'),
    itemCount: entries.length,
    senderDeviceName,
  };
}

/** 解密 VaultBlob；口令错误/数据损坏抛 Error */
function decrypt(blob, passphrase) {
  const salt = Buffer.from(blob.kdfSalt, 'base64');
  const iv = Buffer.from(blob.iv, 'base64');
  const cipherBytes = Buffer.from(blob.ciphertext, 'base64');
  const key = deriveKey(passphrase, salt, blob.kdfIterations || KDF_ITERATIONS);

  const tag = cipherBytes.subarray(cipherBytes.length - TAG_BITS / 8);
  const body = cipherBytes.subarray(0, cipherBytes.length - TAG_BITS / 8);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(body), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

/** 生成 8 位随机口令（大小写字母 + 数字，无易混淆字符）— 与 Android 同字母表 */
function generatePassphrase(length = 8) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

module.exports = { encrypt, decrypt, generatePassphrase };
