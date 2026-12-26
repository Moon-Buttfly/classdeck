@echo off
chcp 65001 >nul
cd /d "%~dp0.."
echo 正在启动 智课通 ClassDeck 学生端...
call npm.cmd run start:student
