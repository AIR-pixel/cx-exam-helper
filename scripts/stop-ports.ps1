# stop-ports.ps1 —— 按端口停掉 cx-exam-helper 的服务
#
# 为什么要单独一个文件：stop.cmd 原来把 PowerShell 命令内联在 `for %%P in (...)`
# 循环里，而命令里有 `|`（管道）。cmd 在 for 循环体内遇到未转义的 `|` 会
# 直接报 `| was unexpected at this time` —— 2026-12-09 实测复现。
#
# 端口列表里保留了 18890（OCR）：OCR 已随 2026-12-09 的决定移除，
# 但用户升级后旧 OCR 服务可能还在后台跑着，要能清掉。

param([int[]]$Ports = @(18888, 18889, 18890))

foreach ($port in $Ports) {
    $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($conns) {
        foreach ($c in $conns) {
            try {
                Stop-Process -Id $c.OwningProcess -Force -ErrorAction Stop
                Write-Host "  已停端口 $port (pid $($c.OwningProcess))"
            } catch {
                Write-Host "  端口 $port 停止失败: $($_.Exception.Message)"
            }
        }
    } else {
        Write-Host "  端口 $port 未占用"
    }
}
