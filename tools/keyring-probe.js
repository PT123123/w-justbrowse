'use strict';
/**
 * 真环境取证 —— 「独立空间的钥匙绑在 Windows 登录上」这一刀。
 *
 * 全部跑本机真 DPAPI（PowerShell + CryptProtectData），不起 Electron：
 *   A 全新目录取钥匙 → 落盘只有包裹串，明文密钥文件一个字都没有
 *   B 换**另一个 Node 进程**再取一次 → 同一把钥匙（否则重启就解不开自己的库）
 *   C 老版本 0.1.x 那种明文 secret.key → 就地迁移，钥匙字节不变、明文改名留档
 *   D 信封跨进程写与读（真把独立空间那份 JSON 走一遍）
 *   E 应用熵这道门：包裹串改一个字节就解不开（不是「看起来是乱码」）
 *
 * 本机量不到的那一条会明说，不假装过了：换 Windows 账户解不开需要第二个账户，
 * 只能靠 DPAPI 的语义保证（CurrentUser + 应用熵），这里只验证它真的被用上。
 *
 * 用法：node tools/keyring-probe.js
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PROJECT = path.join(__dirname, '..');
const OUT = path.join(PROJECT, '.keyring-probe', String(Date.now()));
const { createKeyRing, makeCipher, isEnvelope } = require('../src/main/keyring');
const dpapi = require('../src/main/dpapi');

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? '  ✓' : '  ✗'} ${name}${detail !== undefined ? ` → ${JSON.stringify(detail)}` : ''}`);
  if (!pass) process.exitCode = 1;
}
function checkControl(name, pass, detail) {
  check(`[control] ${name}`, pass, detail);
  if (!pass) {
    console.error('\n[fatal] 夹具自检失败，后面的数字不作数');
    finish();
  }
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);

/** 子进程跑自己：钥匙必须跨进程取，才算「重启后还解得开」 */
function child(mode, dir, arg) {
  const out = execFileSync(process.execPath, [__filename, '--child', mode, dir, arg || ''].filter(Boolean),
    { encoding: 'utf8', windowsHide: true });
  const line = out.trim().split(/\r?\n/).filter((l) => l.startsWith('RESULT=')).pop();
  if (!line) throw new Error(`子进程没给出结果：${out.slice(0, 200)}`);
  return JSON.parse(line.slice('RESULT='.length));
}

function finish() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 1));
  console.log(`\n产物：${path.join(OUT, 'results.json')}`);
  process.exit(process.exitCode || 0);
}

