param(
  [string]$TaskName = "SuperSearch"
)

$ErrorActionPreference = "Continue"

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

# 配置路径跟随 WEBSEARCH_CONFIG / WEBSEARCH_HOME，和 src/main.ts、src/app.ts 保持一致
$cfgPath = if ($env:WEBSEARCH_CONFIG) {
  $env:WEBSEARCH_CONFIG
} else {
  $base = if ($env:WEBSEARCH_HOME) { $env:WEBSEARCH_HOME } else { Join-Path $env:USERPROFILE ".websearch" }
  Join-Path $base "config.json"
}
$port = 8787
if (Test-Path $cfgPath) {
  try {
    $j = Get-Content $cfgPath -Raw | ConvertFrom-Json
    if ($j.server.port) { $port = [int]$j.server.port }
  } catch { }
}

Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue

# 看门狗是 2026-11-29 加的，老机器上没有，删不到也正常
& schtasks.exe /delete /tn "SuperSearch-Watchdog" /f 2>$null | Out-Null

# 停外壳不会带走 node 子进程。匹配要同时满足「跑的是 dist\main.js」和
# 「要么在本次仓库目录下、要么监听本 hub 的端口」——只按 dist\main.js 会误杀
# 别的项目的同名入口
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object {
    $_.CommandLine -like '*dist\main.js*' -and -not ($_.CommandLine -like '*--stdio*') -and (
      $_.CommandLine -like ('*' + $repo + '*') -or $_.CommandLine -like ('*--port ' + $port + '*')
    )
  } |
  ForEach-Object {
    # /T 连同 cmd→npx→node 整棵树：只杀顶层会把孙进程留成孤儿继续占端口
    & taskkill.exe /PID $_.ProcessId /T /F 2>$null | Out-Null
    Write-Host ("killed tree " + $_.ProcessId)
  }

# open-websearch 守护进程：按配置端口找监听者，确认是 open-websearch 再杀
$owsPorts = @(3001, 3012)
if (Test-Path $cfgPath) {
  try {
    $j = Get-Content $cfgPath -Raw | ConvertFrom-Json
    $owsPorts = @($j.integrations.openWebSearch.instances | ForEach-Object { [int]$_.port })
  } catch { }
}
foreach ($p in $owsPorts) {
  $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  foreach ($conn in @($c)) {
    if (-not $conn) { continue }
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $conn.OwningProcess) -ErrorAction SilentlyContinue
    if ($proc -and $proc.CommandLine -like '*open-websearch*') {
      & taskkill.exe /PID $conn.OwningProcess /T /F 2>$null | Out-Null
      Write-Host ("killed open-websearch " + $conn.OwningProcess + " on " + $p)
    }
  }
}

Write-Host "Scheduled task '$TaskName' removed."
