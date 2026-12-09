# fix-cmd-encoding.ps1 —— 把 .cmd/.bat 归一化成 cmd 能正确解析的编码
#
# 2026-12-09 air 反馈「启动过程中会有乱码」。排查结论是两个坑叠加：
#
#   1. 行尾必须是 CRLF
#      cmd 批处理按 CRLF 解析。LF 行尾会让整行被切碎，实测报
#      `'tle' is not recognized`（title 被截成 tle）、`| was unexpected`。
#      根因：write/edit 工具写入时把 CRLF 归一化成了 LF。
#
#   2. 编码必须是 GBK(936)，且不能有 `chcp 65001`
#      · UTF-8 无 BOM → cmd 按系统默认 GBK 读 → 中文全乱码
#      · UTF-8 带 BOM → 第一行正常，但后续中文行仍被误解析成命令
#        （实测报 `'端口列表里保留了' is not recognized`）
#      · GBK 是 Windows 中文版 cmd 的原生编码，最稳。
#
# 用法：改完 .cmd 后跑一次
#   powershell -ExecutionPolicy Bypass -File scripts\fix-cmd-encoding.ps1

param([string]$Dir = (Split-Path -Parent $PSScriptRoot))

$gbk = [System.Text.Encoding]::GetEncoding(936)
$utf8 = New-Object System.Text.UTF8Encoding($false)

$files = Get-ChildItem -Path $Dir -Include '*.cmd','*.bat' -Recurse -File |
    Where-Object { $_.FullName -notmatch 'node_modules' }

foreach ($f in $files) {
    # 先按 UTF-8 读（工具写入的默认编码）；读失败就按 GBK 读
    $txt = $null
    try {
        $txt = [System.IO.File]::ReadAllText($f.FullName, $utf8)
    } catch {
        $txt = [System.IO.File]::ReadAllText($f.FullName, $gbk)
    }
    $before = $txt

    # 去掉 chcp 65001 —— GBK 下不需要，且它会让 cmd 切到 UTF-8 代码页，
    # 反而把已经正确的中文输出弄乱
    $txt = $txt -replace '(?m)^\s*chcp\s+65001\s*>nul\s*\r?\n', ''

    # 归一化行尾到 CRLF
    $txt = $txt -replace "`r`n", "`n" -replace "`n", "`r`n"

    if ($txt -ne $before) {
        [System.IO.File]::WriteAllText($f.FullName, $txt, $gbk)
        $b = [System.IO.File]::ReadAllBytes($f.FullName)
        $cr = ($b | Where-Object { $_ -eq 0x0D }).Count
        $lf = ($b | Where-Object { $_ -eq 0x0A }).Count
        Write-Host "  已修正 $($f.Name)  (CR=$cr LF=$lf)"
    } else {
        Write-Host "  跳过   $($f.Name)  (已符合)"
    }
}
