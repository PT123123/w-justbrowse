# 稳定性：一处出错不等于整个应用没了

这一层不改功能，只改「出错之后是什么样」。目标定得很具体：**浏览器壳里最坏的结果应该是一个标签废了，不该是连同所有标签一起没了，更不该是用户的数据被写成空的。**

## 一、先列清楚能把它弄没的方式

| 现象（用户看到的） | 真正的触发点 | 为什么会扩散到整个应用 |
| --- | --- | --- |
| 某个站点一直转圈到超时，别的站也这样 | `session.webRequest` 钩子里抛了异常 | Chromium 在等 `callback`。钩子抛出后 callback 永远不执行，请求不是「失败」而是「挂着」 |
| 点下载/点书签/点同步，什么都没发生 | 事件回调里 `win.webContents.send` 或 `item.getState()` 撞上已销毁对象 | 抛出点在 Electron 的事件回调里，没人接就是主进程未捕获异常；打包后没有控制台，等于没报错 |
| 重启一次，历史/书签全空 | 上一次落盘写到一半断电（JSON 截断），这一轮 `JSON.parse` 失败后回落到默认值，随后任何一次写入把空库盖上去 | 「我这次没读到」被写成「这台机器上没有数据」 |
| 双击图标闪一下没窗口 | 退出时 `sync.dispose()`（mDNS + HTTP）某一步抛了或永远不 resolve，进程留在这儿，还占着单实例锁 | 收尾代码挂在 `before-quit` 上，没有兜底也没有超时 |
| 网页崩了之后整个窗口定格 | 页面渲染进程退出后没人重画那一页；界面自己的进程崩了则整块 UI 冻在最后一帧 | `render-process-gone` 没接线 |
| 错误页上点「重新加载」把错误页又刷一遍 | 错误页是一张 `data:` 文档，`webContents.reload()` 重载的就是它自己；`did-navigate` 还会把 `tab.url` 盖成这一长串 `data:` | 崩溃恢复没记下「原本要去的地址」，地址栏、待恢复标签、重新加载三处都跟着丢 |
| 网页动画、播放器在眼前却像被冻住；自动化的截图永远等不到回包 | 前台标签的视图是以 0×0 挂进窗口的，之后只改过 bounds，可见位再没人纠正过 → Chromium 把**正在看的那一页**当成看不见的页面 | 隐藏页按后台节流：rAF 停、定时器降频、不再产新帧，而 CDP 的 `Page.captureScreenshot` 是等帧的，于是它不是截到空图而是不回包 |
| 手机发来一份旧版本快照，PC 主进程炸 | 快照字段当成可信数据用：`snapshot.bookmarks` 不是数组、条目不是对象，直接进 `mergeHistory` | 局域网那头是外部输入，不是内部代码 |
| 局域网里随便一句畸形请求把 PC 带下去 | `http.createServer((req,res) => this.route(req,res))`：`route` 是 async，漏出的 rejection 没人接 | 同上一条，外来的东西走了内部代码的待遇 |

## 二、四道护栏

### 1. 日志与异常兜底（`src/main/diag.js`）

- `console.*` 全量镜像到 `<userData>/logs/main.log`，超过 2MB 轮转一代（`.old`）。打包后没有控制台，这份文件是唯一的现场。
- `uncaughtException` / `unhandledRejection`：**记下并继续跑**，不退进程。异常几乎都发生在事件回调里（webContents 正在销毁、窗口已经没了），退进程等于把用户正在看的所有标签一起丢掉。同一签名 10 秒内只留一行，重复次数写在后面，免得刷屏把有用的行挤掉。
- 日志文件自己写不动（磁盘满/权限）时关掉文件通道，stdout 照旧 —— 日志不能反过来把应用带下去。

### 2. 必回调 / 必答复（`guardWebRequest` + 同步服务的响应）

`guardWebRequest(name, handler)` 包住三条 webRequest 钩子，另外 `setPermissionRequestHandler` 同构处理：

- 处理器抛了 → 兜底 `callback({})`，**放行原请求**。拦截逻辑本身出错绝不该演变成整页白屏。
- 处理器已经答过 → 兜底不再答第二次（`done` 标志）。
- 处理器忘了答 → 收尾放行。

三条钩子都是同步的，所以「立即兜底」不会误抢异步处理器的答复时机。

### 3. 生命周期守卫（`sendable` / `safeSend`）

关窗与退出时窗口是第一个没的，而很多模块还在往它身上推状态。规则统一成一句：**给界面发消息之前先认窗口和它的文档还在不在**。

