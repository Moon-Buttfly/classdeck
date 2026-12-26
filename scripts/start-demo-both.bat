@echo off
chcp 65001 >nul
cd /d "%~dp0.."
echo 正在编译项目...
call npm.cmd run build
if errorlevel 1 (
  pause
  exit /b 1
)
echo 正在同时启动教师端和 1 台学生端（本机联调）...
start "" ".\node_modules\.bin\electron.cmd" . --mode=teacher
timeout /t 2 /nobreak >nul
start "" ".\node_modules\.bin\electron.cmd" . --mode=student --connect=127.0.0.1:29100 --seat=01 --name=演示学生
