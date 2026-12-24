param(
  [string]$TaskName = "SuperSearch",
  [int]$Port = 0
)

$ErrorActionPreference = 'Continue'

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

# 配置路径与 data 目录跟随环境变量，和 src/main.ts / src/app.ts 保持一致
$cfgPath = if ($env:WEBSEARCH_CONFIG) {
  $env:WEBSEARCH_CONFIG
} else {
  $base = if ($env:WEBSEARCH_HOME) { $env:WEBSEARCH_HOME } else { Join-Path $env:USERPROFILE ".websearch" }
  Join-Path $base "config.json"
}

$ports = @()
if (Test-Path $cfgPath) {
  try {
    $j = Get-Content $cfgPath -Raw | ConvertFrom-Json
    $ports = @($j.integrations.openWebSearch.instances | ForEach-Object { [int]$_.port })
    # 显式 -Port 优先（安装时端口被烤进任务 action，配置里的 server.port 只是默认值）
    if ($Port -le 0 -and $j.server.port) { $Port = [int]$j.server.port }
  } catch { }
}
if ($ports.Count -eq 0) { $ports = @(3001, 3012) }
if ($Port -le 0) { $Port = 8787 }

# 停之前先记下匹配的 pid：后面用「出现了新的 pid」证明是新实例，而不是旧进程还在答
$before = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object {
    $_.CommandLine -like '*dist\main.js*' -and -not ($_.CommandLine -like '*--stdio*') -and (
      $_.CommandLine -like ('*' + $repo + '*') -or $_.CommandLine -like ('*--port ' + $Port + '*')
    )
  } | ForEach-Object { $_.ProcessId })

Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $before -contains $_.ProcessId } |
  ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host ("killed hub " + $_.ProcessId)
  }

foreach ($p in $ports) {
  $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  foreach ($conn in @($c)) {
    if (-not $conn) { continue }
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $conn.OwningProcess) -ErrorAction SilentlyContinue
    # 3001 这类端口上往往是用户自己的 dev server：只杀确认是 open-websearch 的
    if (-not $proc -or $proc.CommandLine -notlike '*open-websearch*') {
      Write-Host ("port " + $p + " held by pid " + $conn.OwningProcess + " (not open-websearch), left alone")
      continue
    }
    Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
    Write-Host ("killed open-websearch " + $conn.OwningProcess + " on " + $p)
  }
}

Start-Sleep -Seconds 2

# MultipleInstances=IgnoreNew 下，旧任务实例仍被记为 Running 时 Start 会被静默忽略，
# 只能等 25 秒超时失败；先显式 Stop 再 Start，和 install-task / fix-task 保持一致
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

# 从受限子进程里调 Start-ScheduledTask 可能被宿主打断；schtasks /run 走另一条路径兜底
$started = $false
try {
  Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
  $started = $true
} catch {
  Write-Host ("Start-ScheduledTask failed (" + $_.Exception.Message + "), falling back to schtasks /run")
}
if (-not $started) {
  schtasks /run /tn $TaskName | Out-Null
  # 原生命令的非零退出码不会进 catch，必须显式看 $LASTEXITCODE
  if ($LASTEXITCODE -eq 0) {
    $started = $true
  } else {
    Write-Host ("schtasks /run failed, exit " + $LASTEXITCODE)
  }
}
if (-not $started) {
  Write-Host "could not start the scheduled task - run 'schtasks /run /tn $TaskName' manually"
  exit 1
}

Write-Host "task started, waiting for port $Port ..."

for ($i = 0; $i -lt 25; $i++) {
  Start-Sleep -Seconds 1
  $newPids = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object {
      $_.CommandLine -like '*dist\main.js*' -and -not ($_.CommandLine -like '*--stdio*') -and (
        $_.CommandLine -like ('*' + $repo + '*') -or $_.CommandLine -like ('*--port ' + $Port + '*')
      )
    } | ForEach-Object { $_.ProcessId })
  $fresh = @($newPids | Where-Object { $before -notcontains $_ })
  # 新 pid 只证明进程起来了，还要等端口真正 LISTEN 才算可用
  $listening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if ($fresh.Count -gt 0 -and $listening) {
    Write-Host ("hub is up on " + $Port + " (pid " + ($fresh -join ',') + ")")
    exit 0
  }
}

Write-Host ("hub did not come up within 25s - check " + $env:USERPROFILE + "\.websearch\logs\hub-" + $Port + ".err.log")
exit 1
