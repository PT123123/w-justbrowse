# 独立空间与默认深色（PC 0.2.0）

对应 Android 端的 `SpaceId { MAIN, PRIVATE }`（`core/sync`、`core/data`）。这页记录 PC 侧的落地方式、和 Android 的三处有意差异、一个在桌面端只能靠 CDP 实现的开关、设置页每条开关的实测核对，以及关键数字。

## 一、两个空间

| | 主空间 MAIN | 独立空间 PRIVATE |
|---|---|---|
| Chromium 会话 | `persist:main` | `persist:private` |
| Cookie / localStorage / 登录态 | 各自独立，互不可见 | 同左 |
| 历史 | `history.json`（明文） | `history-private.json`（**密文**，见第五节） |
| 书签 | `bookmarks.json`（明文） | `bookmarks-private.json`（**密文**） |
| 密码 | `passwords.bin` | `passwords-private.bin`（同一把主密钥） |
| 油猴脚本库、广告过滤、设置 | 全局共享，两个空间都用同一份 | 同左 |
| 标签 | 属于某个空间，**两个空间二选一**：切换时把离开那一边的标签整批销毁（页面进程一起关，后台不会继续播放） | 同左 |

- 顶栏最左边的胶囊按钮就是空间开关（`主空间` / `🔒 独立空间`），悬停文字里写明「切换会关掉这边几个标签」，末尾按当前档位写明「· 要输 PIN」或「· 跟着 Windows 登录」；点它切过去时 chrome 会整体换成紫色调，一眼看得出当前在哪个空间。它写的是「我在哪个空间」，不是「点这里去哪儿」——想找一行「独立空间」的人看不见它，所以菜单 `⋮` 里也挂了一项写动作的入口（在主空间写「🔒 进入独立空间」，在独立空间写「切回主空间」），走的是同一条 `space:switch`，该验的那一步一样不少。目前没有快捷键。设置页「独立空间」卡片管两档验证与 Hello，并把主密钥来源与 Hello 的原始状态显示出来。
- **冷启动总在主空间**（与 Android 一致）。上次开着的标签按空间分开恢复：主空间那批直接建出来；独立空间那批只记在 `open-tabs.json` 里，由 `tabManager.pendingRestore` 挂着——徽标数得出「独立空间还有 N 个标签」，但**验证进来之前一个页面都不加载**，没验证就不该有网页在跑。`space:switch` 放行才 `takePendingRestore()` 把那些标签建出来；被拒或用户取消，队列原样留着，下次进来照样恢复。期间任何一次 `persistTabs()` 都连同待恢复条目一起写回，不会把这次留下的东西抹掉。
- **换空间只认 `space:switch`**：`tabs:activate` 碰到不属于当前空间的标签直接 return，既不换空间也不换活动标签——否则「切个标签」就是一条绕锁的后门；`createTab` 也因此只把同空间的标签切到前台，别空间的强制留在后台。右键菜单、快捷键、`window.open`、`GM_openInTab` 开出来的标签都跟着来源标签的空间与无痕属性走（独立空间的脚本不许把页面开回主空间），`GM_openInTab` 传相对地址时按来源页 URL 解析。
- 独立空间是**持久**的，这点和无痕不同：无痕标签用非持久会话 `jb-incognito`，关掉就没了；独立空间的 Cookie、历史、密码都落盘。两个维度正交——独立空间里也能开无痕标签。
- 老数据不用迁移：主空间沿用旧文件名。

### 与 Android 的差异 1：同步只读写主空间

Android 的快照协议里没有空间字段，谁当前在哪个空间就同步哪个空间——独立空间的历史/书签/密码会顺着局域网跑到对端去。PC 侧把 `sync/snapshot.js` 的构建与应用全部钉死在 `SPACE_MAIN`，同步页上明写着「同步固定读写主空间」。独立空间的数据不出本机。

### 独立空间的识别锁（`src/main/spacelock.js`）

Android 用「系统锁屏/生物识别优先、应用内 PIN 兜底」守卫独立空间（`SpaceControllerImpl.kt` + `PasswordAuthActivity.kt`）。PC 端把「验证」做成**两档**，`space-lock.json` 里的 `mode` 决定走哪档：

- **`FOLLOW_LOGIN` 跟随 Windows 登录（出厂默认）**：进独立空间不再要第二个口令，`space:switch` 不交凭证就放行。闸门不在口令上，而在主进程启动时从 DPAPI 取的那把主密钥上（第五节）——取到说明「就是这个 Windows 账户登着」，取不到（换过账户、密钥文件被清）就直接拒，并在界面上写「这台机器的 Windows 登录钥匙取不到，请改用 PIN」，这时候数据本来也解不开。
  **代价明写在设置页卡片上**：别人用你这台**已经登录着**的电脑打开浏览器，照样进得去、照样看得见。这一档防的是拷走资料目录、拔盘、换账户，不防「人就坐在你登录着的机器前」。要连这个也挡住，就自己改成 PIN 档。
