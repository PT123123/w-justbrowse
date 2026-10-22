# 独立空间与默认深色（PC 0.1.1）

对应 Android 端的 `SpaceId { MAIN, PRIVATE }`（`core/sync`、`core/data`）。这页记录 PC 侧的落地方式、和 Android 的三处有意差异、一个在桌面端只能靠 CDP 实现的开关、设置页每条开关的实测核对，以及关键数字。

## 一、两个空间

| | 主空间 MAIN | 独立空间 PRIVATE |
|---|---|---|
| Chromium 会话 | `persist:main` | `persist:private` |
| Cookie / localStorage / 登录态 | 各自独立，互不可见 | 同左 |
| 历史 | `history.json` | `history-private.json` |
| 书签 | `bookmarks.json` | `bookmarks-private.json` |
| 密码 | `passwords.bin` | `passwords-private.bin`（同一把机器密钥） |
| 油猴脚本库、广告过滤、设置 | 全局共享，两个空间都用同一份 | 同左 |
| 标签 | 属于某个空间，切换时只换显示、**不销毁**（页面状态保留） | 同左 |

- 顶栏最左边的胶囊按钮就是空间开关（`主空间` / `🔒 独立空间`），悬停文字里带着另一侧的标签数，需要验证时末尾还会写明「· 需要验证」；点它弹验证框，切过去时 chrome 会整体换成紫色调，一眼看得出当前在哪个空间。目前没有快捷键。设置页「独立空间」卡片管 PIN 与 Hello，并把 Hello 的原始状态显示出来。
- **冷启动总在主空间**（与 Android 一致）。上次开着的标签按空间分开恢复：主空间那批直接建出来；独立空间那批只记在 `open-tabs.json` 里，由 `tabManager.pendingRestore` 挂着——徽标数得出「独立空间还有 N 个标签」，但**验证进来之前一个页面都不加载**，没验证就不该有网页在跑。输对 PIN 才 `takePendingRestore()` 把那些标签建出来；被拒或用户取消，队列原样留着，下次进来照样恢复。期间任何一次 `persistTabs()` 都连同待恢复条目一起写回，不会把这次留下的东西抹掉。
- **换空间只认 `space:switch`**：`tabs:activate` 碰到不属于当前空间的标签直接 return，既不换空间也不换活动标签——否则「切个标签」就是一条绕锁的后门；`createTab` 也因此只把同空间的标签切到前台，别空间的强制留在后台。右键菜单、快捷键、`window.open`、`GM_openInTab` 开出来的标签都跟着来源标签的空间与无痕属性走（独立空间的脚本不许把页面开回主空间），`GM_openInTab` 传相对地址时按来源页 URL 解析。
- 独立空间是**持久**的，这点和无痕不同：无痕标签用非持久会话 `jb-incognito`，关掉就没了；独立空间的 Cookie、历史、密码都落盘。两个维度正交——独立空间里也能开无痕标签。
- 老数据不用迁移：主空间沿用旧文件名。

### 与 Android 的差异 1：同步只读写主空间

Android 的快照协议里没有空间字段，谁当前在哪个空间就同步哪个空间——独立空间的历史/书签/密码会顺着局域网跑到对端去。PC 侧把 `sync/snapshot.js` 的构建与应用全部钉死在 `SPACE_MAIN`，同步页上明写着「同步固定读写主空间」。独立空间的数据不出本机。

### 独立空间的识别锁（`src/main/spacelock.js`）

Android 用「系统锁屏/生物识别优先、应用内 PIN 兜底」守卫独立空间（`SpaceControllerImpl.kt` + `PasswordAuthActivity.kt`）。PC 端同语义落地：

- **每次进独立空间都要验证**，不留会话缓存；切回主空间不验证；冷启动总在主空间——三条都与 Android 一致。
- **PIN**：随机 16B 盐 + PBKDF2-HMAC-SHA256（210000 轮、32B），与 Android `PBEKeySpec(pin, salt, 210_000, 256)` 逐参数对齐；比对用 `crypto.timingSafeEqual`；最短 4 位（同 `BrowserViewModel.setupPrivatePin`）；明文永不落盘，只写 `space-lock.json` 里的盐与哈希。派生走异步 `crypto.pbkdf2`，21 万轮不能同步跑，否则主进程卡住几百毫秒。
- **改 PIN / 关 PIN 锁都要先输对现在的 PIN**。不然「改 PIN」就是一条绕锁的后门。忘了没法找回——没有备用邮箱、没有恢复码，重设只能删掉 `space-lock.json`（数据仍在，只是锁没了）。
- **Windows Hello**：Electron 调不到 WinRT，用 PowerShell 桥请求 `UserConsentVerifier`（`-EncodedCommand` 传脚本，避开引号与编码坑）。可用性默认缓存 60s，设置页有「重新检测」，界面把状态原值写进 `data-hello-state`。

### 与 Android 的差异 2：系统验证不自动弹，只给按钮

Android 上 `BiometricPrompt` 一定看得见。PC 这边不行：本机 `CheckAvailabilityAsync` 返回 `Available`，但 `RequestVerificationAsync` 发出去后 **60s 挂住不返回、屏幕没有出任何窗口**（非打包进程调这个 API 的已知不可靠处）。所以点空间徽标时不替用户去等一个可能不来的系统框——一律先弹应用内对话框，Hello 可用时里面多一个「用 Windows Hello 验证」按钮，想试才点；任何失败（不可用 / 取消 / 超时 / 桥自己跑不起来）都只是把原因写在框里，然后回到 PIN。PIN 这条路永远可用。


