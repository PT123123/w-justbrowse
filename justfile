# JustBrowse PC —— 入口层（实现都在 npm scripts 里）
set shell := ["bash", "-c"]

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

# 打 Windows 安装包（产物落 dist/）
dist:
    npm run dist

# 装依赖
install:
    npm install