- `safeSend(win, channel, payload)` 返回「到底发出去了没有」，调用方据此如实说。
- `tabs.js`：`closeTab`/`activate`/`ensureView`/`layoutOne`/`destroy` 每一步只对活着的 view/webContents 动手。
- `downloads.js`：`handle()` 整体收在 try/catch 里（抛了就等于「点了下载没反应」）；窗口正在销毁时保存对话框不弹，直接按设置里的目录落；`getState()`/`getReceivedBytes()` 只在条目还在时读。
- `main.js`：`before-quit` 的同步收尾加了 `Promise.race([... , sleep(3000)])`，收尾抛了或卡了都在 3 秒内让路，不留占着单实例锁的残留进程。
- 崩溃恢复：页面进程退出 → 那一页换成带「重新加载」的错误页（原因写进日志）；界面自己的进程退出 → 重开文档，20 秒内连续 3 次就停止自动重载并把日志路径交给用户。
- 错误页不冒充网页：`showErrorPage` 把原本要去的地址记在 `tab.errorUrl` 上，标签地址的唯一落笔处是 `setTabUrl` —— `data:` 那张页面既不写进地址栏，也不写进「待恢复标签」（否则重启恢复出来的是一张错误页）。
- 从错误页回原地址要认账：`reload()` 见到挂着的 `errorUrl` 走 `recoverFromError()`。网页进程崩掉之后 Chromium 自己还会把那一张再重试两趟（实测崩后 +1.4 秒、+2.3 秒各报一次进程退出，全程没有我方导航参与），抢在这段收尾里发的 `loadURL` 会被顶掉（实测 `ERR_FAILED (-2)`，那一页就永远回不来）。所以每一趟发完都看它真提交没有，没提交就退一步（1.2 秒、2.4 秒）再来，最多三趟；`errorUrl` 不在请求前清掉，只在地址真提交时由 `setTabUrl` 清 —— 中途失败要留给下一趟。三趟都不成则停在错误页上并写一行日志。
- 前景标签要真的在画：视图的可见位与尺寸在 `layoutOne` 一处一起落（`setBounds` + `setVisible(true)`），`ensureView` 与 `activate` 都**先摆尺寸再挂进窗口**，后台标签统一 `setVisible(false)`。改之前 `createTab` 出去的标签在 Chromium 那边一直是 hidden —— 本机受控实测（同一个窗口位置、同一个焦点状态，只改这一处）：前台标签 `visibilityState` 由 `hidden` 变 `visible`，一秒里 rAF 回调从 **0 次** 变 **102 次**（同窗口的界面页一直是 102），CDP 截图从 12 秒无回包变 691ms 出图。这条有真环境门钉着（「前台标签真的在出帧」）。
- 退出留痕：`win.on('close')`、`window-all-closed`、`before-quit`、`app.on('quit', code)` 各写一行。「窗口自己没了」是最难复盘的一种退出，没有这几行，日志里只剩启动那几句，看不出是谁把应用带走的。
- `app.whenReady()` 挂了 → `dialog.showErrorBox` + `exit(1)`。首屏起不来要说话，不能静默闪退。

### 4. 存储抗损坏（`JsonStore`）

落盘顺序：写 `*.tmp` → 把上一份复制成 `.bak` → `rename` 盖主文件。

读到坏东西时三种结局分开处理：

| 情况 | 处理 |
| --- | --- |
| 文件不存在 | 用默认值（首启动） |
| 文件在但不是合法 JSON | 原文件挪成 `.corrupt-<时间>` **保字节**，优先用 `.bak` 恢复；两条都断了才按默认值起步 |
| 文件读不出（被占用/没权限）或密文解不开 | 标成 `sealed`：这一轮当空库用但**一律拒写** |

`rename` 撞 `EBUSY`（Windows 上杀软/索引正在读）时内联重试 3 次（0/60/180ms），仍失败就 5 秒后自己再试一次，内存里那份不动。历史另有裁剪：超过上限（10000）才剪，带 200 条迟滞，免得每写一条都排一次序。

## 三、外部输入一律先归一化再进合并

`sync/snapshot.js` 里远端快照的三个列表字段先过 `remoteList()`（必须是数组、条目必须是对象且有 `id`）和 `remoteStrings()`（`matches`/`grants` 只要字符串），数字字段过 `numberTo()`。书签/历史/脚本**各成一段 try**：远端书签坏了不连累历史一起不合并，坏在哪一段就记在 `stats.errors` 里。

`sync/server.js`：`route` 的 rejection 由 `createServer` 收口，响应只走 `respond()`（对端随时断链，写一个已经结束的响应对局域网正常、对主进程是异常）；`clientError` 接住畸形请求；本机合并失败回 5xx，**不能让手机以为推成功了**；快照构建抛了回明确错误而不是把请求吊死。

`sync/controller.js`：`connect`/`pull`/`push`/`startDiscovery` 每一步的异常都换成界面上看得见的一行红字（`fail()`），mDNS 注册失败不吞掉已经起来的 HTTP 服务（服务照跑，状态里带 `mdnsError`，界面提示手输 IP）。

## 四、错误要看得见

- 渲染层：`unhandledrejection` 与 `error` 各接一条，换成一行红字浮条（1.2 秒内的连续失败只留最前一条）；首屏 `init()` 失败常驻一条，因为那时候浮条 disappear 了也没人看得见界面。
- 主进程报错时通过 `chrome:command` 推 `main-error`，界面弹一句「详情已写日志」。
- 页面长时间无响应推 `page-unresponsive`。
- 关于页有「诊断」卡片：日志完整路径写在脸上 + 「打开日志」按钮（`app:openLog`）。

