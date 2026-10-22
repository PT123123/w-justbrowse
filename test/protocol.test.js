'use strict';
/**
 * JustBrowse PC 协议兼容性测试（无需 GUI）：
 *   1. LWW 合并 — 与 core/sync/LwwMerge.kt 相同语义
 *   2. 快照构建/应用 — 与 SyncSnapshotProvider.kt / applyRemoteSnapshot 字段一致
 *   3. vault 加解密 — 与 Android VaultCipher.kt 双向互解（Node ⇄ 真实 JDK 实现）
 *   4. HTTP 同步端点 — /health /snapshot /pairing /push 全链路
 *   5. 广告过滤规则 / 油猴 @match 匹配
 *   6. 独立空间验证锁（PIN 哈希参数、拦截与回落）
 *
 * 运行：npm test
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');

const { mergeBookmarks, mergeHistory, mergeScripts } = require('../src/main/sync/lww');
const vault = require('../src/main/sync/vault');
const { buildSnapshot, applySnapshot } = require('../src/main/sync/snapshot');
const { DataStore } = require('../src/main/store');
const { SyncServer } = require('../src/main/sync/server');
const client = require('../src/main/sync/client');
const { patternToRegExp } = require('../src/main/adblock/engine');
const { parseMetadata, matchUrl } = require('../src/main/userscripts/engine');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e.message}`);
    process.exitCode = 1;
  }
}

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-test-'));
  return new DataStore(dir);
}

/** ===== 1. LWW ===== */
console.log('\n[1] LWW 合并（LwwMerge.kt 语义）');

check('书签：远端新增 → 本地写入', () => {
  const r = mergeBookmarks(
    [{ id: 'a', updatedAt: 100 }],
    [{ id: 'b', updatedAt: 50 }]
  );
  assert.deepStrictEqual(r.toAddLocally.map((x) => x.id), ['b']);
  assert.deepStrictEqual(r.toUpdateLocally, []);
});

check('书签：远端较新 → 更新本地；本地较新 → 不动', () => {
  const r = mergeBookmarks(
    [{ id: 'a', updatedAt: 100 }, { id: 'b', updatedAt: 300 }],
    [{ id: 'a', updatedAt: 200 }, { id: 'b', updatedAt: 50 }]
  );
  assert.deepStrictEqual(r.toUpdateLocally.map((x) => x.id), ['a']);
  assert.ok(!r.toUpdateLocally.some((x) => x.id === 'b'));
});

check('历史：远端较新取 max(visitCount)；本地较新不动', () => {
  const [toLocal] = mergeHistory(
    [{ id: 'h1', visitedAt: 100, visitCount: 3 }, { id: 'h2', visitedAt: 900, visitCount: 1 }],
    [{ id: 'h1', visitedAt: 200, visitCount: 7 }, { id: 'h2', visitedAt: 100, visitCount: 99 }]
  );
  assert.deepStrictEqual(toLocal, [{ id: 'h1', visitedAt: 200, visitCount: 7 }]);
  const [none] = mergeHistory([{ id: 'x', visitedAt: 100, visitCount: 1 }], [{ id: 'x', visitedAt: 50, visitCount: 5 }]);
  assert.deepStrictEqual(none, []);
});

check('脚本：远端较新 → 写入本地', () => {
  const [toLocal] = mergeScripts(
    [{ id: 's1', updatedAt: 10 }],
    [{ id: 's1', updatedAt: 20 }, { id: 's2', updatedAt: 1 }]
  );
  assert.deepStrictEqual(toLocal.map((x) => x.id).sort(), ['s1', 's2']);
});

/** ===== 2. 快照 ===== */
console.log('\n[2] 快照构建/应用（SyncSnapshot 字段兼容）');

