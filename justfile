# JustBrowse PC —— 入口层（实现都在 npm scripts 里）
# 固定用 PowerShell 7：PATH 里的 bash 会落到 WSL（没有 node，也没有 C:\ 这套路径）
set shell := ["pwsh", "-NoProfile", "-Command"]

_default:
    @just --list

# 启动应用（直接跑源码，无需构建产物）
run:
    npm start

# 协议层测试（同步/LWW/加密/规则匹配）
test:
    npm test

# 真环境验收：起真 Electron + CDP 驱动，量识别锁、空间隔离与深色实拍
smoke:
    npm run smoke

# 真环境取证：从其他浏览器导入（真点按钮 + 沙箱落盘读回）
probe-import:
    npm run probe:import

# 真环境取证：DPAPI 主密钥跨进程取钥匙 / 迁移 / 密文落盘
probe-keyring:
    npm run probe:keyring

# 打 Windows 安装包（产物落 dist/）
dist:
    npm run dist

# 部署：patch 版本 +1 → 构建 win-unpacked → 镜像到 C:\workshop\w-justbrowse-<版本号>
deploy-workshop:
    @pwsh -NoProfile -ExecutionPolicy Bypass -File tools/deploy-workshop.ps1

# 装依赖
install:
    npm install
