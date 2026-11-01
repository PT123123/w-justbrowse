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
| 密码管理 | Keystore 加密落盘 | 主密钥（DPAPI 包裹，绑当前 Windows 登录）+ AES-GCM 落盘 |
| 油猴脚本 | 自研 GM 桥（SharedPreferences 存值） | 隔离世界注入 + IPC GM 桥（JSON 存值） |
| 广告过滤 | EasyList 子集 + CSS 注入 | 同一子集语义 + 同一份内置兜底规则 + 可拉取完整 EasyList |
| 深色模式 | SYSTEM/LIGHT/DARK + AMOLED，默认跟随系统 | 相同枚举 + `nativeTheme`，**出厂默认 DARK**；另有「网页强制深色」（CSS 反相，两层：document-start 早期反相 + 智能判定），默认开 |
| **局域网同步** | Ktor Server + NSD + LWW | **Node HTTP + mDNS(bonjour) + LWW（协议 1:1）** |
| **独立空间** | PIN/生物识别 + 独立库 + MULTI_PROFILE | **已实现**：`persist:private` 会话 + 独立历史/书签/密码库（**这三份密文落盘**，钥匙绑当前 Windows 登录），脚本与广告过滤共享；进空间两档验证——默认「跟随 Windows 登录」不再要第二个口令，也可以改成应用内 PIN（PBKDF2 21 万轮，明文不落盘；Windows Hello 走 PowerShell 桥，可用时在验证框里给按钮）；**冷启动恢复的独立空间标签在验证通过前一个都不加载**，切换与开新标签都不许跨空间 |
| 「启用 JavaScript」 | `WebSettings.javaScriptEnabled` | 桌面端没有对应开关，改成给标签挂 CDP（`Emulation.setScriptExecutionDisabled {value:true}`）；关掉后 DevTools/密码填充/深色的智能判定让路，油猴脚本与广告过滤照旧 |
| **资源嗅探下载** | `VideoSniffer` + `VideoSniffSheet` | **已实现**：`onHeadersReceived` 认清单与直链（HLS/DASH/mp4-webm 直链/`video/*`）+ 页面层扫 `video`/`audio` 补片名、封面、时长；顶栏 🎬 计数 → `jb://videos` 那一页可播放／交系统播放器／下载（带原标签会话）／复制链接；HLS 分片与 `blob:` 一律不进清单 |
| 从其他浏览器导入 | 无（Android 靠系统文件） | **已实现**：读 Brave/Chrome/Edge/Chromium/Vivaldi/Opera 的 `Bookmarks`(JSON) 与 `History`(SQLite)，或任意浏览器导出的书签 HTML；落在当前空间那一份库里。密码只认对方「导出密码」的 CSV——`Login Data` 里的口令值是应用绑定加密（v20），第三方解不开也不去解 |

空间与深色的设计取舍、与 Android 的三处有意差异、实测数字见 [docs/spaces-and-dark-mode.md](docs/spaces-and-dark-mode.md)；导入的三条通道、只读 SQLite 子集解析器与真环境数字见 [docs/browser-import.md](docs/browser-import.md)；视频嗅探为什么必须走网络层、护栏次序、拿不到手的那三类见 [docs/media-sniffing.md](docs/media-sniffing.md)；一处出错之后会是什么样（日志、必回调护栏、坏文件自愈、崩溃恢复、前台标签要真的在画）见 [docs/stability.md](docs/stability.md)。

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

真环境验收（`npm run smoke`，免手动）：起一个真实 Electron，`--user-data-dir` 指到临时沙箱，本地起站发「白底/黑底/开关」双臂页，用 CDP 通过 `jbi` 桥驱动，**172 项断言**逐条量数字并截图，产物落 `.smoke/<时间戳>/`（`results.json` + PNG + 两轮主进程日志）。跑两轮进程：第二轮换新沙箱、预先钉好 PIN 与「上次开着的标签」，专测冷启动有没有把没验证过的独立空间页面加载出来。隐藏标签没有 CDP 页面目标，这类判定改看它自己落盘的分库历史（独立空间那份是密文，取证要走同一把登录钥匙解开读，并且配一条「进来之后确实读得到」的 control 自证）；每条取证通道都配一条 control 自证，control 红就当场中止。设置页每条开关都有开/关双臂（图片、DNT、缩放、广告过滤、搜索引擎、强制深色×关脚本、视频嗅探），只有需要点原生对话框的「询问下载位置」没有。嗅探那一节用本地站点发的靶页（2 秒真 H.264 直链 + `fetch` 出来的 `.m3u8` + 带 `video/mp2t` 响应头的分片 + 一个 `blob:` 元素）取证，另配一条没有视频的对照页；「清单里没有分片」这一条由站点记账证明分片请求确实出过门，剪贴板那一条走 PowerShell 从操作系统读回（界面里的 `navigator.clipboard.readText()` 要窗口聚焦，冒烟期间拿不到）、封面那一小块单独截下来数中心像素（夹具因此是一张纯色 PNG，1×1 透明 GIF 跟「图没加载」在像素上分不出来），下载则先指到沙箱里的目录再比字节数——真环境门一律不许往用户的 `下载` 目录和真实 profile 里写东西。起进程前先验 CDP 端口是空的——端口被上一轮跑剩的 electron 占着时，拿到的每个「目标」都来自那个旧实例。识别锁这一路只走应用内 PIN 与 Hello 可用性查询，不会弹系统验证窗。跑完会比对 `%APPDATA%\JustBrowse` 的快照，沙箱没隔离住直接判失败。截图用 [tools/pngstats.js](tools/pngstats.js) 解像素，「黑不黑、字看不看得见」是数出来的不是看出来的。