- **`PIN` 应用内口令**：随机 16B 盐 + PBKDF2-HMAC-SHA256（210000 轮、32B），与 Android `PBEKeySpec(pin, salt, 210_000, 256)` 逐参数对齐；比对用 `crypto.timingSafeEqual`；最短 4 位（同 `BrowserViewModel.setupPrivatePin`）；明文永不落盘，只写 `space-lock.json` 里的盐与哈希。派生走异步 `crypto.pbkdf2`，21 万轮不能同步跑，否则主进程卡住几百毫秒。
- **每一次「动锁」都要先证明知道现在的 PIN**：改 PIN 要、从 PIN 降回跟随登录也要（`removePin`）。不然「改设置」和「关设置」都成了绕锁的后门。忘了没法找回——没有备用邮箱、没有恢复码，重设只能删掉 `space-lock.json`（数据仍在，只是锁没了）。
- **每次进独立空间都要验证**（PIN 档下），不留会话缓存；切回主空间不验证；冷启动总在主空间——三条都与 Android 一致。
- **老文件没有 `mode` 字段**（0.1.x 写的 `space-lock.json`）：只要落盘里有 PIN 哈希就一律按 PIN 档，认不出的值也同样推断——**绝不因为读不到 mode 就静默降级成「不问就进」**。这条是 0.2.0 加默认值时踩出来的：构造器里的 `mode: FOLLOW_LOGIN` 默认值会把「字段缺失」遮成「用户选了跟随登录」，红的是别人早就设过的 PIN。
- **Windows Hello**：Electron 调不到 WinRT，用 PowerShell 桥请求 `UserConsentVerifier`（`-EncodedCommand` 传脚本，避开引号与编码坑）。可用性默认缓存 60s，设置页有「重新检测」，界面把状态原值写进 `data-hello-state`。Hello 只在 PIN 档的验证框里做成一个按钮。

### 与 Android 的差异 2：系统验证不自动弹，只给按钮

Android 上 `BiometricPrompt` 一定看得见。PC 这边不行：本机 `CheckAvailabilityAsync` 返回 `Available`，但 `RequestVerificationAsync` 发出去后 **60s 挂住不返回、屏幕没有出任何窗口**（非打包进程调这个 API 的已知不可靠处）。所以点空间徽标时不替用户去等一个可能不来的系统框——一律先弹应用内对话框，Hello 可用时里面多一个「用 Windows Hello 验证」按钮，想试才点；任何失败（不可用 / 取消 / 超时 / 桥自己跑不起来）都只是把原因写在框里，然后回到 PIN。PIN 这条路永远可用。


## 二、默认深色

出厂默认值改两处：`themeMode: 'DARK'`、`forceDarkPages: true`。前者管自己的界面，后者管**别人的网站**。

强制深色是 CSS 反相，两层：

1. **document-start 早期反相**：`userscripts/gm-preload.js` 同步问主进程要一份配置（`jb:early-dark`），拿到就往 `<html>` 插 `<style id="jb-dark" data-jb-early>`，白底闪烁从源头掐掉。`<html>` 上另留一个 `data-jb-dark-early` 标记——反相样式被撤掉时它会留下，用来分清「判成本来就暗 → 撤」和「根本没注入」；主进程看到「有标记、没样式」就不再插回来（否则深色站的 SPA 路由/前进后退会在切换那一瞬被量成浅色，整页白闪），只有用户手动换主题/改设置才带着 `readd` 允许重加。深色站的自我纠正也在这一层：每帧（rAF）加 120ms 定时器兜底看一眼 html/body 底色，站点自己一刷黑就立刻撤掉，不等主进程——被遮挡/后台标签里 rAF 不跑，定时器那一份照样管用；4 秒后转 1 秒一次的慢速守卫一直到 30 秒（腾讯视频详情页的深色底是 7 秒后才刷上的，只靠属性观察看不到样式表变化）。头 6 秒还额外采 5×5（最多 250ms 一次、门槛比主进程更严：平均亮度 < 0.1 且至少 10 个有效点），专治「html/body 全透明、正文却整屏是黑」的站——爱奇艺详情页就是整屏一个黑色 div，只判根/body 要等主进程 dom-ready 才撤，那 700ms 里黑页被反成一整屏白（实测白帧亮度 0.90，补上采样后 0.15）。新视图的初始 `about:blank` 不反相，但会先铺 `#1b1d21`，首个页面提交前不露白。
2. **智能判定**：`darkmode/injector.js` 在 `dom-ready`、`did-stop-loading`、`did-navigate-in-page` 各跑一次。站点自己声明了暗色 `color-scheme`、`html` 画布刷成了深色（body 没再盖一层浅色，抖音这类）、或 5×5 采样到的背景平均亮度 < 0.2，就撤掉反相还它本色。判定前先把底色**沿祖先链按 alpha 合成**：腾讯视频整页是 `rgba(255,255,255,.08)` 的卡片叠在 `#141414` 上，只看颜色值会算成纯白，深色站就被判成浅色、反相再也撤不掉（实测残留 26 秒以上）。判不出来（视图没排版 / 有效采样点 < 6）时**保持现状**：已经撤掉的不再加回来，也绝不中途露白——否则深色站的 SPA 路由跳一下就会被反成浅色（抖音实测：加载完成时已撤，13 秒时路由一跳又被加回）。每次判定后还排 0.5s / 1.5s / 3.5s 三轮**只撤不加**的补救，专门收拾晚到的深色主题。
3. 图片/视频/画布/SVG/iframe 二次反相还原，颜色亮度不变。
4. **全屏播放器**：视频全屏时 `<video>` 被拉满整个视口，片源的黑边属于它自己的内容，`video{invert}` 会把黑边翻成白（B 站实测全屏平均亮度 0.566、近一半像素是亮的）。对「含 video 的全屏元素」再反一次抵消祖先滤镜，同时把里面媒体/CSS 的二次反相关掉——黑边回到黑、画面颜色也正常（只反容器不关 video，画面会被多反一次而偏色，实测整片发蓝）。只挑含 `video` 的，文章/图片全屏仍跟着整页变深。代价是全屏里站点的浅色侧栏（B 站弹幕列表）会恢复成站点原色，不再被压暗。
5. **网页视图底布**：`WebContentsView.setBackgroundColor` 跟着强制深色开关同步（暗 `#1b1d21` / 亮 `#ffffff`），两次文档之间、新标签第一帧到来之前露出的是暗底而不是白块；`nativeTheme` 更新与设置切换都会重刷已存在的视图。

