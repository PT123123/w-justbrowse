'use strict';
/**
 * JustBrowse PC 协议兼容性测试（无需 GUI）：
 *   1. LWW 合并 — 与 core/sync/LwwMerge.kt 相同语义
 *   2. 快照构建/应用 — 与 SyncSnapshotProvider.kt / applyRemoteSnapshot 字段一致
 *   3. vault 加解密 — 与 Android VaultCipher.kt 双向互解（Node ⇄ 真实 JDK 实现）
 *   4. HTTP 同步端点 — /health /snapshot /pairing /push 全链路
 *   5. 广告过滤规则 / 油猴 @match 匹配
 *   6. 独立空间验证锁（两档模式、PIN 哈希参数、拦截与回落）
 *   7. 从其他浏览器导入（Chromium 书签/历史/密码 + 合并语义）
 *   8. 独立空间密文落盘（信封、迁移、换钥匙后拒写）
 *   9. 视频嗅探的分类护栏与展示名
 *  10. 稳定性护栏（webRequest 必回调 / 安全 send / 坏快照 / 坏文件自愈 / 畸形请求）
 *
 * 运行：npm test
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');

const { mergeBookmarks, mergeHistory, mergeScripts, mergePasswords } = require('../src/main/sync/lww');
const cryptoSync = require('../src/main/sync/crypto');
const { buildSnapshot, applySnapshot } = require('../src/main/sync/snapshot');
const { DataStore, JsonStore, SPACE_MAIN, SPACE_PRIVATE } = require('../src/main/store');
const { SyncServer } = require('../src/main/sync/server');
const client = require('../src/main/sync/client');
const { PeerStore } = require('../src/main/sync/peerstore');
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
    [{ id: 'h1', url: 'https://a.com', visitedAt: 100, visitCount: 3 }, { id: 'h2', url: 'https://b.com', visitedAt: 900, visitCount: 1 }],
    [{ id: 'h1', url: 'https://a.com', visitedAt: 200, visitCount: 7 }, { id: 'h2', url: 'https://b.com', visitedAt: 100, visitCount: 99 }]
  );
  assert.deepStrictEqual(toLocal, [{ id: 'h1', url: 'https://a.com', visitedAt: 200, visitCount: 7 }]);
  const [none] = mergeHistory([{ id: 'x', url: 'https://x.com', visitedAt: 100, visitCount: 1 }], [{ id: 'x', url: 'https://x.com', visitedAt: 50, visitCount: 5 }]);
  assert.deepStrictEqual(none, []);
});

check('历史：同 URL 不同 id（两端各访问过）→ 归并到本地 id，不新增重复行', () => {
  // 手机(id=phone-h) 访问过，PC(id=pc-h) 也访问过且更新
  const [toLocal] = mergeHistory(
    [{ id: 'phone-h', url: 'https://same.com', title: '手机看到的标题', visitedAt: 300, visitCount: 2 }],
    [{ id: 'pc-h', url: 'https://same.com', title: 'PC 看到的标题', visitedAt: 500, visitCount: 1 }]
  );
  // 内容取远端（较新），id 保留本地那条 → 按它 upsert 不会出现第二条
  assert.deepStrictEqual(toLocal, [{ id: 'phone-h', url: 'https://same.com', title: 'PC 看到的标题', visitedAt: 500, visitCount: 2 }]);
  // 收敛：应用后再合并同一条，不再产生更新
  const [again] = mergeHistory(
    [{ id: 'phone-h', url: 'https://same.com', title: 'PC 看到的标题', visitedAt: 500, visitCount: 2 }],
    [{ id: 'pc-h', url: 'https://same.com', title: 'PC 看到的标题', visitedAt: 500, visitCount: 1 }]
  );
  assert.deepStrictEqual(again, []);
  // 反向：本地较新时不更新（对端会通过 URL 归并收到我们的较新数据）
  const [keep] = mergeHistory(
    [{ id: 'phone-h', url: 'https://same.com', title: 'T', visitedAt: 800, visitCount: 1 }],
    [{ id: 'pc-h', url: 'https://same.com', title: 'T', visitedAt: 500, visitCount: 9 }]
  );
  assert.deepStrictEqual(keep, []);
});

check('脚本：远端较新 → 写入本地', () => {
  const [toLocal] = mergeScripts(
    [{ id: 's1', updatedAt: 10 }],
    [{ id: 's1', updatedAt: 20 }, { id: 's2', updatedAt: 1 }]
  );
  assert.deepStrictEqual(toLocal.map((x) => x.id).sort(), ['s1', 's2']);
});

check('密码：同 id 按 updatedAt 新者胜，缺失的补进来', () => {
  const local = [
    { id: 'p1', updatedAt: 100, password: 'old' },
    { id: 'p2', updatedAt: 200, password: 'keep' },
  ];
  const remote = [
    { id: 'p1', updatedAt: 300, password: 'new' },
    { id: 'p3', updatedAt: 10, password: 'add' },
    { id: 'p2', updatedAt: 50, password: 'dropped' },
  ];
  const out = mergePasswords(local, remote);
  assert.deepStrictEqual(out.map((x) => x.id).sort(), ['p1', 'p3']);
});

/** ===== 2. 快照（协议 v2：双空间 + 密码明文进加密信封） ===== */
console.log('\n[2] 快照构建/应用（v2 双空间结构）');

check('构建快照：version=2，主/独立空间各自成块，密码明文随信封走', () => {
  const store = tmpStore();
  store.saveBookmark({ url: 'https://github.com', title: 'GitHub' });
  store.recordVisit('https://github.com', 'GitHub', null);
  store.upsertPassword({ id: 'pw1', origin: 'github.com', title: 'GitHub', username: 'a', password: 's3cret', createdAt: 1, updatedAt: 2 });
  store.saveBookmark({ url: 'https://private.example', title: '私密页' }, SPACE_PRIVATE);
  const snap = buildSnapshot(store, { deviceId: 'dev1', deviceName: 'PC' });
  assert.strictEqual(snap.version, 2);
  assert.strictEqual(snap.deviceId, 'dev1');
  assert.ok(snap.spaces.MAIN && snap.spaces.PRIVATE);
  assert.deepStrictEqual(Object.keys(snap.spaces.MAIN).sort(), ['bookmarks', 'history', 'passwords']);
  assert.strictEqual(snap.spaces.MAIN.bookmarks[0].url, 'https://github.com');
  assert.strictEqual(snap.spaces.MAIN.passwords[0].password, 's3cret'); // 信封外层加密，字段层面是明文
  assert.strictEqual(snap.spaces.PRIVATE.bookmarks.length, 1);
  assert.ok(Array.isArray(snap.scripts));
});

check('增量快照：since 水位只带较新条目', () => {
  const store = tmpStore();
  store.upsertBookmark({ id: 'b1', title: '旧', url: 'https://old.com', createdAt: 1, updatedAt: 100 }, SPACE_MAIN);
  store.upsertBookmark({ id: 'b2', title: '新', url: 'https://new.com', createdAt: 1, updatedAt: 500 }, SPACE_MAIN);
  const snap = buildSnapshot(store, {
    deviceId: 'd', deviceName: 'PC',
    since: { 'MAIN:bookmarks': 300, 'MAIN:history': 0, 'MAIN:passwords': 0, 'PRIVATE:bookmarks': 0, 'PRIVATE:history': 0, 'PRIVATE:passwords': 0, scripts: 0 },
  });
  assert.deepStrictEqual(snap.spaces.MAIN.bookmarks.map((b) => b.id), ['b2']);
  // 水位为 0 的类别照常全量
  const full = buildSnapshot(store, { deviceId: 'd', deviceName: 'PC' });
  assert.strictEqual(full.spaces.MAIN.bookmarks.length, 2);
});