另有两把专门的真环境门：`node tools/import-probe.js`（19 项，导 Brave 档案 + 空间不串）、`node tools/keyring-probe.js`（13 项，跨进程真 DPAPI：钥匙取到/迁移/包裹串改一个字节就解不开）。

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
  diag.js             诊断与兜底（日志落盘、uncaught 继续跑、安全 send、webRequest 必回调）
  tabs.js             TabManager（WebContentsView 标签 + 快捷键 + 右键菜单 + 密码填充）
  store.js            JSON 数据存储（书签/历史/脚本/GM 值/设置，原子写入 + `.bak` + 坏文件隔离；独立空间那几份走密文）
  dpapi.js            DPAPI 桥（PowerShell P/Invoke，主密钥绑当前 Windows 登录）
  keyring.js          主密钥 + HKDF 子密钥 + AES-256-GCM 信封（独立空间落盘加密）
  securestore.js      密码落盘加密（同一把主密钥 + AES-GCM；取不到钥匙就只读不写）
  spacelock.js        独立空间验证锁（两档：跟随 Windows 登录 / 应用内 PIN；Hello 经 PowerShell 桥）
  ipc.js              IPC 总线（渲染层 ↔ 主进程）
  media/sniffer.js    页面视频嗅探（网络层认地址 + 页面层补片名/封面/时长，清单只在内存跟着标签走）
  downloads.js        下载管理（目录可在设置里指定，默认系统「下载」）
  darkmode/           网页强制深色（document-start 早期反相 + 智能判定，照 Android DarkModeInjector）
  adblock/            EasyList 子集引擎 + webRequest 拦截 + CSS 注入
  userscripts/        @match 解析 + GM 桥 preload（隔离世界注入，兼负早期反相）
  sync/               局域网同步（server / client / mDNS 发现 / LWW / vault / 控制器）