## 二、默认深色

出厂默认值改两处：`themeMode: 'DARK'`、`forceDarkPages: true`。前者管自己的界面，后者管**别人的网站**。

强制深色是 CSS 反相，两层：

1. **document-start 早期反相**：`userscripts/gm-preload.js` 同步问主进程要一份配置（`jb:early-dark`），拿到就往 `<html>` 插 `<style id="jb-dark" data-jb-early>`，白底闪烁从源头掐掉。`<html>` 上另留一个 `data-jb-dark-early` 标记——反相样式被撤掉时它会留下，用来分清「判成本来就暗 → 撤」和「根本没注入」。
2. **智能判定**：`darkmode/injector.js` 在 `dom-ready`（`confident=false`）和 `did-stop-loading`（`confident=true`）各跑一次。站点自己声明了暗色 `color-scheme`、或 5×5 采样到的背景平均亮度 < 0.2，就撤掉反相还它本色。加载途中判不出来（有效采样点 < 6）只许保持现状继续反相，绝不中途露白。
3. 图片/视频/画布/SVG/iframe 二次反相还原，颜色亮度不变。

### 与 Android 的差异 3：不给自己写背景色

Android 的 `DARK_CSS` 除滤镜外还带 `html{background:#121212}`、`body{background:#121212}`。桌面 Chromium 上这条会把整页打平：根元素的背景会传播到画布，而 `filter` 连画布一起反，`#121212` 反成 `#EDEDED` 浅底，配上同样被反成 `#EEE` 的黑字——实拍 1,143,472 像素里暗像素 0 个、对比边界 0 条，字完全看不见。

所以 PC 的 `DARK_CSS` 只下滤镜，背景让站点自己的白底去反成黑底。另外补了一条 Android 不需要、PC 必需的护栏：`window.innerWidth/innerHeight < 16`（视图还没排版）时一律判「不是暗」，否则 `elementFromPoint` 全采样不到，`confident=true` 那趟会误判成黑页把反相撤掉。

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

## 五、实测（2026-10-22 复跑）

`npm run smoke`（`tools/smoke.js`）：起真实 Electron，`--user-data-dir` 指到临时沙箱，本地站发白底/黑底/开关双臂页，CDP 驱动 `jbi` 桥，**104 项断言全绿（2026-10-22）**。另有 `npm test` 29 项离线协议断言，其中 7 项专测识别锁。

冒烟分两轮进程：第一轮从头用一遍（空间、锁、深色、脚本、开关），第二轮换新沙箱、预先钉好 PIN 和「上次开着的标签」，专测冷启动。隐藏（后台）标签没有 CDP 页面目标，所以「加载过没有」这一类判定改看它自己落盘的分库历史文件——每条取证通道都配了一条 control 自证，control 红就当场中止，后面的结果不作数。关键数字：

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
| 识别锁拦人 | 不带凭证切独立空间 → `denied`，仍在主空间；PIN 只有 2 位 → 框内报「PIN 至少 4 位」且没放行；错 PIN → 「PIN 错误，请重试」；离开后再进来仍要重验 |
| 识别锁放人 | 对话框里设好 5 位 PIN → 直接进独立空间、框自动关闭；`space-lock.json` 落盘 154B，只含 `pinSalt`/`pinHash`，全文找不到那 5 位明文 |
| Hello 桥（本机真值） | `CheckAvailabilityAsync → Available`；`RequestVerificationAsync` 发出去 60s 挂住不返回，屏幕没有出窗口 |
| 冷启动不越界 | 恢复清单两条（主 1 + 独立 1）→ `tabCountBySpace {MAIN:1, PRIVATE:1}` 数得出，但 `history-private.json` 根本没建出来；直接切独立空间被 PIN 拒后依旧没加载；输对 PIN 才建标签，且落进独立空间自己的 Cookie 桶（`jbmark=coldpriv`） |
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

冒烟测试跑完会比对 `%APPDATA%\JustBrowse` 的快照——沙箱没隔离住就直接判失败。这条是踩过坑加的：Windows 下改 `APPDATA` 环境变量对 Electron 无效（它走系统「已知文件夹」），第一版把测试历史和一个假脚本写进了真实资料目录。

## 六、数据文件一览

```
%APPDATA%\JustBrowse\
  settings.json  meta.json  scripts.json  gm-values.json  sync-log.json  open-tabs.json
  space-lock.json           ← 独立空间的 PIN 盐+哈希、Hello 开关（不进同步快照）
  bookmarks.json          history.json          passwords.bin          ← 主空间
  bookmarks-private.json  history-private.json  passwords-private.bin  ← 独立空间
  secret.key              easylist.txt
```

`open-tabs.json` 里两个空间的标签混存（每条带自己的 `space`），没验证过的独立空间条目也在里面——那是待恢复队列的落盘位置，读进来时只建当前空间的标签，`persistTabs()` 每次写回都把两批一起带上，所以恢复清单不会因为一次写入而掉条目。