## 五、门与实测数字

两把门都在本机真跑过：

| 门 | 命令 | 结果 |
| --- | --- | --- |
| 离线协议门 | `npm run test` | 62 项通过 |
| 真环境验收门 | `npm run smoke` | 172 项断言、0 失败（跑两轮进程：第二轮换新沙箱专测冷启动自愈与待恢复标签） |
| 导入门 | `node tools/import-probe.js` | 19 项、0 失败（导真 Brave 档案 + 空间不串 + 真实资料目录跑前跑后一致） |
| 钥匙串门 | `node tools/keyring-probe.js` | 13 项、0 失败（跨进程真 DPAPI） |

下面这些数字都是从真进程里量出来的，不是推的。证据目录 `.smoke/1793492449233/`（`results.json` + 截图 + 两轮主进程日志）。

### 崩溃恢复（`Page.crash` 真把渲染进程带走）

- 一个网页崩掉后，**Chromium 自己还会把那一页重试两趟**：崩后 +1.4 秒、+2.3 秒各再报一次 `render-process-gone`（`exitCode=-2147483645`，与 CDP 那次同源），全程没有我方导航参与。
- 抢在这段收尾里发 `loadURL` 会被顶掉：崩后 +0.18 秒发出去的那一趟实测 `ERR_FAILED (-2)`；`wc.stop()` 也挡不住（另一种表现是 `ERR_ABORTED (-3)`，报的是那张 `data:` 错误页）。这一趟失败的代价是**那一页永远回不来**。
- 退避重试验了才成立：第 2 趟（崩后约 +2.6 秒）提交成功，3 秒后仍在原地址。门里这一轮实际走了 3 趟、约 4 秒（`第 2 趟没走通 → 第 3 趟`），日志里第几趟、被谁顶掉都留了痕。
- 判定必须看「待得住」：崩溃收尾时 Chromium 自己那一趟也会让 http 地址**瞬时**出现在 CDP 目标里，只等「出现过」会假绿 —— 门里现在是等 3 秒后回读同一个文档的 `location.href`。
- 错误页连灌会放大崩溃：加护栏（同一地址不重复灌）之前，一个标签 3 秒内连报 **5 次** `render-process-gone`；加护栏后同一窗口 **2 次**。

### 前景标签要真的在画（受控 A/B）

同一个窗口位置（挪到没被盖住的副屏）、同一个焦点状态，只改「视图挂进窗口前先把尺寸与可见位摆好」这一处：

| | 改前 | 改后 |
| --- | --- | --- |
| 前台标签 `document.visibilityState` | `hidden` | `visible` |
| 一秒里 `requestAnimationFrame` 回调 | 0 次 | 102 次（同窗口界面页一直是 102） |
| CDP `Page.captureScreenshot` | 12 秒无回包 | 691ms 出图（像素可数） |

也就是说改前**用户正在看的那一页一直按后台节流**：动画与播放器掉帧、脚本定时器降频、自动化拿不到新帧。门里现在有一条 control 钉住它（`前台标签真的在出帧`）。

### 取证环境自己也会骗人

- 窗口被别的程序整个盖住时，Windows 的遮挡判定让 Chromium 把**整窗**（连界面页）当看不见：停止出帧，`captureScreenshot` 不是截到空图而是永不回包。门的做法是像素取证前把被测窗口置顶（`SetWindowPos(HWND_TOPMOST)`，不改尺寸不抢焦点），截图超时再置顶重截一次，第二次仍不成才算失败。
- `send()` 一律带 30 秒超时，且 ws 一断就把所有在等的命令判死。之前对面不答话 = 门永久挂住，看不出是应用退了还是夹具坏了；这一条改动之后，那两次「卡住」当场现形。
- 冷启动自愈那一段量的是主空间的 `bookmarks.json`，而书签读写跟着当前空间走 —— 门里先 `space:switch` 回 MAIN 并配一条 control 自证站在哪一份库上，否则三条断言会假绿。
- 从 Electron 壳里（本 CLI 就是）起探针会继承 `ELECTRON_RUN_AS_NODE=1`，那时 `electron.exe` 退化成纯 Node，主进程第一行 `requestSingleInstanceLock` 就撞死 —— 门一条没跑就「通过」了个空。`smoke.js` 早就剥掉这个变量，`import-probe.js` 这轮才补上（补之前它跑出来是 0 项、退出码 1）。

### 日志

`<userData>/logs/main.log`（打包后是 `%APPDATA%\JustBrowse\logs\main.log`），超过 2MB 轮转一代 `.old`；`console.*` 全量镜像，异常带同一签名 10 秒抑制。门里每条「看得见」的判定都是拿这份带时间戳的文件回读的，子进程 stdout 那份可能整块重复，只当参照。