check('构建快照字段与 Android 模型一致', () => {
  const store = tmpStore();
  store.saveBookmark({ url: 'https://github.com', title: 'GitHub' });
  store.recordVisit('https://github.com', 'GitHub', null);
  const snap = buildSnapshot(store, { deviceId: 'dev1', deviceName: 'PC', includeVault: false });
  assert.strictEqual(snap.version, 1);
  assert.strictEqual(snap.deviceId, 'dev1');
  assert.ok('bookmarks' in snap && 'history' in snap && 'scripts' in snap && 'settings' in snap && 'vault' in snap);
  const bm = snap.bookmarks[0];
  assert.deepStrictEqual(Object.keys(bm).sort(), ['createdAt', 'folder', 'id', 'title', 'updatedAt', 'url']);
  assert.strictEqual(snap.vault, null);
});

check('应用远端快照：书签/历史/脚本 LWW 入库', () => {
  const store = tmpStore();
  const stats = applySnapshot(store, {
    version: 1, deviceId: 'phone', deviceName: '手机', timestamp: 1,
    bookmarks: [{ id: 'b1', title: '知乎', url: 'https://www.zhihu.com', folder: null, createdAt: 10, updatedAt: 20 }],
    history: [{ id: 'h1', url: 'https://www.zhihu.com', title: '知乎', visitedAt: 30, visitCount: 2 }],
    scripts: [{ id: 's1', name: 'demo', namespace: null, description: null, version: '1.0', matches: ['*://*/*'], grants: ['GM_SET_VALUE', 'BOGUS_X'], runAt: 'DOCUMENT_START', source: '// ==UserScript==', enabled: true, updatedAt: 40 }],
    settings: {},
  }, { passphrase: null });
  assert.strictEqual(stats.bookmarks, 1);
  assert.strictEqual(stats.history, 1);
  assert.strictEqual(stats.scripts, 1);
  assert.strictEqual(store.listBookmarks()[0].url, 'https://www.zhihu.com');
  assert.strictEqual(store.listHistory()[0].visitCount, 2);
  const sc = store.getScript('s1');
  assert.deepStrictEqual(sc.grants, ['GM_SET_VALUE']); // 非法 grant 被过滤
  assert.strictEqual(sc.runAt, 'DOCUMENT_START');
});

check('应用快照幂等：二次应用不再增加', () => {
  const store = tmpStore();
  const snap = {
    version: 1, deviceId: 'p', deviceName: '手机', timestamp: 1,
    bookmarks: [{ id: 'b1', title: 'x', url: 'https://x.com', folder: null, createdAt: 1, updatedAt: 1 }],
    history: [{ id: 'h1', url: 'https://x.com', title: 'x', visitedAt: 1, visitCount: 1 }],
    scripts: [], settings: {},
  };
  const s1 = applySnapshot(store, snap, {});
  const s2 = applySnapshot(store, snap, {});
  assert.strictEqual(s2.bookmarks + s2.history + s2.scripts, 0);
  assert.strictEqual(s1.bookmarks, 1);
});

check('模拟 Android kotlinx 序列化输出可直接解析（缺省字段）', () => {
  const store = tmpStore();
  const androidJson = `{"version":1,"deviceId":"8f2a","deviceName":"Xiaomi 14","timestamp":1728700000000,
    "bookmarks":[{"id":"1","title":"百度","url":"https://www.baidu.com","folder":null,"createdAt":100,"updatedAt":100,"extraField":true}],
    "history":[{"id":"2","url":"https://www.baidu.com","title":"百度","visitedAt":200,"visitCount":4}],
    "scripts":[],"settings":{},"unknownTopLevel":123}`;
  const stats = applySnapshot(store, JSON.parse(androidJson), {});
  assert.strictEqual(stats.bookmarks, 1);
  assert.strictEqual(stats.history, 1);
});

/** ===== 3. vault 互解 ===== */
console.log('\n[3] 密码 vault（Android VaultCipher.kt 兼容）');

