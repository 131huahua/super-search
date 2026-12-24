param(
  [string]$TaskName = "SuperSearch",
  [int]$Port = 0,
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
  [switch]$NoRedirect
)

$ErrorActionPreference = "Stop"

# 未显式传 -Port 时从配置读，与 restart/tray/uninstall 保持一致：
# 写死 8787 会与配置改过的端口互相「看不见」，tray 报重启失败、面板打开错端口
if (-not $PSBoundParameters.ContainsKey('Port')) {
  $configPath = if ($env:WEBSEARCH_CONFIG) { $env:WEBSEARCH_CONFIG } else { Join-Path $env:USERPROFILE '.websearch\config.json' }
  if (Test-Path -LiteralPath $configPath) {
    try {
      $cfg = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
      $cfgPort = [int]$cfg.server.port
      if ($cfgPort -gt 0) { $Port = $cfgPort }
    } catch {
      Write-Host "  WARN: config port unreadable, falling back to 8787"
    }
  }
}
if ($Port -le 0) { $Port = 8787 }

$entry = Join-Path $Repo "dist\main.js"
if (-not (Test-Path $entry)) {
  throw "dist\main.js not found. Run 'npm run build' first."
}

$node = (Get-Command node -ErrorAction Stop).Source

if ($NoRedirect) {
  # 旧行为：直接跑 node，进程输出丢弃
  $action = New-ScheduledTaskAction -Execute $node `
    -Argument "`"$entry`" --port $Port" `
    -WorkingDirectory $Repo
} else {
  # 默认：经 wscript + 隐藏 VBS 启动 run-hub.cmd。
  # 不能用 cmd.exe 直接跑：交互式登录任务会带一个可见控制台窗口，
  # 窗口被关就发 CTRL_CLOSE_EVENT，node 以 0xC000013A 退出。
  $launcher = Join-Path $Repo "scripts\run-hub.cmd"
  $hidden = Join-Path $Repo "scripts\run-hub-hidden.vbs"
  if (-not (Test-Path $launcher)) {
    throw "scripts\run-hub.cmd not found (use -NoRedirect to skip log redirection)."
  }
  if (-not (Test-Path $hidden)) {
    throw "scripts\run-hub-hidden.vbs not found."
  }
  $action = New-ScheduledTaskAction -Execute "wscript.exe" `
    -Argument "`"$hidden`" $Port `"$node`"" `
    -WorkingDirectory $Repo
}

$trigger = New-ScheduledTaskTrigger -AtLogOn

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Description "Super Search multi-engine search MCP server" `
  -Force | Out-Null

# 先停旧实例再启动：MultipleInstances=IgnoreNew 下旧实例还在跑时，新配置的启动会被忽略
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500
# 停外壳不会带走 node 孙进程：端口还被旧实例占着时新实例会 EADDRINUSE，
# 而探活会被旧实例以 200 应答，脚本会误报成功
# 变量名不能叫 $repo：PowerShell 大小写不敏感，会覆盖入参 -Repo
$repoPath = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object {
    $_.CommandLine -like '*dist\main.js*' -and -not ($_.CommandLine -like '*--stdio*') -and (
      $_.CommandLine -like ('*' + $repoPath + '*') -or $_.CommandLine -like ('*--port ' + $Port + '*')
    )
  } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
for ($i = 0; $i -lt 15; $i++) {
  if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 300
}
# 端口还占着就说明旧实例没被杀掉（命令行匹配不到 / 进程退出慢）。此时启动新实例
# 只会 EADDRINUSE 秒退，而探活会被旧实例 200 应答，最终打印假成功
if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
  throw "port $Port is still in use after stopping the old instance; aborting instead of reporting a false success"
}
Start-ScheduledTask -TaskName $TaskName

# 验证真的起来了：/api/status 回 200 或 401（配了 authToken）都算活着
$ok = $false
for ($i = 0; $i -lt 20; $i++) {
  try {
    $res = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/status" -TimeoutSec 2 -UseBasicParsing
    if ($res.StatusCode -eq 200) { $ok = $true; break }
  } catch {
    $code = 0
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    if ($code -eq 401) { $ok = $true; break }
    Start-Sleep -Milliseconds 500
  }
}
if (-not $ok) { Write-Host "  WARN: task registered but hub did not answer on port $Port yet" }

# 看门狗：每 5 分钟探一次 8787，hub 被误关后自动拉起。
# 主任务自身的 RestartCount 只有 3 次，扛不住「窗口被关」这种反复发生的死法
$watchdog = "SuperSearch-Watchdog"
$watchVbs = Join-Path $Repo "scripts\ensure-hub-hidden.vbs"
if (Test-Path $watchVbs) {
  # 端口必须传给看门狗：装到 9000 上的 hub 不能被按默认 8787 探活，
  # 否则挂掉不会被拉起，反而会在 8787 上多拉一个实例
  & schtasks.exe /create /tn $watchdog /sc minute /mo 5 `
    /tr ('wscript.exe "' + $watchVbs + '" ' + $Port) /f | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Host ("  watchdog: registration failed (exit " + $LASTEXITCODE + ")")
  }
}

Write-Host "Scheduled task '$TaskName' registered and started."
if (Test-Path $watchVbs) { Write-Host "  watchdog: $watchdog (every 5 minutes, port $Port)" }
Write-Host "  node  : $node"
Write-Host "  entry : $entry"
Write-Host "  panel : http://127.0.0.1:$Port/"
if ($NoRedirect) {
  Write-Host "  logs  : (disabled, -NoRedirect)"
} else {
  Write-Host "  logs  : $env:USERPROFILE\.websearch\logs\hub-$Port.{out,err}.log"
}
Write-Host "Remove with: powershell -ExecutionPolicy Bypass -File scripts\uninstall-task.ps1"