### 与 Android 的差异 3：不给自己写背景色

Android 的 `DARK_CSS` 除滤镜外还带 `html{background:#121212}`、`body{background:#121212}`。桌面 Chromium 上这条会把整页打平：根元素的背景会传播到画布，而 `filter` 连画布一起反，`#121212` 反成 `#EDEDED` 浅底，配上同样被反成 `#EEE` 的黑字——实拍 1,143,472 像素里暗像素 0 个、对比边界 0 条，字完全看不见。

所以 PC 的 `DARK_CSS` 只下滤镜，背景让站点自己的白底去反成黑底。另外补了一条 Android 不需要、PC 必需的护栏：`window.innerWidth/innerHeight < 16`（视图还没排版）时一律判「量不准」并保持现状，否则 `elementFromPoint` 全采样不到，会被误判成「黑页」把反相撤掉。

## 三、「启用 JavaScript」开关

Android 的 WebView 有现成的 `WebSettings.javaScriptEnabled`；Chromium 桌面端没有会话级开关，Electron 只有一条路：给那个标签挂 CDP，发 `Emulation.setScriptExecutionDisabled`。

- **参数名是 `value`**，不是旧文档里的 `scriptExecutionDisabled`。本机 Chrome 130 传后者被协议校验拒绝：`Invalid parameters` + `Failed to deserialize params.value - BINDINGS: mandatory field missing`。后半句才是答案，而 `wc.debugger` 只把 `message` 透上来，`data` 字段要用裸 WebSocket 的 CDP 客户端才看得见——这条 bug 就是这么定位的。
- 新标签第一次导航前渲染进程还没起来，这条命令的 ack 回不来（实测 3s 超时），但消息会在帧建好时投递，所以「先发命令、再导航」依然拦得住页面脚本。`ensureView` 因此最多陪它等 1.2s，等不到也照常导航，不能把标签卡死。
- 页面已经加载完再设也管用：设完那一瞬间起，主进程对同一个标签的 `executeJavaScript` 直接 reject（实测密码填充那条路当场返回 `false`）。开关拨回来 = detach，覆盖立即失效，同一个标签重新加载页面脚本就恢复（不需要重启、不需要建新标签）。

关掉之后的边界（四条全部实测，设置页那段说明就照这几条写）：

| 还在工作 | 用不了 |
|---|---|
| 油猴脚本 —— 跑在 preload 的隔离世界，不吃页面脚本 | 开发者工具 / 右键「检查元素」—— 调试器名额被这条命令占着，界面直接说明原因 |
| 广告过滤的 cosmetic 规则 —— 走 `insertCSS`，不需要脚本 | 密码自动填充 —— `executeJavaScript` 会 reject；填充的返回值如实报 `false`，浮条说「这个标签关了 JavaScript」，不再谎报「已填充」 |
| 网页强制深色的早期反相样式 —— 同样是 preload 插进 `<html>` 的 | 强制深色的「站点本来就暗」智能判定 —— 采样要跑脚本。关脚本时看暗色站点会被反成浅底，要么别关脚本，要么顺手关掉「网页强制深色」 |

