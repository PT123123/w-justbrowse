# JustBrowse 局域网同步协议 v2

Android 端实现：`A-JustBrowse/core/sync`（Kotlin/Ktor）；PC 端实现：`W-JustBrowse/src/main/sync`（Node）。
两端字段、语义、加解密完全对齐，可互通。互操作由 PC 端 `test/protocol.test.js` 用真实 JDK 双向验证。

## 0. v2 相对 v1 的变化（2026-11）

| | v1 | v2 |
|---|---|---|
| 同步模式 | 手动「发送端/接收端」一次性快照 | **实时双向**：连接时全量对账，本地变更 debounce 2.5s 增量推送 |
| 传输加密 | 书签/历史/脚本**明文** HTTP；仅密码库走口令 vault | **全通道加密**：所有数据端点走 AES-256-GCM 信封 |
| 配对 | 每次同步都要输配对码 | **无配对**：设备发现彼此即自动同步（用户拍板：防明文即可，混淆级加密） |
| 空间 | 无 space 字段；PC 钉死主空间，Android 随当前空间漂移 | 快照带 `spaces`：主空间/独立空间各自成块，两端都同步，各自有开关 |
| 密码同步 | 需两端输相同口令，vault 加密 | 无口令：密码明文进加密信封整体传输，落盘仍是各自加密（Keystore / DPAPI） |
| v1 端点 | — | 明文 `GET /snapshot`、`POST /push` 返回 `426`，提示两端升级 |

## 1. 服务发现（mDNS）

- 服务类型：`_shellsync._tcp`（bonjour/NSD 注册 `type=shellsync`）
- 服务名：Android 为 `JustBrowse`；PC 为 `<主机名>（PC · JustBrowse）`
- 默认端口：`8765`（被占用时两端都向上顺延至 8774，mDNS 广播实际端口）
- NSD/mDNS 只给地址；设备身份（deviceId）与版本由 `/health` 确认

## 2. HTTP 端点

| 方法 | 路径 | 请求体 | 响应 |
|---|---|---|---|
| GET | `/health` | — | 明文 `HealthInfo{app:'justbrowse', protocolVersion:2, deviceId, deviceName}` |
| POST | `/snapshot` | **信封** `{}` | **信封** `{ok, snapshot}` |
| POST | `/delta` | **信封** `{snapshot}` | **信封** `{ok}` |
| GET | `/snapshot`（v1 旧） | — | `426` 提示升级 |
| POST | `/push`（v1 旧） | 明文快照 | `426` 提示升级 |

所有数据端点的请求与响应都是信封；解不开/时间戳过期/缺 from 分别回 `403/401/400`。

## 3. 加密（双端对齐，PC crypto.js ⇄ Android SyncCrypto.kt）

```
key  = SHA-256(内嵌常量 seed)                       —— 32B，两端 App 自带
信封 = { v:2, from: deviceId, ts: epochMs, iv: b64(12B), data: b64(AES-256-GCM 密文||tag) }
AAD  = UTF-8(`${from}|${ts}`)                       —— 绑定发送者与时间戳
```

- **设计定位（用户拍板）**：防明文传输的**混淆级加密**，不是严格保密。不需要配对码、不需要用户交互——
  密钥由两端 App 内嵌的同一个 `KEY_SEED` 派生（seed 在 `crypto.js` / `SyncCrypto.kt` 中逐字节一致，
  两端都有单测锁定它）。这层保证：局域网抓包看不到明文、数据被篡改会被 GCM 挡下；
  但拿到 App 源码即可解，**别把它当秘密通道**。
- 防重放：接收端校验 `ts` 漂移 ≤ 10 分钟。
- 改 seed = 换了一套混淆：新旧版本互不通，两端必须同步改。

### 密码的处理

密码以 `PasswordSync` 明文字段放进加密信封整体传输（通道已加密）。接收端落库前经各自本机加密：
Android 用 Keystore 逐条加密（PasswordCrypto），PC 用 DPAPI 派生密钥整库落盘（SecureStore）。
远端空密码条目跳过，不洗掉本地。

## 4. JSON 结构（camelCase，解析端 ignoreUnknownKeys）

```jsonc
// SyncSnapshot v2
{
  "version": 2,
  "deviceId": "设备唯一 id（Android=ANDROID_ID，PC=首次随机 UUID）",
  "deviceName": "展示名",
  "timestamp": 1728700000000,
  "spaces": {
    "MAIN":    { "bookmarks": [...], "history": [...], "passwords": [...] },
    "PRIVATE": { "bookmarks": [...], "history": [...], "passwords": [...] }
  },
  "scripts": [ /* 油猴脚本两端全局共享，不分区 */ ]
}
```

