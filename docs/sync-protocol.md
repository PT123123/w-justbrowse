# JustBrowse 局域网同步协议 v1

Android 端实现：`A-JustBrowse/core/sync`（Kotlin/Ktor）；PC 端实现：`W-JustBrowse/src/main/sync`（Node）。
两端字段、语义、加解密完全对齐，可互通。

## 1. 服务发现（mDNS）

- 服务类型：`_shellsync._tcp`（bonjour/NSD 注册 `type=shellsync`）
- 服务名：Android 为 `JustBrowse`；PC 为 `<主机名>（PC · JustBrowse）`
- 默认端口：`8765`（被占用时 PC 顺延至 8774，mDNS 广播实际端口）

## 2. HTTP 端点

| 方法 | 路径 | 请求体 | 响应 |
|---|---|---|---|
| GET | `/health` | — | `200` 任意 JSON |
| POST | `/pairing` | `PairingRequest` | 错码 `403` + `PairingResponse{ok:false}`；对码 `200 {ok:true}` |
| GET | `/snapshot` | — | `200 SyncResponse{ok:true, snapshot}` |
| POST | `/push` | `SyncSnapshot` | `200 SyncResponse{ok:true}` |

配对码：6 位数字，服务端启动时随机生成并在 UI 展示（两端展示码必须等于校验码）。

## 3. JSON 结构（camelCase，解析端 ignoreUnknownKeys）

```jsonc
// SyncSnapshot
{
  "version": 1,
  "deviceId": "设备唯一 id（Android=ANDROID_ID，PC=首次随机 UUID）",
  "deviceName": "展示名",
  "timestamp": 1728700000000,
  "bookmarks": [ { "id", "title", "url", "folder": null, "createdAt", "updatedAt" } ],
  "history":   [ { "id", "url", "title", "visitedAt", "visitCount" } ],
  "scripts":   [ { "id", "name", "namespace", "description", "version",
                   "matches": [], "grants": ["GM_SET_VALUE", ...],
                   "runAt": "DOCUMENT_START|DOCUMENT_END|DOCUMENT_IDLE",
                   "source", "enabled", "updatedAt" } ],
  "settings": {},              // v1 预留，两端都不读写
  "vault": null                // VaultBlob | null
}
```

- id 均为字符串（UUID）；时间均为 epoch 毫秒。
- 快照携带历史条数上限 5000（Android `observeRecent(5000)`）。
- `PairingRequest = { deviceId, deviceName, pairingCode }`。

## 4. 合并算法（Last-Write-Wins，不删除）

按 id 分组，两端各自执行（对端数据只进不出）：

| 集合 | 本地缺失 | 双方都有 |
|---|---|---|
| 书签 | 写入本地 | `updatedAt` 新者胜 |
| 历史 | 写入本地 | `visitedAt` 新者胜，且 `visitCount = max(两端)` |
| 脚本 | 写入本地 | `updatedAt` 新者胜 |
| 密码 | vault 解密后写入 | 同 id 按 `updatedAt`，按 `origin` 域名后缀匹配填充 |

## 5. 密码 Vault（VaultCipher v1）

```
key        = PBKDF2-HmacSHA256(passphrase(UTF-8), salt(16B 随机), iterations=150000, 256bit)
ciphertext = AES-256-GCM(key, iv(12B 随机), tag=128bit)   // 密文||tag 拼接后整体 Base64(标准)
明文       = PasswordSync 列表的 JSON 字节
```

```jsonc
// VaultBlob
{ "formatVersion": 1, "kdfSalt": "b64", "kdfIterations": 150000,
  "iv": "b64", "ciphertext": "b64", "itemCount": 3, "senderDeviceName": "..." }
```

- 口令不持久化、不传输；每次导出重新随机 salt/iv。
- 接收端未配置口令 → 跳过密码并在 UI 提示；口令错误 → GCM 校验失败并提示。
- 兼容性已验证：Node 加密 → JDK 解密、JDK 加密 → Node 解密（见 `test/protocol.test.js`，使用与 Android 相同的 JDK crypto provider）。

### 快照里没有空间字段

协议 v1 不区分「主空间 / 独立空间」。Android 端按当前所在空间取数，所以手机在独立空间时，独立空间的历史/书签/密码会跟着同步出去。PC 端把 `snapshot.js` 的构建与应用全部钉在 `SPACE_MAIN`：无论界面当前停在哪个空间，同步只搬主空间的数据，独立空间不出本机（详见 [spaces-and-dark-mode.md](spaces-and-dark-mode.md)）。要真正区分，得给快照加 `space` 字段并让两端同时认——那是协议 v2 的事。

## 6. PC 端实现对照

| Android（core/sync） | PC（src/main/sync） |
|---|---|
| `SyncServer.kt`（Ktor Netty） | `server.js`（node:http） |
| `SyncClient.kt`（OkHttp） | `client.js`（fetch，10s 超时） |
| `NsdDiscovery.kt`（Android NSD） | `discovery.js`（bonjour-service） |
| `LwwMerge.kt` | `lww.js` |
| `VaultCipher.kt` | `vault.js` |
| `SyncSnapshotProvider.kt` | `snapshot.js` |
| `RealSyncController.kt` + `SyncViewModel.kt` | `controller.js` + 渲染层同步页 |