if (process.argv[2] === '--child') {
  const mode = process.argv[3];
  const dir = process.argv[4];
  const arg = process.argv[5];
  (async () => {
    const ring = await createKeyRing(dir);
    if (mode === 'key') return console.log('RESULT=' + JSON.stringify({ source: ring.source, hash: ring.key ? sha(ring.key) : null, error: ring.error }));
    if (mode === 'write') {
      const c = ring.cipher('PRIVATE', 'probe');
      fs.writeFileSync(path.join(dir, 'probe.json'), c ? c.encrypt(arg) : arg, 'utf8');
      return console.log('RESULT=' + JSON.stringify({ written: true, enc: !!c }));
    }
    if (mode === 'read') {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'probe.json'), 'utf8'));
      const c = ring.cipher('PRIVATE', 'probe');
      return console.log('RESULT=' + JSON.stringify({ envelope: isEnvelope(raw), text: isEnvelope(raw) ? (c ? c.open(raw) : null) : raw }));
    }
    throw new Error(`未知模式 ${mode}`);
  })().catch((e) => { console.error('[child] 挂了:', e.message); process.exit(9); });
} else {
  (async () => {
    fs.mkdirSync(OUT, { recursive: true });
    checkControl('这台机器有 DPAPI（PowerShell 桥跑得起来）', dpapi.supported(), { platform: process.platform });

    // A) 全新目录 → 只有包裹串
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-ring-a-'));
    const ringA = await createKeyRing(dirA);
    const wrappedA = path.join(dirA, dpapi.KEY_WRAPPED);
    const plainA = path.join(dirA, dpapi.KEY_PLAIN);
    check('A 全新目录的钥匙来源是 dpapi-new（不是明文兜底）',
      ringA.usable && ringA.source === 'dpapi-new' && !ringA.error, { source: ringA.source, error: ringA.error });
    check('A 落盘只有 DPAPI 包裹串，明文密钥文件根本没出现过',
      fs.existsSync(wrappedA) && !fs.existsSync(plainA), fs.readdirSync(dirA));
    const blobA = fs.readFileSync(wrappedA, 'utf8');
    check('A 包裹串不是裸密钥（base64 里搜不到密钥字节的 base64）',
      !blobA.includes(ringA.key.toString('base64')) && Buffer.from(blobA, 'base64').length > 100,
      { 包裹长度: Buffer.from(blobA, 'base64').length });
    const backA = await dpapi.unprotect(blobA);
    checkControl('A 用 DPAPI 能解回那 32 字节（桥自己通了才叫取证）',
      backA.ok && backA.data.length === 32 && backA.data.equals(ringA.key), { ok: backA.ok, len: backA.data && backA.data.length, error: backA.error });

    // B) 另一个进程再取一次 —— 真·重启
    const b = child('key', dirA);
    check('B 换一个 Node 进程取到同一把钥匙（重启后还解得开自己的库）',
      b.source === 'dpapi' && b.hash === sha(ringA.key), { source: b.source, 第一轮: sha(ringA.key), 第二轮: b.hash });

    // C) 老版本 0.1.x 的明文 secret.key → 就地迁移
    const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-ring-c-'));
    const oldKey = crypto.randomBytes(32);
    fs.writeFileSync(path.join(dirC, dpapi.KEY_PLAIN), oldKey);
    const c = child('key', dirC);
    check('C 明文老钥匙迁移后钥匙字节不变（0.1.x 的密码库升级后还读得回）',
      c.source === 'migrated' && c.hash === sha(oldKey), { source: c.source, 期望: sha(oldKey), 实得: c.hash });
    check('C 明文文件已改名留档、没被直接删掉',
      !fs.existsSync(path.join(dirC, dpapi.KEY_PLAIN))
      && fs.existsSync(path.join(dirC, dpapi.KEY_QUARANTINE))
      && fs.readFileSync(path.join(dirC, dpapi.KEY_QUARANTINE)).equals(oldKey), fs.readdirSync(dirC));
    const c2 = child('key', dirC);
    check('C 迁移只做一次：第二次读的就是包裹串', c2.source === 'dpapi' && c2.hash === c.hash, { source: c2.source });

    // D) 独立空间那份 JSON 跨进程写与读
    const dirD = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-ring-d-'));
    const CANARY = JSON.stringify({ items: [{ url: 'https://ring-canary.example/', title: '独立空间的一条' }] });
    child('write', dirD, CANARY);
    const rawD = fs.readFileSync(path.join(dirD, 'probe.json'), 'utf8');
    check('D 写出去的是信封，磁盘上搜不到那条 URL', isEnvelope(JSON.parse(rawD)) && !rawD.includes('ring-canary'), rawD.slice(0, 60));
    const dRead = child('read', dirD);
    check('D 换进程解得回原文，一字不差', dRead.envelope === true && dRead.text === CANARY, { envelope: dRead.envelope, 长度: dRead.text && dRead.text.length });

    // E) 应用熵：动包裹串一个字节就解不开
    const bytes = Buffer.from(blobA, 'base64');
    bytes[Math.floor(bytes.length / 2)] ^= 0x55;
    const broken = await dpapi.unprotect(bytes.toString('base64'));
    check('E 应用熵/密文被改一个字节就解不开（不是「看着像乱码」）',
      broken.ok === false && /win32=\d+/.test(broken.error || ''), { error: broken.error });
    check('E 同一份数据两次包裹出来的串不一样（DPAPI 自带随机盐）',
      (await dpapi.protect(ringA.key)).blob !== (await dpapi.protect(ringA.key)).blob);

    console.log('\n本机量不到的一条：换 Windows 账户解不开需要第二个账户实登，这里只能证明用的是 CurrentUser + 应用熵这两道门。');

    for (const d of [dirA, dirC, dirD]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* 留着看 */ } }
    finish();
  })().catch((e) => { console.error('[keyring-probe] 跑挂了:', e.stack || e.message); process.exitCode = 1; finish(); });
}
