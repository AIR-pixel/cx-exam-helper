@echo off
rem 本文件必须是 UTF-8 **带 BOM**，否则 cmd 按 GBK 读入，中文全乱码。
title cx-exam-helper 停止
cd /d "%~dp0"

echo ============================================================
echo   cx-exam-helper  停止 PC 端全部服务
echo ============================================================
echo.

:: ── 1. 停答题服务 / 管理页（按端口找进程）──
:: 端口列表里保留了 18890（OCR）：OCR 已随 2026-12-09 的决定移除，
:: 但用户升级后旧 OCR 服务可能还在后台跑着，要能清掉。
::
:: 为什么走独立 ps1：原来把 PowerShell 命令内联在 for %%P 循环里，
:: 而命令里有 `|`（管道）。cmd 在 for 循环体内遇到未转义的 `|` 会报
:: `| was unexpected at this time` —— 2026-12-09 实测复现。
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop-ports.ps1"

:: ── 2. 清 adb reverse ──
where adb >nul 2>nul
if not errorlevel 1 (
  adb reverse --remove tcp:18888 >nul 2>nul
  adb reverse --remove-all >nul 2>nul
  echo   已清 USB 转发
)

:: ── 3. 关掉遗留的 node / python 子窗口 ──
taskkill /FI "WINDOWTITLE eq cx-manager*" /T /F >nul 2>nul
:: cx-ocr 是老版本遗留的窗口名，同样为了清理而保留
taskkill /FI "WINDOWTITLE eq cx-ocr*" /T /F >nul 2>nul

echo.
echo 完成。手机端 a11y 服务不受影响（见 stop-device.cmd）。
pause
