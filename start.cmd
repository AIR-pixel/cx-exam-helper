@echo off
rem ── 编码（2026-12-09 air 反馈「启动过程中会有乱码」）──
rem
rem 两个坑同时存在才会乱码：
rem   1. 行尾必须是 CRLF —— LF 会让整行被切碎，实测报
rem      'tle' is not recognized（title 被截断）。
rem   2. 编码必须是 GBK(936)，不能有 chcp 65001 ——
rem      UTF-8 无 BOM 时 cmd 按 GBK 读，中文全乱码；
rem      UTF-8 带 BOM 时后续中文行仍被误解析成命令。
rem
rem 用 write/edit 改完这个文件后，一定要跑：
rem   powershell -ExecutionPolicy Bypass -File scripts\fix-cmd-encoding.ps1
title cx-exam-helper
cd /d "%~dp0"

echo ============================================================
echo   cx-exam-helper  one-click start
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [X] node not found. Install Node.js 20+ from https://nodejs.org
  pause
  exit /b 1
)
for /f "tokens=*" %%v in ('node -v') do echo [1/4] Node %%v

rem ── OCR 已移除（2026-12-09 air 决定）──
rem
rem air：「ocr效果太差，以后直接走ai自己识别图片，可以把ocr删掉了」
rem
rem 原 [2/6][3/6] 两步是探测 Python + 起 ocr_server.py(:18890)。
rem 现在整个 OCR 链路已从服务端删掉，图片题一律交给视觉模型自己看图。
rem 相应地：
rem   · server/ocr_server.py 已删除
rem   · answer-server.mjs 不再有 ocrImageEx / OCR_URL / cleanOcrText
rem   · manager.mjs 不再探测 18890
rem   · 步骤编号从 7 步收敛到 4 步

rem --- manager: reuse if already running (a second one would fail to bind) ---
powershell -NoProfile -Command "try{(Invoke-RestMethod 'http://127.0.0.1:18889/api/status' -TimeoutSec 2)|Out-Null; exit 0}catch{exit 1}" >nul 2>nul
if errorlevel 1 (
  echo [2/4] starting manager :18889 ...
  start "cx-manager" /min cmd /c "node "%~dp0server\manager.mjs""
  timeout /t 6 /nobreak >nul
) else (
  echo [2/4] manager already running
)

powershell -NoProfile -Command "try{(Invoke-RestMethod 'http://127.0.0.1:18889/api/status' -TimeoutSec 3)|Out-Null; exit 0}catch{exit 1}" >nul 2>nul
if errorlevel 1 (
  echo     WARN: manager failed, running in foreground to show error:
  echo.
  node "%~dp0server\manager.mjs"
  goto :eof
)
echo     manager OK