取证坑一条：调试器被主进程占着的标签，外部 CDP 客户端截到的是**没画过的一帧**（实拍 `meanLum=1`、`minLum=maxLum=1`、`contrastEdges=0`，纯白空帧，并不表示页面是白的）。所以这一臂的黑底不看像素，改问 `DOM.querySelector('#jb-dark[data-jb-early]')` 与 `CSS.getComputedStyleForNode(html)`，读到的仍是 `invert(1) hue-rotate(180deg)`。像素证据由开着脚本的那两臂给。

### 这两个开关叠在一起时，撤反相得改走 CDP

「关掉 JavaScript 后网页强制深色照旧」这句说明原来只说对了一半：样式确实在（preload 插的，不吃页面脚本），但**这个开关拨不动它了** —— 撤样式走的是 `wc.executeJavaScript(REMOVE_SCRIPT)`，而这条路正被脚本开关堵着：拨掉「网页强制深色」（或主题切回浅色）之后，关脚本的标签照旧一片反相，界面却已经写了「关」。和「启用 JavaScript」那条是同一个病：话说了，代码没做。

修法：`remove()` 的 reject 分支改走 CDP 的 DOM 域摘节点（`src/main/darkmode/injector.js` 的 `removeOverlayByCdp()`）—— `DOM.enable` → `DOM.getDocument` → `DOM.querySelector('#jb-dark')` → `DOM.removeNode`，全是节点操作，一行页面脚本都不执行。实测当场生效：`overlay 0`、`<html>` 计算值 `filter: none`。

**加回来这一向做不到**，这是 Chrome 130 的硬边界：CDP 里没有「插节点又不跑脚本」的命令 —— `DOM.insertAdjacentHTML` 直接 `-32601 "'DOM.insertAdjacentHTML' wasn't found"`（`before_end`/`beforeEnd`/`APPEND` 四种写法全试过）。所以关脚本的标签上，重新打开强制深色只在下一次加载由 preload 补上，界面说明与验收门都按这条写（`evaluate()` 的 reject 分支因此什么都不做：样式在就维持，不在就等重载，绝不中途露白）。

用 `insertCSS`/`CSS.addRule` 绕是更坏的选择：那条路的 key 与 DOM 里那个 `<style>` 节点会变成两套状态，`removeOverlayByCdp` 摘不掉 insertCSS 的注入，反而更容易把页面永久锁在反相状态。

坑记录：这一臂最初把协议错误 `catch` 掉了没吐出来，所以「加了没生效」完全看不出来，只表现为「这个开关在这类标签上就是没反应」。现在那句 catch 会 `console.warn('[dark] CDP 撤反相样式失败: ...')`。

## 四、设置开关逐条核对

「启用 JavaScript」那条空开关是上一轮查出来的（界面上说了，代码里没做）。这一轮把设置页每一条都对到实现，每条都在真环境量一个**不依赖页面脚本**的数字 —— 因为最可疑的取证方式恰恰是让被测页面自己报告。

| 开关 | 落地在哪 | 取证通道 | 实测（2026-10-22） |
|---|---|---|---|
| 载入图片 | `tabs.js setupSession()` 里那条统一的 `onBeforeRequest`：`resourceType === 'image'` 直接 `cancel` | 本地站点按 arm 记账 —— 请求出不出门由**服务端**说了算，页面自己没参与 | 开着：`imgon` 在 **139 ms** 内被站点收到；关着：等 4000 ms（约 29 倍）站点侧**一个请求都没有**；拨回：`imgback` 收到 |
| Do Not Track | 同上的 `onBeforeSendHeaders` 加/删 `DNT: 1` | 站点把收到的头原样印进静态 HTML，CDP 只读那个 `<div>` | 开着 → 站点收到 `1`；关掉 → `ABSENT` |
| 页面缩放 | `ipc.js settings:set` 遍历所有标签 `setZoom(id, value/100)`；`ensureView` 建新标签时也带上 | 页面 `devicePixelRatio` = 屏幕 DPR × `zoomFactor` | 1 → **1.5**（`dpr 1.5`）→ 新建标签一建出来就是 1.5 → 拨回 100% 回到 1 |
| 广告过滤总开关 | `adblock.enabled` 读设置，统一 `onBeforeRequest` 的第一条分支 | **同一份规则、同一个端口**，只拨总开关 | 关掉 → `adblock:stats.enabled=false` 且 `/ad.js loaded`；拨回 → 又 `blocked` |
| 默认搜索引擎 | `tabs.js navigate()` 按 key 取模板 + `encodeURIComponent` | 借一个已开的标签：地址栏填一条查询词，读新标签的 URL | BAIDU → `https://www.baidu.com/s?wd=justbrowse%20smoke%20query`；换成 DUCKDUCKGO → `https://duckduckgo.com/?q=justbrowse%20smoke%20query` |
| 深色变体 | `theme:changed` → `document.body.classList.toggle('amoled')`，`--bg` 换成 `#000000`；**只管自己的界面，网页不看它**（与 Android 一致，所以这条不该被当成没生效） | chrome UI 的 `getComputedStyle(document.body).backgroundColor` | DEFAULT `rgb(27, 29, 33)` → AMOLED `rgb(0, 0, 0)` → 拨回又回 `rgb(27, 29, 33)`（加减都验） |
| 询问下载位置 | `downloads.js` 用它决定走 `showSaveDialogSync` 还是直接落盘 | 原生保存对话框，点了才有下一步 | **不进验收门**：真环境里点它要模拟桌面 UI 点击，本项目不做 |

