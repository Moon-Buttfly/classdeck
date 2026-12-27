[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Set-Location (Split-Path -Parent $PSScriptRoot)

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  智课通 ClassDeck · 一键签发专业版离线授权码（仅作者本机用）" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

$holder = Read-Host "1. 请输入授权单位名称（例如 第一实验中学1号机房）"
if ([string]::IsNullOrWhiteSpace($holder)) {
  Write-Host "已取消。"
  Read-Host "按回车键退出"
  exit 0
}

$machine = Read-Host "2. 请输入教师机 12 位机器码（输 * 表示全校不限机器）"
if ([string]::IsNullOrWhiteSpace($machine)) {
  Write-Host "已取消。"
  Read-Host "按回车键退出"
  exit 0
}

$days = Read-Host "3. 请输入有效天数（直接回车=永久买断，输 365=一年期）"
$tier = if ($machine.Trim() -eq "*") { "school" } else { "pro" }

$argsList = @("tools/keygen.mjs", "--holder", $holder.Trim(), "--machine", $machine.Trim(), "--tier", $tier)
if (-not [string]::IsNullOrWhiteSpace($days)) {
  $argsList += @("--days", $days.Trim())
}

Write-Host ""
$output = & node @argsList 2>&1
$output | ForEach-Object { Write-Host $_ }

$codeLine = ($output | ForEach-Object { "$_" } | Where-Object { $_ -match "^CDPRO\." } | Select-Object -First 1)
if ($codeLine) {
  Set-Clipboard -Value $codeLine.Trim()
  Write-Host ""
  Write-Host "已自动复制授权码到剪贴板！直接 Ctrl+V 发给对方即可。" -ForegroundColor Green
}

Write-Host ""
Read-Host "按回车键关闭窗口"
