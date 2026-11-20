# 构建产物 → C:\workshop\w-justbrowse-<版本号>
# 每次都先升 patch 版本（x.y.Z+1），再打包 win-unpacked 镜像过去。
# 只用 PowerShell：不碰 Git Bash / WSL（PATH 里的 bash 会落到 WSL，那边没有 node 和 C: 盘）。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$pkgPath = Join-Path $root 'package.json'
$raw = Get-Content -Raw -Encoding utf8 $pkgPath
$old = (ConvertFrom-Json $raw).version
$parts = $old.Split('.')
$parts[2] = ([int]$parts[2] + 1).ToString()
$new = $parts -join '.'

# 只改 version 那一行，别让 JSON 重排把整个 package.json 弄成一大坨 diff
$needle = '"version": "' + $old + '"'
$updated = $raw.Replace($needle, '"version": "' + $new + '"')
if ($updated -eq $raw) { throw "package.json 里没找到 version $old" }
[System.IO.File]::WriteAllText($pkgPath, $updated, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "==> 版本 $old -> $new"

$cli = Join-Path $root 'node_modules\electron-builder\cli.js'
& node $cli --win --dir
if ($LASTEXITCODE -ne 0) { throw "electron-builder 失败：exit $LASTEXITCODE" }

$src = Join-Path $root 'dist\win-unpacked'
$dest = "C:\workshop\w-justbrowse-$new"
if (-not (Test-Path (Join-Path $src 'JustBrowse.exe'))) { throw "构建产物缺失：$src\JustBrowse.exe" }
if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
New-Item -ItemType Directory -Path $dest | Out-Null
Copy-Item -Path (Join-Path $src '*') -Destination $dest -Recurse -Force

if (-not (Test-Path (Join-Path $dest 'resources\app.asar'))) { throw "部署失败：$dest\resources\app.asar 不存在" }
Write-Host "==> 已部署：$dest"
