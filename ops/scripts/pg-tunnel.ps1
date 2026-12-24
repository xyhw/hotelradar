# 起 SSH 隧道：本地 15432 -> 云端 PG（compose 已把 pg 绑定到服务器 127.0.0.1:5432）
# 仅本机回环，不经公网暴露。
# 用法: powershell -File ops/scripts/pg-tunnel.ps1
$ErrorActionPreference = 'Stop'
$key = "$env:USERPROFILE\.ssh\hotelradar_deploy"
$remote = 'root@113.44.133.77'
# 关闭已存在的同端口隧道
Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match '15432:127.0.0.1:5432|15432:localhost:5432' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 500
$args = @(
  '-i', $key,
  '-o', 'StrictHostKeyChecking=accept-new',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'ServerAliveInterval=30',
  '-N',
  '-L', '15432:127.0.0.1:5432',
  $remote
)
Start-Process -FilePath 'ssh.exe' -ArgumentList $args -WindowStyle Hidden
Start-Sleep -Seconds 3
$ok = (Test-NetConnection -ComputerName 127.0.0.1 -Port 15432 -WarningAction SilentlyContinue).TcpTestSucceeded
Write-Output ("tunnel_15432=" + $ok)
