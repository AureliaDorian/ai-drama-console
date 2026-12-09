@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install Node.js 20+ first: https://nodejs.org/
  echo [错误] 未找到 Node.js，请先安装 Node.js 20 或更高版本。
  pause
  exit /b 1
)

if "%PORT%"=="" set PORT=8899
set OPEN_BROWSER=1

echo Starting AI Drama Console / 正在启动 AI 短剧总控台...
echo URL: http://127.0.0.1:%PORT%
echo Close this window to stop the console. ComfyUI keeps running.
echo 关闭本窗口即停止控制台；ComfyUI 不受影响。
echo.

node server.mjs
pause