### 量缩放差点选错通道

`window.innerWidth` 看着更直观（缩放就是「同样的窗口宽度塞进更多 CSS 像素」），实测不能用：视图还没排版时它是 `0`，而且这个 `0` **`activate` 救不回、重新加载也救不回**（连打 25 次采样 0/25 命中，属于环境性的偶发，不是本页的 bug）。`devicePixelRatio` 在同一个 0×0 的标签上依然老老实实等于 屏幕DPR × `zoomFactor` —— 所以这一臂只拿 dpr 判，`innerWidth` 留作 detail；control 也只要求 `dpr > 0`。

### 跑冒烟之前先验端口是不是空的

上一轮出过一次「整轮数据都不作数」的事故：`9333` 被**前一轮跑剩的 electron**占着，新起的这个绑不上端口（`electron.log` 里那句 `Cannot start http server for devtools`），而测试脚本照旧去 `127.0.0.1:9333/json/list` 拿目标 —— 拿到的是那个旧实例的。旧实例读的是旧沙箱的 `easylist.txt`，规则里写的是**旧端口**，于是新页面的 `/ad.js` 大摇大摆地 loaded；其余几十条断言则会全部对着那个旧实例量，红得没道理、绿了也没意义。

现在加了三道（都在 `tools/smoke.js`，不碰产品代码）：

1. 起进程前 `whoHolds(CDP_PORT)` —— 端口上有人就直接拒绝，并把 `/json/version` 的 `Browser` 字段打出来，好认出是谁占的；
2. 起进程后 `checkControl`：本轮自己的 `electron.log` 里不许出现 `Cannot start http server for devtools`；
3. 「命中规则的那一条被拦下」从 `check` 提成 `checkControl` —— 规则里写的是本轮那个随机端口，这一条绿了就等于证明**驱动的确是本轮这个实例**，夹具与身份一次自证。

外加一条 18 分钟的看门狗：卡死（等一个永远不来的条件）时强制走收尾流程，别让 electron 挂在后台把端口留给下一轮。杀残留进程一律按 PID 杀（`taskkill /PID <pid> /T /F`），不按镜像名 —— `electron.exe` 这个名字会打到别的应用。

## 五、把数据绑到这台 Windows 登录（`src/main/dpapi.js` + `src/main/keyring.js`）

「独立空间」如果只是换一批 JSON 文件，那拷走资料目录就等于拷走了全部隐私。0.2.0 把独立空间的书签 / 历史 / 密码改成**密文落盘**，钥匙挂在 Windows 登录上。

先说为什么不是「直接拿 Windows 账户密码验一下」—— 本机实测（`jb-cred-probe.ps1`）：

| 试的路 | 读数 |
|---|---|
| `advapi32!LogonUser('<用户名>', 空密码)` | win32 **1326**（用户名或密码不正确） |
| `LogonUser` 填任意密码 | 同样 1326 —— **分不清「空密码」和「密码错」**，验不了 |
| `Get-LocalUser <用户名>` | `PasswordRequired=False`；`DevicePasswordLessBuildVersion=2` |
| `UserConsentVerifier`（Hello） | `Available`，但 `RequestVerificationAsync` 发出去 60s 不返回、屏幕不出窗口（见差异 2） |

这台机器压根没有可供第三方校验的 Windows 口令。应用真能拿到的、只在「这个账户登录着」时打得开的秘密，是 **DPAPI 的 CurrentUser 主密钥**。

四步落地：

