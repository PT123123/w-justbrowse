# JustBrowse PC（Windows 版）

JustBrowse 浏览器的 Windows 端 —— Electron 套壳实现，与 Android 版（`../A-JustBrowse`）**同一套局域网同步协议**，书签 / 历史 / 油猴脚本 / 密码可双向互通。

> Android 版仓库：`<USER_HOME>\project\A-JustBrowse`（GitHub：PT123123/a-justbrowse）

## 功能对应关系

| 能力 | Android | Windows PC |
|---|---|---|
| 多标签浏览 | WebView 每 Tab 一实例 | Electron `WebContentsView` 每 Tab 一视图 |
| 主页导航 + 常用站点 | 同一份 DefaultSites | 同一份 DefaultSites（27 个站点） |
| 搜索引擎 | 谷歌/必应/DuckDuckGo/百度 | 相同四选一，相同模板 |
| 书签 / 历史 | Room | JSON 存储（字段语义一致，按 URL 去重 + visitCount） |
| 密码管理 | Keystore 加密落盘 | 机器密钥文件 AES-GCM 落盘 |
| 油猴脚本 | 自研 GM 桥（SharedPreferences 存值） | 隔离世界注入 + IPC GM 桥（JSON 存值） |
| 广告过滤 | EasyList 子集 + CSS 注入 | 同一子集语义 + 同一份内置兜底规则 + 可拉取完整 EasyList |
| 深色模式 | SYSTEM/LIGHT/DARK + AMOLED | 相同枚举 + `nativeTheme` |
| **局域网同步** | Ktor Server + NSD + LWW | **Node HTTP + mDNS(bonjour) + LWW（协议 1:1）** |
| 独立空间 | PIN/生物识别 + 独立库 | 暂未实现（无痕标签页替代） |

## 数据互通（核心）

两端使用相同协议，手机和电脑连**同一个 Wi-Fi** 即可同步：

- **发现**：双方都以 mDNS 服务类型 `_shellsync._tcp` 广播与搜索；也支持手动输入 IP。
- **配对**：服务端展示 6 位配对码，连接方输入校验（`POST /pairing`，错码 403）。
- **同步**：`GET /snapshot` 拉取、`POST /push` 推送，JSON 快照 + Last-Write-Wins 逐条合并（书签/脚本比 `updatedAt`，历史比 `visitedAt` 且取 `max(visitCount)`）。合并不删除，清空本机不影响对端。
- **密码**：快照中只以「口令派生密钥加密的 vault」传输——PBKDF2-HmacSHA256(15 万次) + AES-256-GCM，两端输入相同口令即可互解（已用 JDK 与 Node 双向互解测试验证）。

### 使用步骤

**电脑 ← 手机（把手机数据拉到电脑）**
1. 电脑：菜单 → 局域网同步 → 「搜索局域网设备」；
2. 手机：JustBrowse → 设置 → 局域网同步 → 「作为发送端启动」，记下配对码；
3. 电脑：在发现的设备里点「连接」，输入手机的配对码 → 「⬇ 拉取并合并」。

**手机 ← 电脑（把电脑数据推给手机）**
1. 电脑：同步页 → 「作为发送端启动」，页面会显示配对码；
2. 手机：局域网同步 → 「搜索设备」→ 找到 `xxx（PC · JustBrowse）` → 输入电脑上的配对码 → 「拉取并合并」；
3. 反向把电脑数据推给手机：电脑连接手机后点「⬆ 推送到远端」。

**同步密码**：任意一端打开「同步密码库」开关（可点「生成口令」），两端输入相同口令后再拉取/推送。

> 首次启动同步时 Windows 防火墙会弹窗，请允许 Node/Electron 的局域网（专用网络）访问，否则手机连不上。

## 开发

```bash
npm install          # 已配置 npmmirror（.npmrc），Electron 二进制走国内镜像
npm start            # 启动浏览器
npm test             # 协议兼容性测试（LWW / 快照 / vault / HTTP 端点 / 规则匹配）
npm run dist         # 打包 NSIS 安装包（dist/JustBrowse-Setup-x.y.z.exe）
```

冒烟测试（免手动）：

```bash
# 启动即截图主页 + 同步页后退出
JB_SMOKE=out.png npx electron .
# 额外：启动同步服务 15s（外部可 curl 端点）+ 打开真实网页
JB_SMOKE=out.png JB_SMOKE_SERVER=1 JB_SMOKE_URL=https://example.com npx electron .
```

## 目录结构

```
src/main/
  main.js             入口与装配
  tabs.js             TabManager（WebContentsView 标签 + 快捷键 + 右键菜单 + 密码填充）
  store.js            JSON 数据存储（书签/历史/脚本/GM 值/设置，原子写入）
  securestore.js      密码落盘加密（机器密钥 + AES-GCM）
  ipc.js              IPC 总线（渲染层 ↔ 主进程）
  downloads.js        下载管理
  adblock/            EasyList 子集引擎 + webRequest 拦截 + CSS 注入
  userscripts/        @match 解析 + GM 桥 preload（隔离世界注入）
  sync/               局域网同步（server / client / mDNS 发现 / LWW / vault / 控制器）
src/renderer/         chrome UI（标签条/地址栏/主页/历史/书签/密码/脚本/同步/设置/下载）
assets/filters/       内置兜底过滤规则（与 Android DefaultRules 一致）
test/                 协议兼容性测试 + JDK↔Node vault 互解工具
```

## 已知限制

- `unsafeWindow`：Electron 双世界隔离下拿不到页面真实 `window`，提供的是隔离世界视图（Android 端为单世界，可直达）。
- 「启用 JavaScript」开关只对之后新开的标签生效（Chromium 限制）。
- DRM 视频（Netflix 等）需要 Widevine，未内置。
- Android 端脚本是内存态（重启即空），PC 端是持久化的；从 PC 推送脚本到手机后，手机侧需保持进程存活才有效。
- GM 值（GM_setValue 的数据）不在同步协议内，两端各自存储。

## 与 Android 端的协议变更记录

本次为打通 PC 互通，在 Android 仓库补了两处（不影响既有功能）：

1. `RealSyncController.startServer` 现在生成配对码并暴露 `serverPairingCode`，UI 展示码 = 服务端校验码（原先两者各自随机，配对必失败）。
2. `applyRemoteSnapshot` 补上书签/历史/脚本的 LWW 合并（原先只处理密码 vault，其余是 TODO 直接丢弃）。
