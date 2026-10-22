'use strict';
/**
 * 密码库落盘加密：整机密钥文件（随机 32B，仅当前用户目录可读）+ AES-256-GCM。
 *
 * 与 Android 端对照：Android 用 Keystore 加密单条密码（PasswordCrypto），
 * PC 端无 Keystore，用机器密钥文件加密整个密码库文件；同步传输层统一走
 * 口令派生的 vault（见 sync/vault.js），与 Android VaultCipher 完全兼容。
 *
 * 空间隔离：主空间 passwords.bin、独立空间 passwords-private.bin，共用机器密钥。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEY_FILE = 'secret.key';
const PASSWORD_FILE = { MAIN: 'passwords.bin', PRIVATE: 'passwords-private.bin' };

function loadOrCreateKey(dir) {
  const file = path.join(dir, KEY_FILE);
  try {
    const key = fs.readFileSync(file);
    if (key.length === 32) return key;
  } catch (_) { /* first run */ }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key, { mode: 0o600 });
  return key;
}

class SecureStore {
  constructor(dir) {
    this.dir = dir;
    this.key = loadOrCreateKey(dir);
  }

  fileFor(space) {
    return path.join(this.dir, space === 'PRIVATE' ? PASSWORD_FILE.PRIVATE : PASSWORD_FILE.MAIN);
  }

  load(space) {
    const file = this.fileFor(space);
    try {
      if (!fs.existsSync(file)) return [];
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const iv = Buffer.from(raw.iv, 'base64');
      const data = Buffer.from(raw.ciphertext, 'base64');
      const tag = data.subarray(data.length - 16);
      const body = data.subarray(0, data.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(body), decipher.final()]);
      return JSON.parse(plain.toString('utf8'));
    } catch (e) {
      console.error('[secure] 密码库读取/解密失败，按空库处理:', e.message);
      return [];
    }
  }

  save(entries, space) {
    const file = this.fileFor(space);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const plain = Buffer.from(JSON.stringify(entries), 'utf8');
    const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ format: 1, iv: iv.toString('base64'), ciphertext: body.toString('base64') }), 'utf8');
    fs.renameSync(tmp, file);
  }
}

module.exports = { SecureStore };