src/renderer/         chrome UI（标签条/地址栏/主页/历史/书签/密码/脚本/同步/设置/下载）
assets/filters/       内置兜底过滤规则（与 Android DefaultRules 一致）
tools/                真环境验收脚本（smoke.js + pngstats.js 像素取数）
test/                 协议兼容性测试 + JDK↔Node vault 互解工具
docs/                 同步协议、空间与深色模式、视频嗅探、稳定性这一层的设计记录
```

## 已知限制

- `unsafeWindow`：Electron 双世界隔离下拿不到页面真实 `window`，提供的是隔离世界视图（Android 端为单世界，可直达）。
- 「启用 JavaScript」靠给标签挂 CDP（`Emulation.setScriptExecutionDisabled`，参数名是 `value`）实现：拨下去立刻对所有标签生效、拨回来也一样，但被挂上的那个标签**开不了开发者工具**，`executeJavaScript` 跑不动 → 密码自动填充填不进（如实报失败），强制深色的「站点本来就暗」智能判定失效（暗色站点会被反成浅底）。油猴脚本、广告过滤、早期反相样式都不受影响（走隔离世界与 `insertCSS`）。关脚本的标签上「网页强制深色」这个开关只能**当场撤掉**反相（撤走 CDP 的 DOM 域删节点），**加回来要重新加载那个页面** —— Chrome 130 的 CDP 没有「插节点又不跑脚本」的命令（`DOM.insertAdjacentHTML` 实测 `-32601 wasn't found`）。数字与边界见 [docs/spaces-and-dark-mode.md](docs/spaces-and-dark-mode.md#三启用-javascript-开关)。
- 设置页每个开关都有真环境断言（图片/DNT/缩放/广告过滤/搜索引擎/强制深色×关脚本/视频嗅探），只有「询问下载位置」没有：它要点原生保存对话框，而本项目不做桌面 UI 自动化。核对表与取证通道见 [docs/spaces-and-dark-mode.md](docs/spaces-and-dark-mode.md#四设置开关逐条核对)。
- DRM 视频（Netflix 等）需要 Widevine，未内置。视频嗅探因此拿不到 DRM 站点的可播地址；HLS/DASH 只给到**清单本身**（不做分片合并），`blob:`/`data:` 那类页面内对象地址一律不收。见 [docs/media-sniffing.md](docs/media-sniffing.md)。
- 嗅探清单**不落盘、也不同步**（同步协议里没有这一项）：换页、关标签、重启就没了，手机那边也不会收到它。
- Android 端脚本是内存态（重启即空），PC 端是持久化的；从 PC 推送脚本到手机后，手机侧需保持进程存活才有效。
- GM 值（GM_setValue 的数据）不在同步协议内，两端各自存储。
- **同步固定读写主空间**：协议里没有空间字段，独立空间的历史/书签/密码不出本机（Android 端是「当前在哪个空间就同步哪个空间」，这点 PC 有意更严）。
- **「跟随 Windows 登录」这一档防不了坐在你电脑前的人**：只要这个账户登着，独立空间就能进、里面就看得见。它防的是拷走 `%APPDATA%\JustBrowse`、拔盘、换 Windows 账户 —— 那些情况下拿到的只是解不开的密文。要连登录着的会话也挡住，就去设置页改成 PIN。
- **换 Windows 账户就读不回独立空间**（设计如此）：主密钥是 DPAPI 的 CurrentUser + 应用熵，别的账户解不开；这时私密库会被标成「解不开」，界面如实报、**一律拒写**，不会拿空库盖掉你的数据。
- 0.1.x 升上来时，那份明文老密钥没有直接删，改名躺在 `%APPDATA%\JustBrowse\secret.key.plain-old`（迁移按「先隔离再确认」的规矩走）。**只要它还在，读到这个目录的人就不需要 DPAPI**：确认书签/历史都能正常打开后自己删掉它，删了不影响任何功能。
- **拿不到 Windows 登录口令**：本机实测 `LogonUser` 对空密码与任意密码都返回 1326（这台机器是 passwordless 的微软账户登录，压根没有可比对的 Windows 密码），所以「用 win 的用户密码验一下」这条路在应用里走不通，落成了上面那档。
- 独立空间的 Windows Hello 只能「请求」，不能保证弹出：本机实测 `Available` 但 `RequestVerificationAsync` 60s 挂住、屏幕无窗口（非打包进程调 WinRT `UserConsentVerifier` 的不可靠处）。所以系统验证做成验证框里的可选按钮，PIN 才是必选路径。
- PIN 忘了没有找回途径：只能删 `%APPDATA%\JustBrowse\space-lock.json` 解锁（数据不丢，锁没了）。取消口令验证这一动作本身要先输对现在的 PIN。
- 导入别的浏览器数据时**密码只能走对方「导出密码」的 CSV**：Windows 上 Chromium 系把 `Login Data` 里的口令值做成应用绑定加密（前缀 `v20`，本机 Brave 4 条全是、Edge 347 条里 334 条），`Local State` 里那把 DPAPI 钥匙只对应旧版 `v10`，拿它解 `v20` 实测 4 条全部 GCM tag 校验失败 —— 硬绕这一层属于绕锁，不做。书签与历史是直读的（`Bookmarks` JSON / `History` 的 `urls` 表），只读不写。细节与真环境数字见 [docs/browser-import.md](docs/browser-import.md)。
- 强制深色是 CSS 反相：站点自己的半透明黑色遮罩会被反成浅灰（知乎登录弹窗那类），这是 CSS 方案的固有代价。
- **广告过滤与图片开关的兜底是「放行」**：三条 `webRequest` 钩子内抛异常时统一回 `callback({})`，因为钩子不答话那条请求就永远挂着（比漏拦一条广告严重得多）。代价是规则本身坏了等于没拦 —— 坏没坏看设置页的拦截计数，它不归零也不涨就是没在拦。
- **网页崩了之后「重新加载」最多试三趟**（退避 1.2 秒、2.4 秒）：崩掉的那一页 Chromium 自己还会重试两趟，抢在那段里发导航会被顶掉（实测 `ERR_FAILED (-2)`）。三趟都不成就停在错误页上，日志里写着每一趟的结果；实测门里那一轮走了三趟、约 4 秒装回来。
- **落盘撞 `EBUSY`（杀软或索引正在读那个文件）的重试没法在门里注入**：0/60/180ms 内联重试 + 5 秒后再试一次这一条，只在离线门里用假错误量过；真机上的表现要等真撞上才知道。
- **跑真环境门期间桌面上会浮出一个 JustBrowse 窗口**：像素取证前门会把被测窗口置顶（`SetWindowPos(HWND_TOPMOST)`，不改尺寸不抢焦点）。因为窗口被别的程序整个盖住时，Windows 的遮挡判定会让 Chromium 把整窗当看不见、停止出帧，`Page.captureScreenshot` 于是永不回包（不是截到空图）—— 不置顶就是随机卡住。
- 打包后没有控制台，唯一的现场是 `%APPDATA%\JustBrowse\logs\main.log`（超 2MB 轮转成 `.old` 一代），关于页有「打开日志」按钮。

## 与 Android 端的协议变更记录

本次为打通 PC 互通，在 Android 仓库补了两处（不影响既有功能）：

1. `RealSyncController.startServer` 现在生成配对码并暴露 `serverPairingCode`，UI 展示码 = 服务端校验码（原先两者各自随机，配对必失败）。
2. `applyRemoteSnapshot` 补上书签/历史/脚本的 LWW 合并（原先只处理密码 vault，其余是 TODO 直接丢弃）。