check('应用远端 v2 快照：两空间 LWW 入库 + 脚本全局', () => {
  const store = tmpStore();
  const stats = applySnapshot(store, {
    version: 2, deviceId: 'phone', deviceName: '手机', timestamp: 1,
    spaces: {
      MAIN: {
        bookmarks: [{ id: 'b1', title: '知乎', url: 'https://www.zhihu.com', folder: null, createdAt: 10, updatedAt: 20 }],
        history: [{ id: 'h1', url: 'https://www.zhihu.com', title: '知乎', visitedAt: 30, visitCount: 2 }],
        passwords: [{ id: 'p1', origin: 'zhihu.com', title: '知乎', username: 'u', password: 'pw', createdAt: 1, updatedAt: 2 }],
      },
      PRIVATE: {
        bookmarks: [{ id: 'bp', title: '私密', url: 'https://priv.example', folder: null, createdAt: 1, updatedAt: 2 }],
        history: [],
        passwords: [],
      },
    },
    scripts: [{ id: 's1', name: 'demo', namespace: null, description: null, version: '1.0', matches: ['*://*/*'], grants: ['GM_SET_VALUE', 'BOGUS_X'], runAt: 'DOCUMENT_START', source: '// ==UserScript==', enabled: true, updatedAt: 40 }],
  }, {});
  assert.strictEqual(stats.bookmarks, 2);
  assert.strictEqual(stats.history, 1);
  assert.strictEqual(stats.passwords, 1);
  assert.deepStrictEqual(stats.appliedSpaces.sort(), ['MAIN', 'PRIVATE']);
  assert.strictEqual(store.listBookmarks(SPACE_PRIVATE)[0].url, 'https://priv.example');
  assert.strictEqual(store.listPasswords(SPACE_MAIN)[0].password, 'pw');
  assert.strictEqual(store.listHistory()[0].visitCount, 2);
  const sc = store.getScript('s1');
  assert.deepStrictEqual(sc.grants, ['GM_SET_VALUE']); // 非法 grant 被过滤
  assert.strictEqual(sc.runAt, 'DOCUMENT_START');
});

check('空间开关关掉时：对端推来的该空间数据不落库', () => {
  const store = tmpStore();
  const snap = {
    version: 2, deviceId: 'p', deviceName: '手机', timestamp: 1,
    spaces: {
      MAIN: { bookmarks: [{ id: 'b1', title: 'x', url: 'https://x.com', folder: null, createdAt: 1, updatedAt: 1 }], history: [], passwords: [] },
      PRIVATE: { bookmarks: [{ id: 'b2', title: 'y', url: 'https://y.com', folder: null, createdAt: 1, updatedAt: 1 }], history: [], passwords: [] },
    },
    scripts: [],
  };
  const stats = applySnapshot(store, snap, { spaces: { MAIN: true, PRIVATE: false } });
  assert.strictEqual(stats.bookmarks, 1);
  assert.deepStrictEqual(stats.appliedSpaces, ['MAIN']);
  assert.strictEqual(store.listBookmarks(SPACE_PRIVATE).length, 0);
});

check('应用快照幂等：二次应用不再增加', () => {
  const store = tmpStore();
  const snap = {
    version: 2, deviceId: 'p', deviceName: '手机', timestamp: 1,
    spaces: { MAIN: { bookmarks: [{ id: 'b1', title: 'x', url: 'https://x.com', folder: null, createdAt: 1, updatedAt: 1 }], history: [{ id: 'h1', url: 'https://x.com', title: 'x', visitedAt: 1, visitCount: 1 }], passwords: [] }, PRIVATE: { bookmarks: [], history: [], passwords: [] } },
    scripts: [],
  };
  const s1 = applySnapshot(store, snap, {});
  const s2 = applySnapshot(store, snap, {});
  assert.strictEqual(s2.bookmarks + s2.history + s2.passwords + s2.scripts, 0);
  assert.strictEqual(s1.bookmarks, 1);
});

check('畸形快照不炸：列表字段是字符串/对象/缺 id 都安全跳过', () => {
  const store = tmpStore();
  const stats = applySnapshot(store, {
    version: 2, deviceId: 'p', deviceName: 'x', timestamp: 1,
    spaces: { MAIN: { bookmarks: 'oops', history: [{ url: 'https://noid.com' }, { id: 'h1', url: 'https://ok.com', title: 'ok', visitedAt: 1, visitCount: 1 }], passwords: null }, PRIVATE: 'junk' },
    scripts: 42,
  }, {});
  assert.strictEqual(stats.history, 1);
  assert.strictEqual(stats.errors.length, 0);
});

check('模拟 Android kotlinx 序列化输出可直接解析（缺省字段）', () => {
  const store = tmpStore();
  const androidJson = `{"version":2,"deviceId":"8f2a","deviceName":"Xiaomi 14","timestamp":1728700000000,
    "spaces":{"MAIN":{"bookmarks":[{"id":"1","title":"百度","url":"https://www.baidu.com","folder":null,"createdAt":100,"updatedAt":100,"extraField":true}],"history":[{"id":"2","url":"https://www.baidu.com","title":"百度","visitedAt":200,"visitCount":4}],"passwords":[]}},
    "scripts":[],"unknownTopLevel":123}`;
  const stats = applySnapshot(store, JSON.parse(androidJson), {});
  assert.strictEqual(stats.bookmarks, 1);
  assert.strictEqual(stats.history, 1);
});
/** ===== 3. 加密原语互解（v2 信封，Android SyncCrypto 兼容） ===== */
console.log('\n[3] 加密原语互解（v2 信封，Android SyncCrypto 兼容）');

const JAVA_OK = (() => {
  try {
    execFileSync('java', ['-version'], { stdio: 'pipe' });
    return true;
  } catch (_) { return false; }
})();

if (JAVA_OK) {
  const toolDir = path.join(__dirname, 'interop');
  execFileSync('javac', ['-encoding', 'utf-8', 'SyncCryptoTool.java'], { cwd: toolDir, stdio: 'pipe' });
  const syncTool = (args, input) => execFileSync('java', ['-cp', toolDir, 'SyncCryptoTool', ...args], {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  });

  check('内置共享密钥：32B、确定性，且 JDK 派生与 Node 一致', () => {
    const k1 = cryptoSync.sharedKey();
    assert.strictEqual(k1.length, 32);
    assert.ok(k1.equals(cryptoSync.sharedKey()), '同进程应缓存同一把');
    const javaKey = Buffer.from(syncTool(['sha256', cryptoSync.KEY_SEED], ''), 'base64');
    assert.ok(k1.equals(javaKey), '两端 seed 派生密钥不一致');
  });

  check('信封：JDK 加密 → Node 解密（Android→PC）', () => {
    const payload = { hello: '世界', n: 42, list: [1, 2, 3] };
    const env = JSON.parse(syncTool(['seal', 'android-device'], JSON.stringify(payload)));
    assert.strictEqual(env.v, 2);
    assert.strictEqual(env.from, 'android-device');
    assert.deepStrictEqual(cryptoSync.open(env), payload);
    assert.ok(cryptoSync.isFresh(env.ts));
  });

  check('信封：Node 加密 → JDK 解密（PC→Android）', () => {
    const payload = { snapshot: { version: 2, deviceName: 'PC' } };
    const env = cryptoSync.seal('pc-device', payload);
    const plain = syncTool(['open'], JSON.stringify(env));
    assert.deepStrictEqual(JSON.parse(plain), payload);
  });

  check('信封：AAD 绑定 from —— 换个发送者身份就解不开', () => {
    const env = cryptoSync.seal('device-A', { x: 1 });
    env.from = 'device-B'; // 篡改发送者
    assert.throws(() => cryptoSync.open(env));
  });

  check('信封：密文被篡改解不开（GCM 认证）', () => {
    const env = cryptoSync.seal('d', { x: 1 });
    const data = Buffer.from(env.data, 'base64');
    data[0] ^= 0xff;
    env.data = data.toString('base64');
    assert.throws(() => cryptoSync.open(env));
  });

  check('信封：时间戳过期判为重放', () => {
    const env = cryptoSync.seal('d', { x: 1 });
    assert.ok(cryptoSync.isFresh(env.ts - 9 * 60 * 1000));
    assert.ok(!cryptoSync.isFresh(env.ts - 11 * 60 * 1000));
  });
} else {
  console.log('  - 未找到 java，跳过 JDK 互解测试');
}
/** ===== 4. HTTP 端点（协议 v2：信封全链路，无配对） ===== */
console.log('\n[4] 同步 HTTP 端点全链路（v2 信封，自动信任）');