1. **取钥匙**（`dpapi.js`）：Electron 里没有 DPAPI，和识别锁一样走 PowerShell —— `Add-Type` 出 `CryptProtectData/CryptUnprotectData` 的 P/Invoke，`-EncodedCommand` 传脚本、数据按 base64 进出，明文密钥一个字都不出这个进程。应用熵固定为 `JustBrowse/space-vault/v1`（改它等于换钥匙环，旧包裹串再也解不开）。落盘只有包裹后的 `secret.dpapi`；0.1.x 那个明文 `secret.key` 就地包裹，原文件**改名**成 `secret.key.plain-old` 留档，不删。
2. **派生子密钥**（`keyring.js`）：HKDF-SHA256，盐 `JustBrowse/private-store/v1`，info `JustBrowse/private/<文件名>` —— 每个私密文件一把自己的子密钥，动一个文件不影响另一个的可读性。加密用 AES-256-GCM，信封 `{jbx:"1", iv, tag, data}`。
3. **读写规则**（`store.js` 的 `JsonStore`）：读到信封就用子密钥解；**解得开才允许写**。解不开（换过 Windows 账户、密钥文件被清）把这一份标成 `sealed`，之后所有写入直接拒并在日志里写原因 —— 绝不拿一个空库盖掉用户的数据。密码库同一条规则：主密钥取不到时 `SecureStore.save` 返回 `false`，不静默造一把新钥匙。
4. **加密范围只有独立空间**。主空间那几份保持明文，因为同步协议里没有空间字段、快照要直接读那一份（差异 1 已经把同步钉死在主空间）。

`node tools/keyring-probe.js`（真 DPAPI，跨进程，2026-10-25）13 项全绿，关键读数：

| 量 | 数字 |
|---|---|
| 全新目录第一次取钥匙 | `source=dpapi-new`，目录里只有 `secret.dpapi`（284 B 包裹串），**没有** `secret.key` |
| 包裹串里搜密钥 | 裸密钥的 base64 搜不到；用 `CryptUnprotectData` 能解回那 32 字节 |
| 换一个 Node 进程再取 | `source=dpapi`，钥匙 sha256 前缀两轮相同（= 重启后还解得开自己的库） |
| 老明文 `secret.key` 迁移 | `source=migrated`，钥匙字节与明文一致；迁移后目录 `[secret.dpapi, secret.key.plain-old]`；第二次读走 `dpapi` |
| 跨进程写读私密 JSON | 磁盘上是 `{"jbx":"1", iv…, tag…, data…}`，搜不到那条 URL；换进程解出来一字不差 |
| 动包裹串一个字节 | `CryptUnprotectData win32=13`（应用熵/密文校验真的在门后） |
| 同一份数据包裹两次 | 两个 blob 不一样（DPAPI 自带随机盐） |

**本机量不到的一条，写在这里不含糊**：「换 Windows 账户就解不开」需要第二个账户真登一次才能取证，手头没有第二台可用于取证的机器，所以它靠的是 DPAPI 的语义保证（CurrentUser + 应用熵两道门），代码这边只负责如实报「主密钥取不到」并拒写。

另一条已知的现实：`%APPDATA%\JustBrowse` 的 ACL 里目前有沙箱用户组的读权限（本机量到的），也就是说**任何本机进程都能读到这些文件** —— 密文落盘正是为这种情况准备的，读到的是解不开的信封。

兜底：DPAPI 真用不了（非 Windows、组策略禁用）时退回原来的明文 `secret.key`，功能不因此失效，但设置页卡片会把来源写出来（`来源：plaintext-fallback`），不假装还在加密。

### 装机后拿真 profile 复跑一遍（2026-10-25 23:21）

不是沙箱，是真 `%APPDATA%\JustBrowse`：启动 `<安装目录>\JustBrowse.exe --remote-debugging-port=9345`，CDP 驱动，然后 `window.close()` 让 `before-quit → flushAll` 正常收尾（`app.exit()` 会跳过这一步，落盘就还是明文）。

| 断言 | 数字 |
|---|---|
| 迁移前 | 私密库两份明文（条数略）、只有 `secret.key` 32 B |
| 钥匙来源 | 第一次读 `source=migrated`（就地包裹），第二次读 `source=dpapi`，`usable: true`，32 字节 |
| 零凭证进独立空间 | `space:switch {target:'PRIVATE'}` 回来 `{space:'PRIVATE', mode:'FOLLOW_LOGIN'}` —— 没输任何东西 |
| 界面读数 | 书签与历史条数对得上，密码 0（书签的 `folder` 仍以「书签栏」开头，导入时补的两层前缀没丢） |
| 关窗后落盘 | 两份文件均变成 `{"jbx":"1"…}` 密文信封，全文搜 `https://` 命中 0 |
| 解回来一字没少 | 同一把登录钥匙解开：条数一致，抽样 URL 与迁移前逐字一致 |
| 主空间没被顺手加密（control） | `bookmarks.json` 里没有 `"jbx"`，还是明文 —— 同步协议要直读它 |
| 目录里剩什么 | `secret.dpapi` + `secret.key.plain-old`（明文旧钥匙按「先隔离」的规矩留着，确认没问题后自己删） |

## 六、实测（2026-10-25 复跑）

`npm run smoke`（`tools/smoke.js`）：起真实 Electron，`--user-data-dir` 指到临时沙箱，本地站发白底/黑底/开关双臂页，CDP 驱动 `jbi` 桥，**116 项断言全绿（2026-10-25）**。另有 `npm test` 46 项离线协议断言（9 项识别锁、5 项密文落盘），`node tools/keyring-probe.js` 13 项真 DPAPI 取证（第五节）。