rem --- 引擎插件依赖自检 ------------------------------------------------
rem
rem engine-workbuddy.mjs / engine-qoder.mjs 直接 import 插件的内部模块
rem host-heartbeat-<hash>.js，而那个模块 import 了十几个 @deepseek-ai/* 包 ——
rem 在 DSH 里是 peerDependency（宿主进程提供），插件自己的 node_modules 里没有。
rem
rem 我们从独立 Node 进程 import 它，宿主不存在，于是：
rem   Cannot find package '@deepseek-ai/dsh-atomic-write'
rem   → 整个视觉路径失败 → 浮层显示「引擎错误」
rem
rem 2026-11-27 踩到。升级 DSH 后一定会再犯（asar 内容变了），
rem 所以每次启动都自检一次。脚本幂等，缺的才抽，已存在的跳过。
if exist "%~dp0scripts\fix-qoder-deps.ps1" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\fix-qoder-deps.ps1" >nul 2>nul
  if errorlevel 1 (
    echo     WARN: engine plugin deps check failed
  ) else (
    echo     engine plugin deps OK
  )
)

rem --- 强制把 bind 校正成 0.0.0.0 ---------------------------------------
rem manager 的内存配置可能还留着旧值（磁盘改了它不重读），启动出来的
rem answer-server 就只绑 127.0.0.1，手机走 WiFi 必然「连接失败」。
rem 2026-11-26 踩到：config.json 写着 0.0.0.0，实际监听却是 127.0.0.1。
rem 这里每次启动都幂等地推一次，保证配置和运行状态一致。
powershell -NoProfile -Command ^
  "try{$c=Invoke-RestMethod 'http://127.0.0.1:18889/api/config' -TimeoutSec 3;" ^
  "if($c.bind -ne '0.0.0.0'){Invoke-RestMethod 'http://127.0.0.1:18889/api/config' -Method Post -Body (@{bind='0.0.0.0'}|ConvertTo-Json) -ContentType 'application/json' -TimeoutSec 5|Out-Null; Write-Host '    bind corrected to 0.0.0.0'}" ^
  "}catch{}" 2>nul

rem --- answer service: skip POST /api/start if already listening ---
powershell -NoProfile -Command "try{(Invoke-RestMethod 'http://127.0.0.1:18888/health' -TimeoutSec 2)|Out-Null; exit 0}catch{exit 1}" >nul 2>nul
if errorlevel 1 (
  echo [3/4] starting answer service :18888 ...
  powershell -NoProfile -Command "try{Invoke-RestMethod 'http://127.0.0.1:18889/api/start' -Method Post -TimeoutSec 30|Out-Null; exit 0}catch{exit 1}" >nul 2>nul
  if errorlevel 1 (
    echo     WARN: answer service failed to start
  ) else (
    echo     answer OK
  )
) else (
  echo [3/4] answer service already running
)

where adb >nul 2>nul
if errorlevel 1 (
  echo [4/4] WARN: adb not found, skip USB forward
) else (
  adb reverse tcp:18888 tcp:18888 >nul 2>nul
  if errorlevel 1 (
    echo [4/4] WARN: adb reverse failed
  ) else (
    echo [4/4] USB forward ready tcp:18888
  )
)

rem ── 准备跨进程状态文件 ──
rem
rem Vol+ 单击要判断「浮层是否存在」才决定触发识别还是调音量。
rem 判断在 Xposed 模块（system_server）里做，而它读不了 app 私有目录
rem （SELinux app_data_file 拒绝）。所以 app 把状态写到 /data/local/tmp，
rem 那里是 shell_data_file，system_server 可读。
rem
rem 但 /data/local/tmp 目录本身是 drwxrwx--x（只有 shell 能写），
rem app 的 uid 不在其中 —— 直接创建文件会 EACCES。
rem 实测：预创建 + chmod 666 之后 app 就能写入（已存在的文件权限够即可）。
rem
rem 所以每次启动都确保这个文件存在且 666。app 无 root 做不到，
rem 必须在这里用 adb shell su 代劳。
rem
rem 幂等：文件已存在时 chmod 一下就行，不会破坏当前状态。
where adb >nul 2>nul
if not errorlevel 1 (
  adb shell "su -c 'test -f /data/local/tmp/cx-ovstate || echo overlay=1 > /data/local/tmp/cx-ovstate; chmod 666 /data/local/tmp/cx-ovstate'" >nul 2>nul
  if errorlevel 1 (
    echo      WARN: state file prep failed ^(Vol+ single may not work^)
  ) else (
    echo      Vol+ state file ready
  )
)

echo.
echo ============================================================
echo   manager   http://127.0.0.1:18889
echo   answer    http://127.0.0.1:18888/health
echo ------------------------------------------------------------
rem 直接打印手机该填的完整 URL。以前只写 "LAN_IP:18888"，用户还得
rem 自己去 IP 列表里挑一个 —— 而列表里混着 Tailscale/虚拟网卡的
rem 169.254.x，挑错就是「连接失败」（2026-11-26 踩到：手机 endpoint
rem 被填成 169.254.83.107，那是 Tailscale 地址，根本不通）。
rem 只挑真实的私有网段（10./172.16-31./192.168.），Tailscale 的
rem 100.64-127 和链路本地 169.254 一律排除。
echo   phone endpoint (copy this into the app):
powershell -NoProfile -Command ^
  "$ips = Get-NetIPAddress -AddressFamily IPv4 | Where-Object {" ^
  "  $_.IPAddress -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)' -and" ^
  "  $_.InterfaceAlias -notmatch 'Tailscale|Loopback|vEthernet'" ^
  "} | Sort-Object -Property {$_.InterfaceAlias -eq 'WLAN'} -Descending;" ^
  "if($ips){$ips | ForEach-Object {Write-Host ('      http://' + $_.IPAddress + ':18888/answer   [' + $_.InterfaceAlias + ']')}}else{Write-Host '      (no LAN IP found - check WiFi)'}"
echo ------------------------------------------------------------
echo   phone via USB  -^>  http://127.0.0.1:18888/answer  (needs adb reverse)
echo ============================================================
echo.
echo Close the manager window to stop the answer service.
echo.

start "" http://127.0.0.1:18889
