param(
  [string]$TaskName = "SuperSearch",
  [string]$WatchdogName = "SuperSearch-Watchdog",
  [int]$Port = 0
)

# 这段做什么：把 SuperSearch 的启动方式从「可见控制台的 cmd.exe」换成
# 「wscript + 隐藏 VBS」，并注册一个每 5 分钟的看门狗任务。
# 输入：主任务名 / 看门狗任务名 / 端口；输出：无文件，最后打印结果。
#
# 为什么要换：交互式登录任务里的 cmd.exe 会带一个可见的黑窗口。窗口被关掉
# （或误按 Ctrl-C）会发 CTRL_CLOSE_EVENT，node 以 0xC000013A 退出，任务重试
# 3 次后放弃——表现就是"每次登录后搜索都要重新连接"。

$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

# 不传 -Port 时读配置里的 server.port：既有安装可能装在非默认端口
if ($Port -le 0) {
  $Port = 8787
  $cfgPath = if ($env:WEBSEARCH_CONFIG) {
    $env:WEBSEARCH_CONFIG
  } else {
    $base = if ($env:WEBSEARCH_HOME) { $env:WEBSEARCH_HOME } else { Join-Path $env:USERPROFILE ".websearch" }
    Join-Path $base "config.json"
  }
  if (Test-Path $cfgPath) {
    try {
      $j = Get-Content $cfgPath -Raw | ConvertFrom-Json
      if ($j.server.port) { $Port = [int]$j.server.port }
    } catch { }
  }
}

# 任务不存在时后面的 Set-ScheduledTask 会抛；而 node 已经在停旧实例那一步被杀掉了。
# 先判存在性，避免「杀完才失败」
if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
  Write-Host "ERROR：计划任务 $TaskName 不存在，请先运行 scripts\install-task.ps1"
  exit 1
}
$vbs = Join-Path $repo 'scripts\run-hub-hidden.vbs'
$watchVbs = Join-Path $repo 'scripts\ensure-hub-hidden.vbs'
$node = (Get-Command node -ErrorAction Stop).Source

if (-not (Test-Path $vbs)) { throw "缺少启动脚本：$vbs" }
if (-not (Test-Path $watchVbs)) { throw "缺少看门狗脚本：$watchVbs" }

# 1) 先停旧实例：只停任务外壳不会带走 node 孙进程，旧进程继续占端口，
#    新起的隐藏实例会 EADDRINUSE 直接退出
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object {
    $_.CommandLine -like '*dist\main.js*' -and $_.CommandLine -like ('*--port ' + $Port + '*')
  } |
  ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host ("stopped hub " + $_.ProcessId)
  }
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

# 旧进程可能因为权限不足/命令行不匹配没被杀掉；端口还被占时新实例会 EADDRINUSE，
# 而 /api/status 旧实例照样能答，所以必须在这里确认端口真空出来
$free = $false
for ($i = 0; $i -lt 15; $i++) {
  if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
    $free = $true
    break
  }
  Start-Sleep -Milliseconds 300
}
if (-not $free) {
  Write-Host "ERROR：端口 $Port 仍被占用，旧实例没停掉；先手动结束它再重新运行本脚本"
  exit 1
}

# 2) 主任务改成隐藏启动
$action = New-ScheduledTaskAction -Execute 'wscript.exe' `
  -Argument ('"' + $vbs + '" ' + $Port + ' "' + $node + '"') `
  -WorkingDirectory $repo
Set-ScheduledTask -TaskName $TaskName -Action $action | Out-Null
Write-Host "主任务已改为隐藏启动：$vbs"

# 3) 看门狗：每 5 分钟探一次同一个端口，活着就什么都不做
$tr = 'wscript.exe "' + $watchVbs + '" ' + $Port
& schtasks.exe /create /tn $WatchdogName /sc minute /mo 5 /tr $tr /f | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Host ("WARN：看门狗注册失败（exit " + $LASTEXITCODE + "）")
} else {
  Write-Host "看门狗已注册：$WatchdogName（每 5 分钟，端口 $Port）"
}

# 4) 起主任务并验证。配了 authToken 时 /api/status 回 401，那也算活着
Start-ScheduledTask -TaskName $TaskName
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

if ($ok) {
  Write-Host "OK：hub 已隐藏启动，端口 $Port 探活通过，看门狗每 5 分钟巡检。"
} else {
  Write-Host "WARN：任务已更新，但 10 秒内没探到 $Port。看 ~/.websearch/logs/hub-$Port.err.log"
}