- 单空间块：`bookmarks[{id,title,url,folder,createdAt,updatedAt}]`、`history[{id,url,title,visitedAt,visitCount}]`、`passwords[{id,origin,title,username,password,createdAt,updatedAt}]`
- 快照携带历史条数上限 5000（Android `observeRecent(5000)` / PC `HISTORY_SYNC_LIMIT`）

### 空间开关

主空间/独立空间各自有同步开关（默认开）：Android 存 `SettingsDataStore(syncSpaceMain/syncSpacePrivate)`，
PC 存 `settings.json(syncSpaceMain/syncSpacePrivate)`。关掉的空间：构建快照不含该空间，
应用远端快照时也跳过该空间。

## 5. 实时同步引擎（两端对称）

```
App 启动 → 引擎自启（settings.syncAuto 可关）
  ├─ HTTP 服务（端口 8765 顺延） + mDNS 注册/发现
  ├─ 心跳 30s：探测已知设备（mDNS 候选 + 设备表记录的地址）
  │    └─ /health 对上 v2 设备 → 自动记住（自动信任）→ ensureConnected
  ├─ ensureConnected（双向全量对账，幂等 LWW，自愈）：
  │    push 全量 → pull 全量 → 合并入库；失败指数退避（30s → 5min）
  ├─ 在线对端每 10min 再做一次全量对账（兜底）
  └─ 本地数据一变（store 变更钩子 / Room DAO flow）
       → debounce 2.5s → 对每台在线对端 POST /delta（只带水位之后的数据）
```

- **增量水位**：每对端每空间每类别记录 `watermark = max(updatedAt/visitedAt)`（历史用 visitedAt，
  其余用 updatedAt；脚本全局 `GLOBAL:scripts`）。推送成功后才推进水位；失败不推进，重连后自动补推。
- **回声抑制**：远端数据落库触发的本端变更 1.5s 内不回推（Android），PC 靠幂等空增量自然截断。
- **忽略设备**：用户在同步页可忽略一台设备——自动发现不连、收推都丢弃、UI 标灰；
  恢复时立刻双向全量对账，补上忽略期间漏掉的数据。
- **手动添加设备**：mDNS 被挡/跨网段时手输对端 IP（端口留空自动扫 8765-8774），PC `sync:addPeer` /
  Android `addPeer(host, port)`。
- Android 引擎随 App 进程存活（无前台服务，被系统杀掉即停，下次打开自动补全量）；PC 随主进程。

## 6. 合并算法（Last-Write-Wins，不删除）

按 id 分组，两端各自执行（对端数据只进不出）：

| 集合 | 本地缺失 | 双方都有 |
|---|---|---|
| 书签 | 写入本地（保留本地图标与排序位） | `updatedAt` 新者胜 |
| 历史 | 写入本地 | `visitedAt` 新者胜，且 `visitCount = max(两端)` |
| 脚本 | 写入本地 | `updatedAt` 新者胜 |
| 密码 | 写入本地（空密码跳过） | 同 id 按 `updatedAt` 新者胜 |

畸形输入护栏：远端列表字段类型不对/条目缺 id 一律归一化丢弃，单类失败不连累其他类。

## 7. PC 端实现对照

| Android（core/sync） | PC（src/main/sync） |
|---|---|
| `SyncServer.kt`（Ktor Netty） | `server.js`（node:http） |
| `SyncClient.kt`（OkHttp） | `client.js`（fetch） |
| `NsdDiscovery.kt`（Android NSD） | `discovery.js`（bonjour-service） |
| `SyncCrypto.kt`（内嵌 seed → AES-GCM 信封） | `crypto.js` |
| `SyncPeerStore.kt`（已知设备 + 水位，普通 JSON） | `peerstore.js` |
| `SyncSnapshotProvider.kt`（双空间快照） | `snapshot.js` |
| `LwwMerge.kt`（含密码合并） | `lww.js` |
| `RealSyncController.kt` + `SyncViewModel.kt` | `controller.js` + 渲染层同步页 |

互操作验证：`W-JustBrowse/test/protocol.test.js`（Node ⇄ 真实 JDK，`test/interop/SyncCryptoTool.java`
与两端同 seed 同算法）；Android 侧单测 `core/sync/src/test/.../SyncCryptoTest.kt`。

## 8. 手测要点（v2）

1. 两端各升级、连同一 Wi-Fi、都开着 App → 30s 内自动互相发现并接上（无需任何输入）
2. 一端改书签 → 约 2.5s 内另一端出现
3. 一端在独立空间记密码/书签 → 另一端独立空间出现（两端开关都开）
4. 关掉一端「独立空间」开关 → 对端推来也不落库，也不再推出去
5. 忽略一台设备 → 该设备断开且数据不再互通；恢复 → 立即双向对账补齐漏掉的
6. 旧版（v1）对端 → 明确报「对端版本过旧，请两端升级」
7. 局域网抓包：/snapshot、/delta 的请求与响应体应是 Base64 密文（除 /health 外无明文数据）