check('Node 自加密/解密 roundtrip', () => {
  const entries = [{ id: 'p1', origin: 'github.com', title: 'GitHub', username: 'a@b.c', password: 's3cret密', createdAt: 1, updatedAt: 2 }];
  const blob = vault.encrypt(entries, '口令pass', 'PC');
  assert.strictEqual(blob.formatVersion, 1);
  assert.strictEqual(blob.itemCount, 1);
  assert.strictEqual(blob.kdfIterations, 150000);
  const out = vault.decrypt(blob, '口令pass');
  assert.deepStrictEqual(out, entries);
  assert.throws(() => vault.decrypt(blob, 'wrong'));
});

const JAVA_OK = (() => {
  try {
    execFileSync('java', ['-version'], { stdio: 'pipe' });
    return true;
  } catch (_) { return false; }
})();

if (JAVA_OK) {
  const toolDir = path.join(__dirname, 'interop');
  execFileSync('javac', ['-encoding', 'utf-8', 'CipherTool.java'], { cwd: toolDir, stdio: 'pipe' });
  const javaTool = (args, input) => execFileSync('java', ['-cp', toolDir, 'CipherTool', ...args], {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  });

  check('JDK 加密 → Node 解密（Android→PC 方向）', () => {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const entries = [
      { id: 'p1', origin: 'github.com', title: 'GitHub', username: 'alice', password: 'pw-中文✓', createdAt: 11, updatedAt: 22 },
      { id: 'p2', origin: 'zhihu.com', title: '知乎', username: 'bob', password: 'p@ss2', createdAt: 33, updatedAt: 44 },
    ];
    const plain = JSON.stringify(entries);
    const cipherB64 = javaTool(['enc', 'test-pass-123', salt.toString('base64'), iv.toString('base64'), '150000'], plain);
    const out = vault.decrypt({
      formatVersion: 1, kdfSalt: salt.toString('base64'), kdfIterations: 150000,
      iv: iv.toString('base64'), ciphertext: cipherB64, itemCount: 2, senderDeviceName: 'JDK',
    }, 'test-pass-123');
    assert.deepStrictEqual(out, entries);
  });

  check('Node 加密 → JDK 解密（PC→Android 方向）', () => {
    const entries = [{ id: 'x', origin: 'a.com', title: 'A', username: 'u', password: 'p', createdAt: 0, updatedAt: 0 }];
    const blob = vault.encrypt(entries, 'hello-口令', 'PC');
    const plain = javaTool(
      ['dec', 'hello-口令', blob.kdfSalt, blob.iv, String(blob.kdfIterations)],
      blob.ciphertext
    );
    assert.deepStrictEqual(JSON.parse(plain), entries);
  });
} else {
  console.log('  - 未找到 java，跳过 JDK 互解测试');
}

/** ===== 4. HTTP 端点 ===== */
console.log('\n[4] 同步 HTTP 端点全链路');

