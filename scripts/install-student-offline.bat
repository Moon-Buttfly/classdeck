@echo off
chcp 65001 >nul
echo ============================================================
echo   智课通 ClassDeck · 学生机离线批量安装脚本 (保护卡/同传/极域)
echo ============================================================
echo 将把同目录的 ClassDeck-Portable-Win64.exe 安装到本机，
echo 创建桌面快捷方式，并设为开机自动启动学生端。
echo.

set "SRC_EXE=%~dp0ClassDeck-Portable-Win64.exe"
if not exist "%SRC_EXE%" set "SRC_EXE=%~dp0..\release\ClassDeck-Portable-Win64.exe"

if not exist "%SRC_EXE%" (
  echo [错误] 未找到 ClassDeck-Portable-Win64.exe！
  echo 请将本脚本与 ClassDeck-Portable-Win64.exe 放在同一文件夹后再运行。
  pause
  exit /b 1
)

set "INSTALL_DIR=D:\ClassDeck"
if not exist "D:\" set "INSTALL_DIR=%LOCALAPPDATA%\ClassDeck"
mkdir "%INSTALL_DIR%" >nul 2>&1

set "DST_EXE=%INSTALL_DIR%\ClassDeck-Student.exe"
echo [1/4] 正在复制学生端程序到 %DST_EXE% ...
copy /y "%SRC_EXE%" "%DST_EXE%" >nul

echo [2/4] 正在创建桌面快捷方式与 D 盘防还原启动入口...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut([Environment]::GetFolderPath('Desktop')+'\智课通学生端.lnk'); $s.TargetPath='%DST_EXE%'; $s.Arguments='--mode=student'; $s.WorkingDirectory='%INSTALL_DIR%'; $s.Save()"
if exist "D:\" (
  echo @echo off > "D:\启动智课通学生端.bat"
  echo start "" "%DST_EXE%" --mode=student >> "D:\启动智课通学生端.bat"
)

echo [3/4] 正在写入开机自启（无需管理员权限）...
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "ClassDeckStudent" /t REG_SZ /d "\"%DST_EXE%\" --mode=student" /f >nul

echo [4/4] 正在启动学生端（将自动发现局域网教师机）...
start "" "%DST_EXE%" --mode=student
echo 安装完成！
timeout /t 2 /nobreak >nul