冒烟分两轮进程：第一轮从头用一遍（两档空间锁、密文落盘、深色、脚本、开关），第二轮换新沙箱、预先钉好 PIN 和「上次开着的标签」，专测冷启动。隐藏（后台）标签没有 CDP 页面目标，所以「加载过没有」这一类判定改看它自己落盘的分库历史文件——独立空间那份现在是密文，取证必须用同一把登录钥匙解开再读（直接 grep 原文件永远「干净」，那条结论就是假的），并配一条「验证进去之后同一通道读得到」的 control 证明窗内确实会写。每条取证通道都配了一条 control 自证，control 红就当场中止，后面的结果不作数。关键数字：

| 断言 | 数字 |
|---|---|
| 白底页反相后（本地双臂页） | `darkShare 0.997`、`meanLum 0.002`、`contrastEdges 928` |
| 黑底页 control（不反相） | `darkShare 0.985`、`contrastEdges 1894` |
| 独立空间白底页反相 | `darkShare 0.997`、`contrastEdges 1115` |
| Cookie 隔离 | 主空间桶只见 `jbmark=main/main2`，独立空间只见 `jbmark=private` |
| 历史分库 | 独立空间历史 1 条（`arm=private`），主空间 2 条（`arm=main`、`/dark`），互不串 |
| 广告过滤跨空间 | 同源同端口三条请求：`/ping.txt loaded`、`/notad.js loaded`、命中规则的 `/ad.js blocked` |
| 油猴脚本跨空间 | 两个空间都跑出 `#gm-ran` |
| 早期注入 | 白底页 `data-jb-early` 在位；黑底页样式被撤但 `<html>` 上留了 `data-jb-dark-early` |
| 跟随登录档（默认，真 Electron 里量） | 主密钥 `keySource=dpapi-new`、`keyError=null`；不交凭证就进 `PRIVATE`；独立空间书签落盘是 `{"jbx":"1", iv, tag, data}`，磁盘上搜不到那条 canary URL；**主空间那份仍是明文**（control：同步协议直接读它） |
| 升到 PIN 档 | 设置页「设置 PIN」弹窗里 2 位被「至少 4 位」挡住且**没写盘**；设成 5 位后 `mode=PIN`、`space-lock.json` 落盘 170 B 带 `"mode": "PIN"`，全文找不到那 5 位明文；不交凭证 → `denied`（`error:"需要验证身份"`）；解锁框里输 2 位 → 「PIN 错误，请重试」，仍停主空间 |
| 降回跟随登录 | 取消口令要先输原 PIN：输错 → 「PIN 错误，请重试」且档位没动（control）；输对 → `mode=FOLLOW_LOGIN`、不交凭证就能进，之前写进独立空间那条 canary 书签**还解得回**（换档没动密文） |
| PIN 档识别锁放人 | 对话框里输对 5 位 PIN → 直接进独立空间、框自动关闭；离开后再进来仍要重验（不留会话缓存，同 Android） |
| Hello 桥（本机真值） | `CheckAvailabilityAsync → Available`；`RequestVerificationAsync` 发出去 60s 挂住不返回，屏幕没有出窗口；关着时卡片直说「已关闭」，重新打开会自己再查一次 |
| 冷启动不越界 | 恢复清单两条（主 1 + 独立 1）→ `tabCountBySpace {MAIN:1, PRIVATE:1}` 数得出，但**解开密文后**独立空间历史里没有那条（`keySource=dpapi`）；直接切被 PIN 拒后依旧没加载；输对 PIN 才建标签、落进自己的 Cookie 桶（`jbmark=coldpriv`），**同一个解密通道随后读得到那一条**（control：窗内确实会写） |
| 跨空间不越界 | 直接 `activate` 独立空间的标签 → 仍停主空间、活动标签没换；主空间后台标签里的脚本 `GM_openInTab` → `MAIN 3→4`、`PRIVATE 2→2`，无痕标签开出来的还是无痕 |
| 关脚本双臂 | 开着：`.../jscheck?arm=on#ran`；关着：停在 `?arm=off`，标题仍是静态的 `js-off`（页面加载了、脚本没跑）；拨回来同一标签重新加载 → `arm=back#ran` |
| 关脚本还在跑的 | `gm-values.json` 里 `js_on`、`js_off` 都在（隔离世界的脚本不受影响）；`#jb-dark[data-jb-early]` 查得到、`<html>` 计算值 `invert(1) hue-rotate(180deg)` |
| 关脚本填密码 | 开着时 `["smoke-user","pw-secret-42"]` 真落进两个 input；关着时 `passwords:fill` 返回 `false` |
| 关脚本 × 强制深色 | control：`overlay 17`、`filter invert(1) hue-rotate(180deg)`；拨掉「网页强制深色」→ `overlay 0`、`filter none`（CDP 摘节点，当场生效）；拨回来 → 当次导航确实加不回（`overlay 0`）；重新加载 → `overlay 67`、滤镜回来了 |
| 载入图片 | 开着 `imgon` 139 ms 到站点；关着等 4000 ms 站点零请求；拨回 `imgback` 到 |
| Do Not Track | 站点侧 `DNT: 1` → 关掉后 `ABSENT` |
| 页面缩放 | `dpr` 1 → 1.5 → 新标签一建出来就 1.5 → 拨回 1 |
| 广告过滤总开关 | 关掉 → `stats.enabled=false` + `/ad.js loaded`；拨回 → `blocked` |
| 默认搜索引擎 | BAIDU `.../s?wd=justbrowse%20smoke%20query` → DUCKDUCKGO `.../?q=...` |
| 深色变体 | `body` 计算背景 `rgb(27, 29, 33)` → AMOLED `rgb(0, 0, 0)` → 拨回原值 |

