[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location (Split-Path -Parent $PSScriptRoot)

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  智课通 ClassDeck · 一键发布新版本到 GitHub" -ForegroundColor Cyan
Write-Host "  （一路直接回车即可自动递增版本号并触发云端打包）" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

$pkgPath = Join-Path (Get-Location) "package.json"
$pkg = Get-Content $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$curVer = "$($pkg.version)".Trim()
$parts = $curVer.Split(".")
$nextVer = if ($parts.Length -eq 3 -and ($parts[2] -match "^\d+$")) {
  "$($parts[0]).$($parts[1]).$([int]$parts[2] + 1)"
} else {
  "1.3.1"
}

Write-Host "当前版本号：v$curVer  ->  自动推荐新版本：v$nextVer" -ForegroundColor Green
Write-Host ""

$inputVer = Read-Host "1. 新版本号（直接回车 = 自动用 $nextVer，输入 q 取消）"
if ($inputVer.Trim() -eq "q" -or $inputVer.Trim() -eq "Q") {
  Write-Host "已取消发布。"
  Read-Host "按回车键退出"
  exit 0
}
$newVer = if ([string]::IsNullOrWhiteSpace($inputVer)) { $nextVer } else { $inputVer.Trim() -replace "^[vV]", "" }

$msg = Read-Host "2. 更新说明（直接回车 = 自动填写）"
if ([string]::IsNullOrWhiteSpace($msg)) {
  $msg = "routine update v$newVer"
}

Write-Host ""
Write-Host "[1/5] 正在更新 package.json 版本号为 $newVer ..." -ForegroundColor Yellow
& node -e "const fs=require('fs'); const p=JSON.parse(fs.readFileSync('package.json','utf8')); p.version=process.argv[1]; fs.writeFileSync('package.json', JSON.stringify(p,null,2)+'\n');" $newVer
if ($LASTEXITCODE -ne 0) {
  Write-Host "[错误] 更新版本号失败！" -ForegroundColor Red
  Read-Host "按回车键退出"
  exit 1
}

Write-Host "[2/5] 正在编译并运行全部自动化测试..." -ForegroundColor Yellow
& npm.cmd test
if ($LASTEXITCODE -ne 0) {
  Write-Host "[中断] 测试未通过，已停止发布！" -ForegroundColor Red
  Read-Host "按回车键退出"
  exit 1
}

Write-Host "[3/5] 正在安全检查并提交代码..." -ForegroundColor Yellow
& git add -A
$st = (& git status --short) -join "`n"
if ($st -match "private-keys|\.pem") {
  Write-Host "[危险拦截] 检测到私钥文件即将被提交，已强制中止！" -ForegroundColor Red
  Read-Host "按回车键退出"
  exit 1
}
& git commit -m "release(v$newVer): $msg"
& git tag -f "v$newVer"

Write-Host "[4/5] 正在检测本机代理并推送 main 分支..." -ForegroundColor Yellow
$reg = Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction SilentlyContinue
if ($reg -and $reg.ProxyEnable -eq 1 -and $reg.ProxyServer) {
  $proxyUrl = if ($reg.ProxyServer -match "^http") { $reg.ProxyServer } else { "http://" + $reg.ProxyServer }
  Write-Host "检测到系统代理：$proxyUrl"
  $env:HTTP_PROXY = $proxyUrl
  $env:HTTPS_PROXY = $proxyUrl
}

& git push origin main
if ($LASTEXITCODE -ne 0) {
  Write-Host "[错误] 推送 main 分支失败，请检查网络或代理。" -ForegroundColor Red
  Read-Host "按回车键退出"
  exit 1
}

Write-Host "[5/5] 正在推送版本标签 v$newVer（触发 GitHub 云端自动打包）..." -ForegroundColor Yellow
& git push origin "v$newVer"
if ($LASTEXITCODE -ne 0) {
  Write-Host "[错误] 推送标签失败。" -ForegroundColor Red
  Read-Host "按回车键退出"
  exit 1
}

Write-Host ""
Write-Host "============================================================" -ForegroundColor Green
Write-Host "  发布成功！GitHub 云端正在自动构建 v$newVer 安装包" -ForegroundColor Green
Write-Host "  等待约 3~4 分钟后打开下面网址下载最新版：" -ForegroundColor Green
Write-Host "  https://github.com/Moon-Buttfly/classdeck/releases/tag/v$newVer" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
Read-Host "按回车键关闭窗口"