(async () => {
  try {
    const store = tmpStore();
    store.saveBookmark({ url: 'https://pc.example.com', title: 'PC 页' });
    const server = new SyncServer({
      port: 28765,
      getSnapshot: () => buildSnapshot(store, { deviceId: 'pc-1', deviceName: 'TEST-PC' }),
      onRemoteSnapshot: (snap) => applySnapshot(store, snap, {}),
      log: () => {},
    });
    const port = await server.start();
    assert.strictEqual(port, 28765);

    check('GET /health', async () => {
      assert.ok(await client.healthCheck('127.0.0.1', 28765));
    });

    // 由于 check() 是同步的，这里直接内联异步断言
    const results = [];
    const t = async (name, fn) => {
      try { await fn(); passed++; console.log(`  ✓ ${name}`); results.push(true); }
      catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
    };

    await t('POST /pairing 错码 → 403 拒绝', async () => {
      const r = await client.pair('127.0.0.1', 28765, { deviceId: 'd', deviceName: 'X', pairingCode: '000000' });
      assert.strictEqual(r.ok, false);
    });

    await t('POST /pairing 正确码 → ok', async () => {
      const r = await client.pair('127.0.0.1', 28765, { deviceId: 'd', deviceName: 'X', pairingCode: server.pairingCode });
      assert.strictEqual(r.ok, true);
    });

    await t('GET /snapshot 返回 SyncResponse 包装', async () => {
      const snap = await client.pullSnapshot('127.0.0.1', 28765);
      assert.ok(snap);
      assert.strictEqual(snap.deviceId, 'pc-1');
      assert.strictEqual(snap.bookmarks[0].url, 'https://pc.example.com');
    });

    await t('POST /push 手机快照 → 服务端 LWW 合并', async () => {
      const ok = await client.pushSnapshot('127.0.0.1', 28765, {
        version: 1, deviceId: 'phone-1', deviceName: '手机', timestamp: Date.now(),
        bookmarks: [{ id: 'pb1', title: '手机书签', url: 'https://phone.example.com', folder: null, createdAt: 1, updatedAt: 999 }],
        history: [{ id: 'ph1', url: 'https://phone.example.com', title: '手机历史', visitedAt: 5, visitCount: 2 }],
        scripts: [], settings: {}, vault: null,
      });
      assert.ok(ok);
      assert.ok(store.listBookmarks().some((b) => b.id === 'pb1'));
      assert.ok(store.listHistory().some((h) => h.id === 'ph1'));
    });

    await t('拉取合并后能取到推送进来的数据', async () => {
      const snap = await client.pullSnapshot('127.0.0.1', 28765);
      assert.ok(snap.bookmarks.some((b) => b.id === 'pb1'));
    });

    await server.stop();
    console.log(`\n共 ${passed} 项断言通过${process.exitCode ? '（存在失败项）' : ''}`);
  } catch (e) {
    console.error('HTTP 测试失败:', e);
    process.exitCode = 1;
  }

  /** ===== 5. 规则匹配 ===== */
  console.log('\n[5] 广告过滤 / 油猴匹配');

  check('||domain^ 匹配子域与分隔符', () => {
    const re = patternToRegExp('||doubleclick.net^');
    assert.ok(re.test('https://ad.doubleclick.net/ddm/adj/x'));
    assert.ok(re.test('https://doubleclick.net/'));
    assert.ok(!re.test('https://doubleclick.net.evil.com/x'));
    assert.ok(!re.test('https://notdoubleclick.net/x'));
  });

  check('通配与路径规则', () => {
    assert.ok(patternToRegExp('/ads/').test('https://a.com/ads/banner.js'));
    assert.ok(patternToRegExp('||*/ads.js').test('https://a.com/x/ads.js'));
    assert.ok(patternToRegExp('|http://banner.').test('http://banner.example/x'));
  });

  check('@match 匹配（match pattern）', () => {
    const s = { matches: ['*://*.example.com/foo*'], includes: [], excludes: [] };
    assert.ok(matchUrl(s, 'https://www.example.com/foo/bar'));
    assert.ok(matchUrl(s, 'http://example.com/foo'));
    assert.ok(!matchUrl(s, 'https://example.com/bar'));
    const all = { matches: ['<all_urls>'], includes: [], excludes: [] };
    assert.ok(matchUrl(all, 'https://anything.cn/x'));
  });

  check('@include glob 与 @exclude', () => {
    const s = { matches: [], includes: ['https://*.bilibili.com/*'], excludes: ['*://*.bilibili.com/blackroom*'] };
    assert.ok(matchUrl(s, 'https://www.bilibili.com/video/BV1'));
    assert.ok(!matchUrl(s, 'https://www.bilibili.com/blackroom/1'));
  });

  check('UserScript 元数据解析', () => {
    const src = `// ==UserScript==
// @name         测试脚本
// @namespace    test
// @version      0.2
// @match        https://*.example.com/*
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @run-at       document-start
// ==/UserScript==`;
    const m = parseMetadata(src);
    assert.strictEqual(m.name, '测试脚本');
    assert.strictEqual(m.version, '0.2');
    assert.deepStrictEqual(m.grants, ['GM_setValue', 'GM_xmlhttpRequest']);
    assert.strictEqual(m.runAt, 'DOCUMENT_START');
  });

  // 6) 独立空间验证锁（SpaceLock，纯 Node，不碰系统弹窗）
  const { SpaceLock, MIN_PIN_LENGTH, PBKDF2_ITERATIONS } = require('../src/main/spacelock');
  async function acheck(name, fn) {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
  }

  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-lock-'));
  const LOCK_PIN = '24680';
  const lock = new SpaceLock(lockDir);

  await acheck('锁：没设过 PIN 时任何凭证都不放行', async () => {
    assert.strictEqual(lock.privateConfigured, false);
    const r = await lock.unlock({});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.needPin, true);
  });

  await acheck('锁：PIN 太短被拒（Android 同规则：至少 4 位）', async () => {
    assert.strictEqual(MIN_PIN_LENGTH, 4);
    const r = await lock.setPin('123');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(lock.privateConfigured, false);
  });

  await acheck('锁：落盘只有盐 + PBKDF2 哈希，明文不见了', async () => {
    const r = await lock.setPin(LOCK_PIN);
    assert.strictEqual(r.ok, true);
    const raw = fs.readFileSync(path.join(lockDir, 'space-lock.json'), 'utf8');
    assert.ok(!raw.includes(LOCK_PIN), 'PIN 明文出现在落盘文件里');
    const d = JSON.parse(raw);
    const salt = Buffer.from(d.pinSalt, 'base64');
    assert.strictEqual(salt.length, 16);
    // 与 Android PBEKeySpec(pin, salt, 210_000, 256) 逐参数对齐
    assert.strictEqual(PBKDF2_ITERATIONS, 210_000);
    assert.strictEqual(d.pinHash, crypto.pbkdf2Sync(LOCK_PIN, salt, 210_000, 32, 'sha256').toString('base64'));
  });

  await acheck('锁：错 PIN 拒、对 PIN 放，重启后仍能验（哈希持久化）', async () => {
    assert.strictEqual((await lock.unlock({ pin: '00000' })).ok, false);
    assert.strictEqual((await lock.unlock({ pin: LOCK_PIN })).ok, true);
    const reopened = new SpaceLock(lockDir);
    assert.strictEqual(reopened.privateConfigured, true);
    assert.strictEqual((await reopened.unlock({ pin: LOCK_PIN })).ok, true);
  });

  await acheck('锁：改 PIN 必须先证明知道旧的（否则改 PIN 就是后门）', async () => {
    const bad = await lock.setPin('13579', '99999');
    assert.strictEqual(bad.ok, false);
    assert.strictEqual((await lock.unlock({ pin: '13579' })).ok, false, '未通过的修改不该生效');
    const good = await lock.setPin('13579', LOCK_PIN);
    assert.strictEqual(good.ok, true);
    assert.strictEqual((await lock.unlock({ pin: LOCK_PIN })).ok, false, '旧 PIN 应已失效');
    assert.strictEqual((await lock.unlock({ pin: '13579' })).ok, true);
  });

  await acheck('锁：关 Hello 开关后系统验证直接回落 PIN，且不去调用 PowerShell', async () => {
    lock.setHelloEnabled(false);
    const r = await lock.unlock({ viaHello: true });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.helloFailed, true);
    assert.strictEqual(lock.hello.state, 'off');
  });

  await acheck('锁：关闭 PIN 锁要当前 PIN，关完不再拦', async () => {
    assert.strictEqual((await lock.removePin('00000')).ok, false);
    assert.strictEqual((await lock.removePin('13579')).ok, true);
    assert.strictEqual(lock.privateConfigured, false);
    fs.rmSync(lockDir, { recursive: true, force: true });
  });

  console.log(`\n测试结束：${passed} 项通过，exitCode=${process.exitCode || 0}`);
  // 不强杀进程：等 keep-alive 连接自然关闭，避免 Windows 下 libuv 退出断言
  process.exitCode = process.exitCode || 0;
})();
