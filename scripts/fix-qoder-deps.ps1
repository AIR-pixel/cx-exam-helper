# fix-qoder-deps.ps1 —— 补齐 dsh-connect-qoder 插件缺失的 @deepseek-ai 依赖
#
# 为什么需要这个脚本：
#   engine-qoder.mjs 直接 import 插件的内部模块 host-heartbeat-<hash>.js，
#   而那个模块 import 了十几个 @deepseek-ai/* 包。这些包在 DSH 里是
#   peerDependency —— 由 DSH 宿主进程提供，不打在插件自己的 node_modules 里。
#
#   我们从独立 Node 进程 import 它，宿主环境不存在，于是：
#     Cannot find package '@deepseek-ai/dsh-atomic-write'
#     → 视觉路径整个失败 → 退回 OCR → OCR 也超时 → 浮层显示「这一屏没有文字」
#
#   2026-11-27 踩到。表现极具误导性：浮层说「图片题需要 OCR 服务（未配置）」，
#   而真实原因是模型压根没被调用。
#
# 做法：从 DSH 的 app.asar 里把包抽出来，放到插件能解析到的
#       ~/.dsh/profiles/desktop/node_modules/@deepseek-ai/ 下。
#       asar 是普通文件，头部有 JSON 文件表，可以手工解析（不依赖 electron）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\fix-qoder-deps.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\fix-qoder-deps.ps1 -Force   # 覆盖已存在的
#
# 何时重跑：升级 DSH 之后（asar 内容变了，且插件的 host-heartbeat 哈希会变）。

param([switch]$Force)

$ErrorActionPreference = 'Stop'

$asar = "C:\Users\air\AppData\Local\Programs\DeepSeek Harness\resources\app.asar"
if (!(Test-Path $asar)) {
  $asar = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\app.asar'
}
if (!(Test-Path $asar)) {
  Write-Host "[X] 找不到 app.asar，请确认 DSH 安装路径"
  exit 1
}

$destRoot = Join-Path $env:USERPROFILE '.dsh\profiles\desktop\node_modules\@deepseek-ai'
if (!(Test-Path $destRoot)) {
  Write-Host "[X] 找不到 $destRoot —— DSH desktop profile 没装好？"
  exit 1
}

# 插件 import 的包（从 host-heartbeat 和 index.js 里 grep 出来的）
$want = @(
  'dsh-atomic-write', 'dsh-home-paths', 'dsh-attachment', 'dsh-settings',
  'dsh-llm', 'dsh-llm-pi-ai', 'dsh-host-webserver', 'dsh-client-locale',
  'dsh-client-ui-renderer', 'dsh-client-ui-settings',
  'dsh-client-ui-settings-plugins', 'cordis'
)

Write-Host "asar: $asar"
$bytes = [System.IO.File]::ReadAllBytes($asar)
$headerSize = [BitConverter]::ToUInt32($bytes, 4)
$jsonLen = [BitConverter]::ToUInt32($bytes, 12)
$json = [System.Text.Encoding]::UTF8.GetString($bytes, 16, $jsonLen)
$obj = $json | ConvertFrom-Json
$dataStart = 8 + $headerSize

function Extract-Node($n, $rel, $outDir) {
  foreach ($k in $n.files.PSObject.Properties.Name) {
    $c = $n.files.$k
    $rp = "$rel/$k"
    if ($c.files) {
      Extract-Node $c $rp $outDir
    } elseif ($null -ne $c.offset) {
      $off = $dataStart + [int64]$c.offset
      $len = [int]$c.size
      $target = Join-Path $outDir $rp
      $dir = Split-Path $target -Parent
      if (!(Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
      $buf = New-Object byte[] $len
      [Array]::Copy($bytes, $off, $buf, 0, $len)
      [System.IO.File]::WriteAllBytes($target, $buf)
    }
  }
}

$nm = $obj.files.dsh.files.node_modules.files.'@deepseek-ai'.files
$ok = 0; $skip = 0; $miss = 0

foreach ($name in $want) {
  $node = $nm.$name
  if ($null -eq $node) { Write-Host "MISS $name (asar 里没有)"; $miss++; continue }
  $outDir = Join-Path $destRoot $name
  if ((Test-Path $outDir) -and !$Force) { Write-Host "SKIP $name"; $skip++; continue }
  if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null
  Extract-Node $node "" $outDir
  Write-Host "OK   $name"
  $ok++
}

Write-Host ""
Write-Host "完成: $ok 个抽出, $skip 个跳过, $miss 个缺失"
if ($miss -gt 0) {
  Write-Host "缺失的包不影响主链路（聊天请求只依赖 atomic-write/home-paths/llm 那几个）"
}
Write-Host ""
Write-Host "验证：重启答题服务后看 /health 的 engine 字段，应为 qoder"
Write-Host "      curl http://127.0.0.1:18888/health"