(async () => {
  try {
    const store = tmpStore();
    store.saveBookmark({ url: 'https://pc.example.com', title: 'PC 页' });
    const server = new SyncServer({
      port: 28765,
      deviceId: 'pc-1',
      deviceName: 'TEST-PC',
      getSnapshot: () => buildSnapshot(store, { deviceId: 'pc-1', deviceName: 'TEST-PC' }),
      onDelta: ({ snapshot }) => { applySnapshot(store, snapshot, {}); },
      log: () => {},
    });
    const port = await server.start();
    assert.strictEqual(port, 28765);

    // 由于 check() 是同步的，这里直接内联异步断言
    const t = async (name, fn) => {
      try { await fn(); passed++; console.log(`  ✓ ${name}`); }
      catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
    };
    const rawPost = async (path, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json().catch(() => null) };
    };

    await t('GET /health 返回 v2 协议标识与设备名', async () => {
      const info = await client.health('127.0.0.1', 28765);
      assert.strictEqual(info.app, 'justbrowse');
      assert.strictEqual(info.protocolVersion, 2);
      assert.strictEqual(info.deviceId, 'pc-1');
      assert.strictEqual(info.deviceName, 'TEST-PC');
    });

    await t('v1 旧端点（明文 GET /snapshot）→ 426 提示升级', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/snapshot`);
      assert.strictEqual(res.status, 426);
    });

    await t('密钥不对的信封 → 403 拒收（防明文 + 防篡改）', async () => {
      // 用另一个 AES key 封的信封 = 篡改/异构客户端
      const bad = cryptoSync.seal('stranger', {});
      // 手工把 data 换成用别的 key 加密的内容
      const crypto2 = require('crypto');
      const otherKey = crypto2.createHash('sha256').update('another-seed', 'utf8').digest();
      const iv = crypto2.randomBytes(12);
      const c = crypto2.createCipheriv('aes-256-gcm', otherKey, iv);
      c.setAAD(Buffer.from(`stranger|${bad.ts}`, 'utf8'));
      const body = Buffer.concat([c.update(Buffer.from('{}')), c.final(), c.getAuthTag()]);
      bad.from = 'stranger';
      bad.iv = iv.toString('base64');
      bad.data = body.toString('base64');
      const r = await rawPost('/snapshot', bad);
      assert.strictEqual(r.status, 403);
    });

    await t('v2 信封拉取：任何 JustBrowse 设备无需配对即可拿快照（自动信任模型）', async () => {
      const res = await client.pullSnapshot('127.0.0.1', 28765, 'phone-1');
      assert.ok(!res.error, res.error || '');
      assert.strictEqual(res.snapshot.version, 2);
      assert.strictEqual(res.snapshot.deviceId, 'pc-1');
      assert.strictEqual(res.snapshot.spaces.MAIN.bookmarks[0].url, 'https://pc.example.com');
    });

    await t('POST /delta 信封推送 → 服务端 LWW 合并（两空间）', async () => {
      const snap = {
        version: 2, deviceId: 'phone-1', deviceName: '手机', timestamp: Date.now(),
        spaces: {
          MAIN: {
            bookmarks: [{ id: 'pb1', title: '手机书签', url: 'https://phone.example.com', folder: null, createdAt: 1, updatedAt: 999 }],
            history: [{ id: 'ph1', url: 'https://phone.example.com', title: '手机历史', visitedAt: 5, visitCount: 2 }],
            passwords: [{ id: 'pp1', origin: 'phone.example.com', title: 'P', username: 'u', password: 'pw', createdAt: 1, updatedAt: 3 }],
          },
          PRIVATE: { bookmarks: [{ id: 'pbp', title: '私密', url: 'https://priv.phone.example', folder: null, createdAt: 1, updatedAt: 2 }], history: [], passwords: [] },
        },
        scripts: [],
      };
      const res = await client.pushSnapshot('127.0.0.1', 28765, 'phone-1', snap);
      assert.ok(res.ok, res.message || '');
      assert.ok(store.listBookmarks(SPACE_MAIN).some((b) => b.id === 'pb1'));
      assert.ok(store.listHistory(0, SPACE_MAIN).some((h) => h.id === 'ph1'));
      assert.ok(store.listPasswords(SPACE_MAIN).some((p) => p.id === 'pp1'));
      assert.ok(store.listBookmarks(SPACE_PRIVATE).some((b) => b.id === 'pbp'));
    });

    await t('拉取合并后能取到推送进来的数据', async () => {
      const res = await client.pullSnapshot('127.0.0.1', 28765, 'phone-1');
      assert.ok(res.snapshot.spaces.MAIN.bookmarks.some((b) => b.id === 'pb1'));
    });

    await t('旧时间戳的信封 → 401 拒收（重放/时钟漂移保护）', async () => {
      const env = cryptoSync.seal('phone-1', {});
      env.ts -= 11 * 60 * 1000;
      const r = await rawPost('/snapshot', env);
      assert.strictEqual(r.status, 401);
    });

    await t('篡改密文的信封 → 403 拒收', async () => {
      const env = cryptoSync.seal('phone-1', {});
      const data = Buffer.from(env.data, 'base64');
      data[0] ^= 0xff;
      env.data = data.toString('base64');
      const r = await rawPost('/snapshot', env);
      assert.strictEqual(r.status, 403);
    });

    await t('缺少 from 的信封 → 400 拒收', async () => {
      const env = cryptoSync.seal('phone-1', {});
      delete env.from;
      const r = await rawPost('/snapshot', env);
      assert.strictEqual(r.status, 400);
    });

    await server.stop();
    console.log(`\n共 ${passed} 项断言通过${process.exitCode ? '（存在失败项）' : ''}`);
  } catch (e) {
    console.error('HTTP 测试失败:', e);
    process.exitCode = 1;
  }

  /** ===== 4.5 设备表 ===== */
  console.log('\n[4.5] PeerStore（已知设备 + 水位 + 忽略）');

  check('upsert/get/active/忽略恢复 + 水位只前进不后退', () => {
    const file = path.join(os.tmpdir(), `jb-peers-${Date.now()}-${Math.random()}.json`);
    const ps = new PeerStore(file);
    ps.upsert({ deviceId: 'd1', deviceName: '手机' });
    ps.setWatermark('d1', 'MAIN', 'history', 100);
    ps.setWatermark('d1', 'MAIN', 'history', 50);
    assert.strictEqual(ps.watermark('d1', 'MAIN', 'history'), 100);
    assert.strictEqual(ps.watermark('d1', 'MAIN', 'bookmarks'), 0);
    ps.setWatermark('d1', 'GLOBAL', 'scripts', 7);
    assert.strictEqual(ps.watermark('d1', 'GLOBAL', 'scripts'), 7);
    assert.strictEqual(ps.get('d1').deviceName, '手机');
    ps.upsert({ deviceId: 'd1', lastSyncAt: 12345 });
    assert.strictEqual(ps.get('d1').lastSyncAt, 12345);
    // 忽略：active() 不再包含，watermark 保留（恢复同步后不重推全部）
    ps.upsert({ deviceId: 'd1', ignored: true });
    assert.deepStrictEqual(ps.active().map((p) => p.deviceId), []);
    assert.strictEqual(ps.watermark('d1', 'MAIN', 'history'), 100);
    ps.upsert({ deviceId: 'd1', ignored: false });
    assert.deepStrictEqual(ps.active().map((p) => p.deviceId), ['d1']);
    assert.ok(ps.remove('d1'));
    assert.strictEqual(ps.get('d1'), null);
  });

  check('落盘 roundtrip：重开同一文件读得回（含 ignored 与水位）', () => {
    const file = path.join(os.tmpdir(), `jb-peers-rt-${Date.now()}-${Math.random()}.json`);
    const ps = new PeerStore(file);
    ps.upsert({ deviceId: 'd1', deviceName: '手机', host: '192.168.1.9', port: 8765 });
    ps.upsert({ deviceId: 'd2', deviceName: '平板', ignored: true });
    ps.setWatermark('d1', 'PRIVATE', 'passwords', 42);
    const ps2 = new PeerStore(file);
    assert.strictEqual(ps2.get('d1').deviceName, '手机');
    assert.strictEqual(ps2.get('d1').host, '192.168.1.9');
    assert.strictEqual(ps2.get('d1').port, 8765);
    assert.strictEqual(ps2.watermark('d1', 'PRIVATE', 'passwords'), 42);
    assert.strictEqual(ps2.get('d2').ignored, true);
    assert.deepStrictEqual(ps2.active().map((p) => p.deviceId), ['d1']);
  });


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
  const { SpaceLock, MIN_PIN_LENGTH, PBKDF2_ITERATIONS, MODE_FOLLOW_LOGIN, MODE_PIN } = require('../src/main/spacelock');
  async function acheck(name, fn) {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
  }

  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-lock-'));
  const LOCK_PIN = '24680';
  const lock = new SpaceLock(lockDir);

  await acheck('锁：默认档「跟随 Windows 登录」—— 没设过 PIN 时不交凭证就放行', async () => {
    assert.strictEqual(lock.privateConfigured, false);
    assert.strictEqual(lock.status().mode, MODE_FOLLOW_LOGIN);
    const r = await lock.unlock({});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.via, MODE_FOLLOW_LOGIN);
  });

  await acheck('锁：这台机器的 Windows 登录钥匙取不到时，这一档要拦（数据本来也解不开）', async () => {
    const noKey = new SpaceLock(lockDir, { usable: false, source: 'dpapi-failed', error: 'CryptUnprotectData win32=13' });
    assert.strictEqual(noKey.status().followLoginUsable, false);
    const r = await noKey.unlock({});
    assert.strictEqual(r.ok, false);
    assert.ok(r.error.includes('Windows 登录钥匙'), r.error);
    assert.strictEqual(r.needPin, true, '没设过 PIN 时才要引导去设一个');
    assert.strictEqual(noKey.status().keySource, 'dpapi-failed');
    // [control] 同一个资料目录 + 钥匙可用 → 放，说明拦下来的原因是钥匙不是目录
    assert.strictEqual((await lock.unlock({})).ok, true);
  });

  await acheck('锁：PIN 太短被拒（Android 同规则：至少 4 位）', async () => {
    assert.strictEqual(MIN_PIN_LENGTH, 4);
    const r = await lock.setPin('123');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(lock.privateConfigured, false);
  });

  await acheck('锁：设过 PIN 就升到 PIN 档，落盘只有盐 + PBKDF2 哈希，明文不见了', async () => {
    const r = await lock.setPin(LOCK_PIN);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(lock.status().mode, MODE_PIN);
    const raw = fs.readFileSync(path.join(lockDir, 'space-lock.json'), 'utf8');
    assert.ok(!raw.includes(LOCK_PIN), 'PIN 明文出现在落盘文件里');
    const d = JSON.parse(raw);
    const salt = Buffer.from(d.pinSalt, 'base64');
    assert.strictEqual(salt.length, 16);
    // 与 Android PBEKeySpec(pin, salt, 210_000, 256) 逐参数对齐
    assert.strictEqual(PBKDF2_ITERATIONS, 210_000);
    assert.strictEqual(d.pinHash, crypto.pbkdf2Sync(LOCK_PIN, salt, 210_000, 32, 'sha256').toString('base64'));
  });

  await acheck('锁：PIN 档下不交凭证被拒；错 PIN 拒、对 PIN 放，重启后仍能验（哈希持久化）', async () => {
    assert.strictEqual((await lock.unlock({})).ok, false, '设过 PIN 之后不该「跟着登录就进」');
    assert.strictEqual((await lock.unlock({ pin: '00000' })).ok, false);
    assert.strictEqual((await lock.unlock({ pin: LOCK_PIN })).ok, true);
    const reopened = new SpaceLock(lockDir);
    assert.strictEqual(reopened.privateConfigured, true);
    assert.strictEqual(reopened.status().mode, MODE_PIN);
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

  await acheck('锁：取消口令验证要先输对现在的 PIN，关完回到「跟随 Windows 登录」', async () => {
    assert.strictEqual((await lock.removePin('00000')).ok, false);
    assert.strictEqual(lock.privateConfigured, true, '[control] 输错一次不该把锁拆了');
    assert.strictEqual(lock.status().mode, MODE_PIN, '[control] 输错时档位不该动');
    assert.strictEqual((await lock.removePin('13579')).ok, true);
    assert.strictEqual(lock.privateConfigured, false);
    assert.strictEqual(lock.status().mode, MODE_FOLLOW_LOGIN);
    assert.strictEqual((await lock.unlock({})).ok, true);
  });

  await acheck('锁：老文件没有 mode 字段 —— 设过 PIN 的一律按 PIN 档，绝不静默降级成「不问就进」', async () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-lock-legacy-'));
    fs.writeFileSync(path.join(legacyDir, 'space-lock.json'), JSON.stringify({
      privateConfigured: true, pinHash: 'A'.repeat(44), pinSalt: 'B'.repeat(22), helloEnabled: true,
    }), 'utf8');
    const legacy = new SpaceLock(legacyDir);
    assert.strictEqual(legacy.status().mode, MODE_PIN);
    assert.strictEqual((await legacy.unlock({})).ok, false);
    // [control] 同样没 mode 字段、但本来就没设过 PIN 的老文件 → 才落到跟随登录
    const noneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-lock-none-'));
    fs.writeFileSync(path.join(noneDir, 'space-lock.json'), JSON.stringify({
      privateConfigured: false, pinHash: null, pinSalt: null, helloEnabled: true,
    }), 'utf8');
    assert.strictEqual(new SpaceLock(noneDir).status().mode, MODE_FOLLOW_LOGIN);
    // mode 被写成认不出的值（手改文件/别的版本）→ 按有没有 PIN 推断，不当成「直接放行」
    fs.writeFileSync(path.join(legacyDir, 'space-lock.json'), JSON.stringify({
      mode: 'WHATEVER', privateConfigured: true, pinHash: 'A'.repeat(44), pinSalt: 'B'.repeat(22),
    }), 'utf8');
    assert.strictEqual(new SpaceLock(legacyDir).status().mode, MODE_PIN);
    fs.rmSync(legacyDir, { recursive: true, force: true });
    fs.rmSync(noneDir, { recursive: true, force: true });
    fs.rmSync(lockDir, { recursive: true, force: true });
  });

  /** ===== 7. 从其他浏览器导入 ===== */
  console.log('\n[7] 导入：读 Chromium 档案 + 合并进当前空间');
  const browserdata = require('../src/main/importers/browserdata');

  const WP = 4096;
  const encVarint = (num) => {
    let v = BigInt(num);
    const bytes = [];
    do { bytes.unshift(Number(v & 0x7fn)); v >>= 7n; } while (v);
    return Buffer.from(bytes.map((b, i) => (i < bytes.length - 1 ? b | 0x80 : b)));
  };
  const encSerial = (v) => {
    if (v === null || v === undefined) return { s: 0, b: Buffer.alloc(0) };
    if (typeof v === 'number') { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return { s: 6, b }; }
    if (Buffer.isBuffer(v)) return { s: 12 + v.length * 2, b: v };
    const t = Buffer.from(String(v), 'utf8');
    return { s: 13 + t.length * 2, b: t };
  };
  const encRecord = (vals) => {
    const heads = [];
    const bodies = [];
    for (const v of vals) { const { s, b } = encSerial(v); heads.push(encVarint(s)); bodies.push(b); }
    const body = Buffer.concat(heads);
    return Buffer.concat([encVarint(body.length + 1), body, ...bodies]);
  };
  function leafPage(cells, isFirst) {
    const page = Buffer.alloc(WP);
    if (isFirst) {
      page.write('SQLite format 3\0', 0, 'latin1');
      page.writeUInt16BE(WP, 16);
      page[18] = 1; page[19] = 1; page[20] = 0; page[21] = 64; page[22] = 32; page[23] = 32;
      page.writeUInt32BE(3, 28);
    }
    const hdr = isFirst ? 100 : 0;
    let content = WP;
    const offsets = [];
    for (let i = cells.length - 1; i >= 0; i--) {
      const cell = Buffer.concat([encVarint(cells[i].length), encVarint(i + 1), cells[i]]);
      content -= cell.length;
      cell.copy(page, content);
      offsets[i] = content;
    }
    page[hdr] = 0x0d;
    page.writeUInt16BE(0, hdr + 1);
    page.writeUInt16BE(cells.length, hdr + 3);
    page.writeUInt16BE(content, hdr + 5);
    cells.forEach((_, i) => page.writeUInt16BE(offsets[i], hdr + 8 + i * 2));
    return page;
  }
  /** 造一个最小合法库：page1=sqlite_master 叶子，之后每张表一个叶子页 */
  function makeSqlite(file, tables) {
    const pages = [];
    const masterCells = tables.map((t, i) => encRecord(['table', t.name, t.name, i + 2, t.sql]));
    pages.push(leafPage(masterCells, true));
    for (const t of tables) pages.push(leafPage(t.rows.map(encRecord), false));
    fs.writeFileSync(file, Buffer.concat(pages));
  }

  const impDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-import-'));
  const WK = 13431139928467376; // WebKit 微秒：2026-08-14
  const historyFile = path.join(impDir, 'History');
  makeSqlite(historyFile, [{
    name: 'urls',
    sql: 'CREATE TABLE urls (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, title TEXT, '
      + 'visit_count INTEGER NOT NULL DEFAULT 0, typed_count INTEGER NOT NULL DEFAULT 0, '
      + 'last_visit_time INTEGER NOT NULL, hidden INTEGER NOT NULL, UNIQUE (url, title))',
    rows: [
      [1, 'https://a.example/1', 'A 站', 3, 0, WK, 0],
      [2, 'https://b.example/', 'B 站', 1, 0, WK - 1000000, 0],
      [3, 'file:///C:/local.html', '本地页', 9, 0, WK, 0],
      [4, 'https://zero.example/', '没时间戳', 2, 0, 0, 0],
    ],
  }]);
  const loginFile = path.join(impDir, 'Login Data');
  makeSqlite(loginFile, [{
    name: 'logins',
    sql: 'CREATE TABLE logins (origin_url TEXT NOT NULL, username_value TEXT, password_value BLOB, '
      + 'date_created INTEGER, UNIQUE (origin_url, username_value))',
    rows: [
      ['https://a.example/1', 'ued@a.example', Buffer.from('v20appboundsecret', 'latin1'), 1],
      ['https://b.example/', 'ued@b', Buffer.from('v10olddpapi', 'latin1'), 2],
    ],
  }]);

  const { open: openSqlite, readTable, tableNames } = require('../src/main/importers/sqlite');

  check('SQLite：自造库里读到 4 行，列名从建表语句解析（表级 UNIQUE(...) 里的逗号不能骗过分列）', () => {
    const db = openSqlite(historyFile);
    assert.deepStrictEqual(tableNames(db), ['urls']);
    const rows = readTable(db, 'urls');
    assert.strictEqual(rows.length, 4);
    assert.strictEqual(rows[0].url, 'https://a.example/1');
    assert.strictEqual(rows[0].visit_count, 3);
    assert.strictEqual(Number(rows[0].last_visit_time), WK);
    assert.strictEqual(rows[1].title, 'B 站');
  });

  check('历史：WebKit 微秒换成毫秒、丢掉非 http 与没时间戳的', () => {
    const items = browserdata.readHistory(historyFile);
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[0].url, 'https://a.example/1');
    assert.strictEqual(items[0].visitCount, 3);
    assert.ok(Math.abs(items[0].visitedAt - 1786666328467) < 5000, `换算错：${items[0].visitedAt}`);
    assert.ok(!items.some((i) => i.url.startsWith('file:')), '本地文件路径混进来了');
    assert.ok(!items.some((i) => i.url.includes('zero')), '没有访问时间的不该导');
  });

  check('密码：只数条数与加密版本，v20 记成读不出来、v10 不算', () => {
    const s = browserdata.readLoginSummary(loginFile);
    assert.strictEqual(s.total, 2);
    assert.strictEqual(s.blocked, 1, '只有 v20 那条算应用绑定');
  });

  check('书签 JSON：Chromium 的 roots 树拍平成条目，文件夹走「根/父/子」', () => {
    const f = path.join(impDir, 'Bookmarks');
    fs.writeFileSync(f, JSON.stringify({ roots: {
      bookmark_bar: { children: [
        { type: 'url', name: '首页', url: 'https://x.com/home', date_added: WK },
        { type: 'folder', name: '工具', children: [
          { type: 'url', name: '下载', url: 'https://dl.example/', date_added: WK },
          { type: 'folder', name: '子夹', children: [{ type: 'url', name: '深', url: 'https://deep.example/' }] },
        ] },
        { type: 'url', name: '扩展', url: 'chrome://extensions' },
      ] },
      other: { children: [{ type: 'url', name: '别处', url: 'https://other.example/' }] },
      synced: null,
    } }));
    const { items, folders } = browserdata.readBookmarksJson(f);
    assert.strictEqual(items.length, 4, '书签栏 3 条 + 其他书签 1 条');
    assert.ok(!items.some((i) => i.url.startsWith('chrome:')), 'chrome:// 不该算书签');
    assert.strictEqual(folders, 2);
    assert.strictEqual(items[0].folder, '书签栏');
    assert.strictEqual(items[1].folder, '书签栏/工具');
    assert.strictEqual(items[2].folder, '书签栏/工具/子夹');
    assert.strictEqual(items[3].folder, '其他书签');
    assert.strictEqual(items[0].addedAt, 1786666328467);
  });

  check('书签 HTML：Netscape 导出按 DL 开合维护路径，实体还原', () => {
    const html = '<DL><p><DT><H3>工具</H3><DL><p>'
      + '<DT><A HREF="https://a.example/1">A &amp; B</A>'
      + '<DT><H3>子夹</H3><DL><p><DT><A HREF="https://b.example/">B</A></DL><p></DL><p>'
      + '<DT><A HREF="https://c.example/">顶层 C</A>'
      + '<DT><A HREF="file:///x.html">本地</A></DL><p>';
    const { items, folders } = browserdata.parseBookmarksHtml(html);
    assert.strictEqual(folders, 2);
    assert.deepStrictEqual(items.map((i) => [i.title, i.folder]), [
      ['A & B', '工具'], ['B', '工具/子夹'], ['顶层 C', null],
    ]);
  });

  check('密码 CSV：带引号逗号、中文表头、空密码跳过', () => {
    const r = browserdata.parsePasswordsCsv('name,url,username,password\r\n'
      + '"GitHub","https://github.com/login","alice","s3cret, with comma"\r\n'
      + '"空密码","https://e.com","ued",""\r\n');
    assert.strictEqual(r.items.length, 1);
    assert.deepStrictEqual(r.items[0], { origin: 'github.com', title: 'GitHub', username: 'alice', password: 's3cret, with comma' });
    const zh = browserdata.parsePasswordsCsv('站点名称,网址,用户名,密码\n"某站","https://z.example/","u1","p1"\n');
    assert.strictEqual(zh.items.length, 1);
    assert.strictEqual(zh.items[0].origin, 'z.example');
  });

  check('书签入库：同 URL 跳过、文件夹保留；再导一遍不产生第二条（control）', () => {
    const st = tmpStore();
    const a = st.importBookmarks([
      { title: 'A', url: 'https://a.example/' },
      { title: 'B', url: 'https://b.example/', folder: '工具/子夹' },
      { title: '坏', url: 'file:///c.html' },
    ]);
    assert.deepStrictEqual(a, { added: 2, skipped: 1 });
    const b = st.importBookmarks([{ title: 'A 改名', url: 'https://a.example/', folder: '不该覆盖' }]);
    assert.deepStrictEqual(b, { added: 0, skipped: 1 });
    assert.strictEqual(st.listBookmarks()[0].title, 'A');
    assert.strictEqual(st.listBookmarks()[1].folder, '工具/子夹');
  });

  check('历史入库：同 URL 取较大次数、保留较晚时间；导入不重新盖章', () => {
    const st = tmpStore();
    st.recordVisit('https://old.example/', '旧标题');
    const before = { ...st.listHistory()[0] }; // 拷贝：库里的对象会在合并时被就地改
    const r = st.importHistory([
      { url: 'https://old.example/', title: '来源标题', visitedAt: before.visitedAt - 86400000, visitCount: 5 },
      { url: 'https://new.example/', title: '新', visitedAt: 1786666328467, visitCount: 2 },
    ]);
    assert.deepStrictEqual(r, { added: 1, merged: 1 });
    const old = st.listHistory().find((h) => h.url === 'https://old.example/');
    assert.strictEqual(old.visitedAt, before.visitedAt, '较早的来源不该覆盖本地时间');
    assert.strictEqual(old.visitCount, 5, '本地 1 次 + 来源 5 次 → 取较大值 5');
    assert.strictEqual(old.title, '旧标题');
    const sum = () => st.listHistory().reduce((s, h) => s + h.visitCount, 0);
    const totalBefore = sum();
    st.importHistory([
      { url: 'https://old.example/', title: '来源标题', visitedAt: before.visitedAt - 86400000, visitCount: 5 },
      { url: 'https://new.example/', title: '新', visitedAt: 1786666328467, visitCount: 2 },
    ]);
    assert.strictEqual(sum(), totalBefore, '[control] 同一份来源再导一次，次数与条数都不该变');
    assert.strictEqual(st.listHistory().length, 2);
    st.recordVisit('https://old.example/', '旧标题');
    assert.strictEqual(st.listHistory().find((h) => h.url === 'https://old.example/').visitCount, 6, '本机真访问一次还是要 +1');
  });

  check('密码入库：按 (站点,用户名) 去重，站点丢掉协议头', () => {
    const st = tmpStore();
    const a = st.importPasswords([
      { origin: 'https://github.com/login', username: 'alice', password: 'p1' },
      { origin: 'github.com', username: 'alice', password: 'p1' },
      { origin: 'e.com', username: '', password: '' },
    ]);
    assert.deepStrictEqual(a, { added: 1, skipped: 2 });
    assert.strictEqual(st.listPasswords()[0].origin, 'github.com');
  });

  check('独立空间导入落在独立空间那一份：主空间一条都不该看到（control）', () => {
    const st = tmpStore();
    st.importBookmarks([{ title: '私', url: 'https://priv.example/' }], 'PRIVATE');
    st.importHistory([{ url: 'https://priv.example/', title: '私', visitedAt: 1786666328467, visitCount: 1 }], 'PRIVATE');
    assert.strictEqual(st.listBookmarks('PRIVATE').length, 1);
    assert.strictEqual(st.listBookmarks().length, 0);
    assert.strictEqual(st.listHistory(0).length, 0);
    assert.strictEqual(st.listHistory(0, 'PRIVATE').length, 1);
  });

  fs.rmSync(impDir, { recursive: true, force: true });

  /** ===== 8. 独立空间密文落盘（DPAPI 主密钥 → HKDF 子密钥 → AES-256-GCM） ===== */
  console.log('\n[8] 独立空间落盘加密：钥匙跟着 Windows 登录，解不开就拒写');
  const { makeCipher, isEnvelope } = require('../src/main/keyring');
  const { SecureStore } = require('../src/main/securestore');

  const cipherOf = (key) => (space, name) =>
    (space === 'PRIVATE' ? makeCipher(key, `JustBrowse/private/${name}`) : null);

  check('信封：文件名参与派生子密钥，改一个字节密文就被 GCM 挡下', () => {
    const key = crypto.randomBytes(32);
    const a = makeCipher(key, 'JustBrowse/private/history');
    const b = makeCipher(key, 'JustBrowse/private/bookmarks');
    const env = JSON.parse(a.encrypt('{"items":[{"url":"https://a.example/"}]}'));
    assert.ok(isEnvelope(env), '没打上加密标记');
    assert.strictEqual(a.open(env), '{"items":[{"url":"https://a.example/"}]}');
    assert.throws(() => b.open(env), /Unsupported state|unable to authenticate/, '别的文件不该解得开这一份');
    const flipped = Buffer.from(env.data, 'base64');
    flipped[0] ^= 0xff;
    assert.throws(() => a.open({ ...env, data: flipped.toString('base64') }), /Unsupported state|unable to authenticate/);
  });

  await acheck('落盘：独立空间是密文、重开得回；主空间保持明文给同步协议读（control）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-cipher-'));
    const key = crypto.randomBytes(32);
    const st = new DataStore(dir, { cipher: cipherOf(key) });
    st.importBookmarks([{ title: '私', url: 'https://secret.example/' }], 'PRIVATE');
    st.importHistory([{ url: 'https://secret.example/', title: '私', visitedAt: 1786666328467, visitCount: 1 }], 'PRIVATE');
    st.importBookmarks([{ title: '公', url: 'https://public.example/' }]);
    st.flushAll();
    const bm = fs.readFileSync(path.join(dir, 'bookmarks-private.json'), 'utf8');
    const hi = fs.readFileSync(path.join(dir, 'history-private.json'), 'utf8');
    assert.ok(isEnvelope(JSON.parse(bm)) && isEnvelope(JSON.parse(hi)), '私密文件没落成信封');
    assert.ok(!bm.includes('secret.example') && !hi.includes('secret.example'), '密文里还能搜到 URL');
    assert.ok(bm.length > 40 && hi.length > 40, '密文短得不像话，可能写空了');
    // [control] 主空间那一份照旧明文 —— 同步快照要直接读它
    assert.ok(fs.readFileSync(path.join(dir, 'bookmarks.json'), 'utf8').includes('public.example'));
    const again = new DataStore(dir, { cipher: cipherOf(key) });
    assert.strictEqual(again.listBookmarks('PRIVATE').length, 1);
    assert.strictEqual(again.listBookmarks('PRIVATE')[0].url, 'https://secret.example/');
    assert.strictEqual(again.listHistory(0, 'PRIVATE').length, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await acheck('迁移：旧的明文独立空间文件读得回，写过一次就换成密文，一条不丢', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-migrate-'));
    fs.writeFileSync(path.join(dir, 'bookmarks-private.json'), JSON.stringify({
      items: [{ id: 'old-1', title: '旧', url: 'https://legacy.example/', updatedAt: 1 }],
    }, null, 1), 'utf8');
    const key = crypto.randomBytes(32);
    const st = new DataStore(dir, { cipher: cipherOf(key) });
    assert.strictEqual(st.listBookmarks('PRIVATE').length, 1, '明文老文件读不回来');
    st.importBookmarks([{ title: '新', url: 'https://new.example/' }], 'PRIVATE');
    st.flushAll();
    const raw = fs.readFileSync(path.join(dir, 'bookmarks-private.json'), 'utf8');
    assert.ok(isEnvelope(JSON.parse(raw)), '写过一次还是明文');
    assert.ok(!raw.includes('legacy.example'));
    assert.deepStrictEqual(new DataStore(dir, { cipher: cipherOf(key) }).listBookmarks('PRIVATE')
      .map((b) => b.url).sort(), ['https://legacy.example/', 'https://new.example/']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await acheck('钥匙换了（Windows 账户变了）：解不开的密文一律拒写，磁盘字节一字不动', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-sealed-'));
    const st1 = new DataStore(dir, { cipher: cipherOf(crypto.randomBytes(32)) });
    st1.importBookmarks([{ title: '私', url: 'https://secret.example/' }], 'PRIVATE');
    st1.flushAll();
    const before = fs.readFileSync(path.join(dir, 'bookmarks-private.json'));
    // 换一把钥匙：读当空库，再写就把用户数据抹成空 —— 所以要拒写
    const st2 = new DataStore(dir, { cipher: cipherOf(crypto.randomBytes(32)) });
    assert.strictEqual(st2.listBookmarks('PRIVATE').length, 0);
    st2.importBookmarks([{ title: '新私', url: 'https://fresh.example/' }], 'PRIVATE');
    st2.flushAll();
    assert.ok(Buffer.compare(before, fs.readFileSync(path.join(dir, 'bookmarks-private.json'))) === 0,
      '解不开的那一份被覆盖了');
    // [control] 只封解不开的那一份：主空间同目录照写
    st2.importBookmarks([{ title: '公', url: 'https://public.example/' }]);
    st2.flushAll();
    assert.ok(fs.readFileSync(path.join(dir, 'bookmarks.json'), 'utf8').includes('public.example'));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await acheck('密码库：主密钥取不到时只读不写，不会悄悄换一把新钥匙盖掉旧库', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-vaultkey-'));
    const file = path.join(dir, 'passwords-private.bin');
    const ok = new SecureStore(dir, crypto.randomBytes(32));
    assert.strictEqual(ok.save([{ origin: 'a.example', username: 'u', password: 'p' }], 'PRIVATE'), true);
    const bytes = fs.readFileSync(file);
    const keyless = new SecureStore(dir, null);
    assert.strictEqual(keyless.load('PRIVATE').length, 0);
    assert.strictEqual(keyless.save([], 'PRIVATE'), false, '没有钥匙也写了库');
    assert.ok(Buffer.compare(bytes, fs.readFileSync(file)) === 0, '无钥匙时把密码库覆盖了');
    assert.ok(new SecureStore(dir, crypto.randomBytes(32)).load('PRIVATE').length === 0,
      '[control] 换一把钥匙解不开，不该读出来');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  console.log('\n[9] 视频嗅探：分类护栏与展示名');
  const { classify, displayName, durationLabel } = require('../src/main/media/sniffer');

  await acheck('清单类（m3u8/mpd）标成不可播，直链按后缀判 Chromium 能不能原生放', () => {
    assert.deepEqual(classify('https://x/a.m3u8', 'xmlhttprequest', ''), { format: 'HLS', kind: 'hls', playable: false });
    assert.deepEqual(classify('https://x/a.mpd', 'other', ''), { format: 'DASH', kind: 'dash', playable: false });
    assert.equal(classify('https://x/a.mp4', 'media', '').playable, true);
    assert.equal(classify('https://x/a.mkv', 'media', '').playable, false);
  });

  await acheck('HLS 分片不进清单：带 video/mp2t 响应头也不能绕过护栏', () => {
    // resourceType 用 Electron webRequest 实际给的那几个字面值（小写）
    assert.equal(classify('https://x/seg1.ts', 'xmlhttprequest', 'video/mp2t'), null);
    assert.equal(classify('https://x/seg1.ts', 'media', 'video/mp2t').format, 'TS', '页面真当媒体元素放的 .ts 该留');
    // [control] 护栏认的是「分片」这件事，不是后缀：路径里没有 .ts 也照样按 mp2t 挡住
    assert.equal(classify('https://x/stream', 'other', 'video/mp2t'), null);
    assert.equal(classify('https://x/clip', 'other', 'video/mp4').format, 'MP4', '[control] 真直链不该被护栏一起挡掉');
  });

  await acheck('时长与片名：不足一分钟也写成 0:SS，片名缺了才退回文件名', () => {
    assert.equal(durationLabel(2), '0:02');
    assert.equal(durationLabel(75), '1:15');
    assert.equal(durationLabel(3725), '1:02:05');
    assert.equal(durationLabel(0), null);
    assert.equal(displayName({ name: '片名', url: 'https://x/a.mp4' }), '片名');
    assert.equal(displayName({ name: '', url: 'https://x/%E8%8A%B1%E5%AD%97.mp4?v=1' }), '花字.mp4');
  });

  /** ===== 10. 稳定性护栏 ===== */
  console.log('\n[10] 稳定性护栏：一处出错不等于整个应用没了');

  const { sendable, safeSend, guardWebRequest } = require('../src/main/diag');

  check('webRequest 护栏：钩子里抛异常也要给 Chromium 一个答复（放行）—— 不回调就是请求永远挂着、页面白屏到超时', () => {
    const calls = [];
    const fn = guardWebRequest('t', () => { throw new Error('规则解析炸了'); });
    fn({ url: 'https://x/1' }, (r) => calls.push(r));
    assert.deepStrictEqual(calls, [{}]);
  });

  check('webRequest 护栏：钩子忘了回调，收尾按放行', () => {
    const calls = [];
    guardWebRequest('t', () => { /* 什么都没回 */ })({}, (r) => calls.push(r));
    assert.deepStrictEqual(calls, [{}]);
  });

  check('webRequest 护栏：钩子答过一次后兜底不再答第二次（回调只能有一次）（control）', () => {
    const calls = [];
    guardWebRequest('t', (details, reply) => reply({ cancel: true }))({}, (r) => calls.push(r));
    assert.deepStrictEqual(calls, [{ cancel: true }]);
  });

  check('安全 send：窗口/文档先没了或 send 自己抛，一律换成 false，不能把事件回调带下去', () => {
    const winLike = (o = {}) => ({
      isDestroyed: () => !!o.winGone,
      webContents: o.wcGone ? null : { isDestroyed: () => false, send: () => { if (o.throwOnSend) throw new Error('Object has been destroyed'); } },
    });
    assert.strictEqual(sendable(null), false);
    assert.strictEqual(safeSend(undefined, 'x', 1), false);
    assert.strictEqual(safeSend(winLike({ winGone: true }), 'x', 1), false, '窗口正在销毁');
    assert.strictEqual(safeSend(winLike({ wcGone: true }), 'x', 1), false, '文档已经没了');
    assert.strictEqual(safeSend(winLike({ throwOnSend: true }), 'x', 1), false, 'send 半路抛了');
    assert.strictEqual(safeSend(winLike(), 'x', 1), true, '[control] 活窗口要真的发出去，不能全判成 false');
  });

  check('远端快照字段乱来（字符串当数组、条目不是对象）：不抛，且好的那条照样入库', () => {
    const store = tmpStore();
    const stats = applySnapshot(store, {
      version: 2,
      deviceName: '手机',
      spaces: {
        MAIN: {
          bookmarks: '我不是数组',
          history: [null, 42, '也不是对象', { id: 'good', url: 'https://ok.example.com', title: '好的那条', visitedAt: 5, visitCount: 1 }],
          passwords: 'junk',
        },
      },
      scripts: { id: '我也不是数组' },
    });
    assert.ok(store.listHistory().some((h) => h.id === 'good'), '[control] 坏条目不能把好的那条一起带下去');
    assert.strictEqual(stats.history, 1);
  });

  check('远端脚本条目的 matches/grants 是字符串数组：护栏不能把它们当成「不是对象」全滤掉（control）', () => {
    const store = tmpStore();
    applySnapshot(store, {
      deviceName: '手机',
      scripts: [{ id: 's9', name: 'demo', matches: ['*://*/*'], grants: ['GM_SET_VALUE', 'BOGUS_X'], source: '// ==UserScript==', runAt: 'DOCUMENT_START', updatedAt: 5 }],
    });
    const sc = store.getScript('s9');
    assert.deepStrictEqual(sc.matches, ['*://*/*']);
    assert.deepStrictEqual(sc.grants, ['GM_SET_VALUE'], '合法 grant 要留下，非法的滤掉');
  });

  check('远端快照整包不是对象：全 0 的 stats，本地库一条都没被动过（control）', () => {
    const store = tmpStore();
    store.upsertBookmark({ id: 'keep', title: '本机书签', url: 'https://keep.example.com', createdAt: 1, updatedAt: 1 });
    for (const bad of [null, undefined, '字符串', 42, true]) {
      const stats = applySnapshot(store, bad);
      assert.deepStrictEqual([stats.bookmarks, stats.history, stats.scripts], [0, 0, 0]);
    }
    assert.strictEqual(store.listBookmarks().length, 1);
  });

  await acheck('同步服务：畸形请求与本机合并失败都不把进程带下去（control：之后正常请求照旧通）', async () => {
    const net = require('net');
    const http = require('http');
    const store = tmpStore();
    store.upsertBookmark({ id: 'pc1', title: '本机', url: 'https://pc.example.com', createdAt: 1, updatedAt: 1 });
    const server = new SyncServer({
      port: 28791,
      deviceId: 'pc-1',
      deviceName: 'PC',
      getSnapshot: () => buildSnapshot(store, { deviceId: 'pc-1', deviceName: 'PC' }),
      onDelta: () => { throw new Error('本机合并就是要炸'); },
      log: () => {},
    });
    const port = await server.start();
    try {
      // 连上就灌垃圾字节 + 立刻断开：对端可能是扫描器，也可能是半开的连接
      await new Promise((resolve) => {
        const sock = net.connect(port, '127.0.0.1', () => sock.write('GARBAGE not http\r\n\r\n'));
        sock.on('close', resolve);
        sock.on('error', resolve);
        setTimeout(() => { sock.destroy(); resolve(); }, 1500);
      });

      assert.ok(await client.healthCheck('127.0.0.1', port), '畸形请求之后 /health 还要能答');
      const snap = await client.pullSnapshot('127.0.0.1', port, 'phone-1');
      assert.ok(!snap.error, '正常信封拉取不受畸形请求影响');
      assert.ok(snap.snapshot.spaces.MAIN.bookmarks.some((b) => b.id === 'pc1'), '[control] 正常请求拿得到数据');

      // 本机合并异常必须是「对端看得见失败」，不能报成推送成功
      const pushed = await client.pushSnapshot('127.0.0.1', port, 'phone-1', {
        version: 2, deviceId: 'phone-1', deviceName: '手机', timestamp: Date.now(),
        spaces: { MAIN: { bookmarks: [{ id: 'pb1', title: '手机书签', url: 'https://phone.example.com', folder: null, createdAt: 1, updatedAt: 999 }], history: [], passwords: [] }, PRIVATE: { bookmarks: [], history: [], passwords: [] } },
        scripts: [],
      });
      assert.strictEqual(pushed.ok, undefined, '本机合并炸了要回 5xx，不能让手机以为推成功了');

      const raw = await new Promise((resolve, reject) => {
        const req = http.request({ port, method: 'POST', path: '/delta' }, (res) => {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.end('{这不是 JSON');
      });
      assert.strictEqual(raw.status, 400, '坏 JSON 是对端的锅，回 400 而不是把异常抛给 route 外面');
      assert.strictEqual(JSON.parse(raw.body).ok, false);

      // 半途断开的 body：不能留一条永远不结束的 Promise 吊在服务里
      await new Promise((resolve) => {
        const req = http.request({ port, method: 'POST', path: '/delta' }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
        req.on('error', () => {});
        req.write('{"deviceName":"半截');
        req.destroy();
        setTimeout(resolve, 800);
      });
      assert.ok(await client.healthCheck('127.0.0.1', port), '断开一半的推送之后服务还活着');

      // 快照构建本身炸了（坏文件/内存不足）也要有明确答复，而不是把请求吊死
      const sick = new SyncServer({ port: 28792, deviceId: 'pc-2', deviceName: 'PC', getSnapshot: () => { throw new Error('本地库读不出来'); }, onDelta: () => {}, log: () => {} });
      const sickPort = await sick.start();
      try {
        const r = await client.pullSnapshot('127.0.0.1', sickPort, 'phone-1');
        assert.ok(r.error, '拉取方看到的是失败而不是挂住');
        assert.ok(await client.healthCheck('127.0.0.1', sickPort), '[control] 快照构建失败不影响服务本身');
      } finally {
        await sick.stop();
      }
    } finally {
      await server.stop();
    }
  });

  await acheck('服务重复 stop 不会卡住退出（close 只能 resolve 一次）', async () => {
    const s = new SyncServer({ port: 28793, getSnapshot: () => ({}), onRemoteSnapshot: () => {}, log: () => {} });
    await s.start();
    await s.stop();
    await s.stop();
    assert.ok(true);
  });

  await acheck('坏文件自愈：主文件被截断 → 挪成 .corrupt 留档、用上一份 .bak 恢复，一条不丢', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-corrupt-'));
    const file = path.join(dir, 'bookmarks.json');
    const defaults = { items: [] };
    const s1 = new JsonStore(file, defaults);
    s1.data.items.push({ id: 'keep', title: '保留的书签', url: 'https://keep.example.com', createdAt: 1, updatedAt: 1 });
    s1.saveNow();
    assert.strictEqual(fs.existsSync(`${file}.bak`), false, '[control] 首份文件没有旧版本可备份，不该凭空造一个 .bak');
    s1.data.items.push({ id: 'v2', title: '第二条', url: 'https://v2.example.com', createdAt: 1, updatedAt: 1 });
    s1.saveNow();
    assert.ok(fs.existsSync(`${file}.bak`), '第二次落盘要把上一份留成 .bak');

    // 模拟写一半断电：主文件只剩半截 JSON，上一份 .bak 还是好的
    fs.writeFileSync(file, '{"items":[{"id":"half","tit', 'utf8');
    const s2 = new JsonStore(file, defaults);
    assert.deepStrictEqual(s2.data.items.map((b) => b.id), ['keep'], '要回上一份 .bak（少一条，但比清空强），而不是停在默认值');
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('bookmarks.json.corrupt-')), '坏的那一份得留着，删掉等于替用户决定这份数据不要了');

    // [control] 恢复出来的这一轮必须还能写：写进去的东西重开得见，自愈不能只读不写
    s2.data.items.push({ id: 'new', title: '新的', url: 'https://new.example.com', createdAt: 2, updatedAt: 2 });
    s2.saveNow();
    const s3 = new JsonStore(file, defaults);
    assert.deepStrictEqual(s3.data.items.map((b) => b.id).sort(), ['keep', 'new']);
  });

  await acheck('没有 .bak 的坏文件：按默认值起步但绝不抛，原始字节仍留在磁盘上', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-corrupt2-'));
    const file = path.join(dir, 'history.json');
    fs.writeFileSync(file, '这不是 JSON', 'utf8');
    const s = new JsonStore(file, { items: [] });
    assert.deepStrictEqual(s.data.items, []);
    const left = fs.readdirSync(dir).filter((f) => f.startsWith('history.json.corrupt-'));
    assert.strictEqual(left.length, 1, '隔离出来的那一份要能找得到');
    assert.strictEqual(fs.readFileSync(path.join(dir, left[0]), 'utf8'), '这不是 JSON', '隔离不能改字节');
  });

  await acheck('读不出（被占用/是目录）时标成只读：这一轮拒写，绝不把「读不到」写成「这台机器上没数据」', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-sealed-'));
    const file = path.join(dir, 'bookmarks.json');
    fs.mkdirSync(file); // 路径上是个目录：readFileSync 必抛 EISDIR，等价于「读不出」
    const s = new JsonStore(file, { items: [] });
    assert.strictEqual(s.sealed, true);
    s.data.items.push({ id: 'x' });
    s.saveNow();
    assert.ok(fs.existsSync(file) && fs.readdirSync(file).length === 0, '[control] 目录没被写成文件，一个字节都没动');
  });

  check('历史只长不剪会把落盘与内存一起拖死：超上限裁到 HISTORY_LIMIT', () => {
    const store = tmpStore();
    const items = store.historyStore(SPACE_MAIN).data.items;
    for (let i = 0; i < 10300; i++) items.unshift({ id: `h${i}`, url: `https://x/${i}`, title: 't', visitedAt: i, visitCount: 1 });
    store.pruneHistory(SPACE_MAIN);
    assert.strictEqual(store.historyStore(SPACE_MAIN).data.items.length, 10000);
  });

  console.log(`\n测试结束：${passed} 项通过，exitCode=${process.exitCode || 0}`);
  // 不强杀进程：等 keep-alive 连接自然关闭，避免 Windows 下 libuv 退出断言
  process.exitCode = process.exitCode || 0;
})();