真站点另测（一次性，网络抖，不进 CI 门）：百度首页 `darkShare 0.986 / contrastEdges 571`，Logo 图片颜色保持原样；知乎登录弹窗页 `darkShare 0.298`（半透明黑色遮罩被反成浅灰，是 CSS 反相的固有代价，文字仍可读）。

### 真站黑暗模式复测（2026-11-20，沙箱 + CDP 时间线/逐帧像素）

15 个站点的 DOM 时间线：浅色站（B 站首页/视频/番剧/搜索、GitHub、知乎、西瓜下载页）`final=true`，反相稳定保留；原生深色站（抖音、YouTube、优酷、爱奇艺、腾讯视频、微博）`final=false`，全部撤掉反相。撤销时刻：抖音 1.8s、优酷 0.7s、腾讯首页 1.2s、爱奇艺 2.0s、YouTube watch 0.5s、微博 3.5s——都是站点自己的深色底到位的时刻，不是固定等待。

视频详情页（从首页点真实链接进去）：腾讯详情（`/x/cover/mzc00200nkevtjv/m4103sdgdgy.html`）0.9s 撤、优酷详情全程未反相、爱奇艺详情 1.0s 撤、B 站番剧页保持反相。逐帧像素：B 站视频 maxLum 0.40、抖音 0.30、YouTube watch 0.04、腾讯详情 0.19，**四站均无 >0.55 的白帧**（修复前腾讯详情 maxLum 0.856）。

返回/前进：抖音 SPA 路由与前进后退不再被主进程插回反相（此前有 0.4–1.9s 回弹）。硬导航（新文档）在抖音上仍有约 0.6s 的「站点深色底晚于首帧」窗口，属反相方案固有代价——同一窗口里站点自己的画面还是白的，反相反而在压白闪。

播放与全屏：B 站/爱奇艺/腾讯/芒果的播放器都能起播、进度正常（各 4.5s/4.5s），浅色站页反相 + `<video>` 二次反相后片源颜色正常；B 站全屏白边已修（见第二节第 4 条）。设置里的强制深色/主题/脚本开关四条路径都验过：关→撤、开→按判定重新加回。逐帧复查（爱奇艺详情、B 站视频、YouTube watch、抖音、微博、YouTube 首页）均无 >0.55 白帧，标签切换各 4 帧无白。

仍未覆盖：西瓜视频、抖音的详情页拿不到可直接跳的链接（首页是 JS 内联渲染，没有 `<a href>`），这两个只测了首页。

冒烟测试跑完会比对 `%APPDATA%\JustBrowse` 的快照——沙箱没隔离住就直接判失败。这条是踩过坑加的：Windows 下改 `APPDATA` 环境变量对 Electron 无效（它走系统「已知文件夹」），第一版把测试历史和一个假脚本写进了真实资料目录。

## 七、数据文件一览

```
%APPDATA%\JustBrowse\
  settings.json  meta.json  scripts.json  gm-values.json  sync-log.json  open-tabs.json
  space-lock.json           ← 验证档位 mode、PIN 盐+哈希、Hello 开关（不进同步快照）
  secret.dpapi              ← DPAPI 包裹的主密钥（明文 secret.key 只在 DPAPI 用不了时才出现）
  bookmarks.json          history.json          passwords.bin          ← 主空间（明文）
  bookmarks-private.json  history-private.json  passwords-private.bin  ← 独立空间（密文）
  easylist.txt
```

`open-tabs.json` 只留「当前正在用的那个空间」的标签（每条带自己的 `space`）。冷启动时上次停在独立空间的那批会作为待恢复队列留在文件里：读进来时只建当前空间的标签，`persistTabs()` 写回时把待恢复条目一起带上，所以它们不会因为一次写入而掉。切空间会把离开那一边的标签整批销毁，于是文件随即只剩当前空间这一批——这也意味着两边的页面不会同时存在。
