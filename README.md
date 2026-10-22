# JustBrowse PC（Windows 版）

JustBrowse 浏览器的 Windows 端 —— Electron 套壳实现，与 Android 版（`../A-JustBrowse`）**同一套局域网同步协议**，书签 / 历史 / 油猴脚本 / 密码可双向互通。

> Android 版仓库：[PT123123/a-justbrowse](https://github.com/PT123123/a-justbrowse)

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
| 深色模式 | SYSTEM/LIGHT/DARK + AMOLED，默认跟随系统 | 相同枚举 + `nativeTheme`，**出厂默认 DARK**；另有「网页强制深色」（CSS 反相，两层：document-start 早期反相 + 智能判定），默认开 |
| **局域网同步** | Ktor Server + NSD + LWW | **Node HTTP + mDNS(bonjour) + LWW（协议 1:1）** |
| **独立空间** | PIN/生物识别 + 独立库 + MULTI_PROFILE | **已实现**：`persist:private` 会话 + 独立历史/书签/密码库，脚本与广告过滤共享；进空间要验证（应用内 PIN：PBKDF2 21 万轮，明文不落盘；Windows Hello 走 PowerShell 桥，可用时在对话框里给按钮）；**冷启动恢复的独立空间标签在验证通过前一个都不加载**，切换与开新标签都不许跨空间 |
| 「启用 JavaScript」 | `WebSettings.javaScriptEnabled` | 桌面端没有对应开关，改成给标签挂 CDP（`Emulation.setScriptExecutionDisabled {value:true}`）；关掉后 DevTools/密码填充/深色的智能判定让路，油猴脚本与广告过滤照旧 |

空间与深色的设计取舍、与 Android 的三处有意差异、实测数字见 [docs/spaces-and-dark-mode.md](docs/spaces-and-dark-mode.md)。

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

入口统一走 [justfile](justfile)（`just --list` 看全部；实现仍在 npm scripts 里）：

```bash
just install         # 装依赖（已配置 npmmirror，.npmrc，Electron 二进制走国内镜像）
just run             # 启动浏览器（直接跑源码，无需构建）
just test            # 协议兼容性测试（LWW / 快照 / vault / HTTP 端点 / 规则匹配）
just smoke           # 真环境验收（起真 Electron + CDP 驱动，量识别锁、Cookie/历史隔离与深色实拍）
just dist            # 打包 NSIS 安装包（dist/JustBrowse-Setup-x.y.z.exe）
```

免安装部署（这台机器实际走的一条）：`npm run dist` 之后把 `dist\win-unpacked\` 整目录拷进 `C:\workshop\w-justbrowse-<版本号>\`，双击其中的 `JustBrowse.exe` 即便携版 —— 数据目录仍是 `%APPDATA%\JustBrowse`，不用装 NSIS 包，也不用签名。

真环境验收（`npm run smoke`，免手动）：起一个真实 Electron，`--user-data-dir` 指到临时沙箱，本地起站发「白底/黑底/开关」双臂页，用 CDP 通过 `jbi` 桥驱动，**104 项断言**逐条量数字并截图，产物落 `.smoke/<时间戳>/`（`results.json` + PNG + 两轮主进程日志）。跑两轮进程：第二轮换新沙箱、预先钉好 PIN 与「上次开着的标签」，专测冷启动有没有把没验证过的独立空间页面加载出来。隐藏标签没有 CDP 页面目标，这类判定改看它自己落盘的分库历史；每条取证通道都配一条 control 自证，control 红就当场中止。设置页每条开关都有开/关双臂（图片、DNT、缩放、广告过滤、搜索引擎、强制深色×关脚本），只有需要点原生对话框的「询问下载位置」没有。起进程前先验 CDP 端口是空的——端口被上一轮跑剩的 electron 占着时，拿到的每个「目标」都来自那个旧实例。识别锁这一路只走应用内 PIN 与 Hello 可用性查询，不会弹系统验证窗。跑完会比对 `%APPDATA%\JustBrowse` 的快照，沙箱没隔离住直接判失败。截图用 [tools/pngstats.js](tools/pngstats.js) 解像素，「黑不黑、字看不看得见」是数出来的不是看出来的。

老的内嵌钩子（在应用进程内截图退出）仍然可用：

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
  spacelock.js        独立空间验证锁（PIN：PBKDF2 盐+哈希；Windows Hello 经 PowerShell 桥）
  ipc.js              IPC 总线（渲染层 ↔ 主进程）
  downloads.js        下载管理
  darkmode/           网页强制深色（document-start 早期反相 + 智能判定，照 Android DarkModeInjector）
  adblock/            EasyList 子集引擎 + webRequest 拦截 + CSS 注入
  userscripts/        @match 解析 + GM 桥 preload（隔离世界注入，兼负早期反相）
  sync/               局域网同步（server / client / mDNS 发现 / LWW / vault / 控制器）
src/renderer/         chrome UI（标签条/地址栏/主页/历史/书签/密码/脚本/同步/设置/下载）
assets/filters/       内置兜底过滤规则（与 Android DefaultRules 一致）
tools/                真环境验收脚本（smoke.js + pngstats.js 像素取数）
test/                 协议兼容性测试 + JDK↔Node vault 互解工具
docs/                 同步协议、空间与深色模式设计记录
```

## 已知限制

- `unsafeWindow`：Electron 双世界隔离下拿不到页面真实 `window`，提供的是隔离世界视图（Android 端为单世界，可直达）。
- 「启用 JavaScript」靠给标签挂 CDP（`Emulation.setScriptExecutionDisabled`，参数名是 `value`）实现：拨下去立刻对所有标签生效、拨回来也一样，但被挂上的那个标签**开不了开发者工具**，`executeJavaScript` 跑不动 → 密码自动填充填不进（如实报失败），强制深色的「站点本来就暗」智能判定失效（暗色站点会被反成浅底）。油猴脚本、广告过滤、早期反相样式都不受影响（走隔离世界与 `insertCSS`）。关脚本的标签上「网页强制深色」这个开关只能**当场撤掉**反相（撤走 CDP 的 DOM 域删节点），**加回来要重新加载那个页面** —— Chrome 130 的 CDP 没有「插节点又不跑脚本」的命令（`DOM.insertAdjacentHTML` 实测 `-32601 wasn't found`）。数字与边界见 [docs/spaces-and-dark-mode.md](docs/spaces-and-dark-mode.md#三启用-javascript-开关)。
- 设置页每个开关都有真环境断言（图片/DNT/缩放/广告过滤/搜索引擎/强制深色×关脚本），只有「询问下载位置」没有：它要点原生保存对话框，而本项目不做桌面 UI 自动化。核对表与取证通道见 [docs/spaces-and-dark-mode.md](docs/spaces-and-dark-mode.md#四设置开关逐条核对)。
- DRM 视频（Netflix 等）需要 Widevine，未内置。
- Android 端脚本是内存态（重启即空），PC 端是持久化的；从 PC 推送脚本到手机后，手机侧需保持进程存活才有效。
- GM 值（GM_setValue 的数据）不在同步协议内，两端各自存储。
- **同步固定读写主空间**：协议里没有空间字段，独立空间的历史/书签/密码不出本机（Android 端是「当前在哪个空间就同步哪个空间」，这点 PC 有意更严）。
- 独立空间的 Windows Hello 只能「请求」，不能保证弹出：本机实测 `Available` 但 `RequestVerificationAsync` 60s 挂住、屏幕无窗口（非打包进程调 WinRT `UserConsentVerifier` 的不可靠处）。所以系统验证做成对话框里的可选按钮，应用内 PIN 才是必选路径。
- PIN 忘了没有找回途径：只能删 `%APPDATA%\JustBrowse\space-lock.json` 解锁（数据不丢，锁没了）。
- 强制深色是 CSS 反相：站点自己的半透明黑色遮罩会被反成浅灰（知乎登录弹窗那类），这是 CSS 方案的固有代价。

## 与 Android 端的协议变更记录

本次为打通 PC 互通，在 Android 仓库补了两处（不影响既有功能）：

1. `RealSyncController.startServer` 现在生成配对码并暴露 `serverPairingCode`，UI 展示码 = 服务端校验码（原先两者各自随机，配对必失败）。
2. `applyRemoteSnapshot` 补上书签/历史/脚本的 LWW 合并（原先只处理密码 vault，其余是 TODO 直接丢弃）。
