param([int]$Port = 8787)

# 这段做什么：探活 Super Search，没起来就用隐藏方式拉起并确认真的起来了。
# 输入：端口（默认 8787）；输出：退出码 0 = 活着/拉起成功，1 = 拉起失败。
# 为什么需要它：主任务在 hub 被误关后最多重试 3 次就放弃；
# 由一个每 5 分钟的看门狗兜底，才不会有"重启后一整天搜索都连不上"。

$ErrorActionPreference = 'SilentlyContinue'

function Test-Hub {
  try {
    $res = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/status" -TimeoutSec 3 -UseBasicParsing
    return $res.StatusCode -eq 200
  } catch {
    # 配了 server.authToken 时这个端点会回 401；能回 401 就说明 hub 活着
    $code = 0
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    return $code -eq 401
  }
}

if (Test-Hub) { exit 0 }

$node = (Get-Command node).Source
if (-not $node) { exit 1 }

$vbs = Join-Path $PSScriptRoot 'run-hub-hidden.vbs'
$started = $null
if (Test-Path $vbs) {
  # 走 wscript：没有控制台窗口，不会被误关；Start-Process 立即返回，看门狗不占进程
  $started = Start-Process -FilePath 'wscript.exe' `
    -ArgumentList @("`"$vbs`"", "$Port", "`"$node`"") `
    -WindowStyle Hidden -PassThru
} else {
  # cmd /c 的引号规则：命令以引号开头时 cmd 会吃掉首尾两个引号，
  # 所以整个命令行外要再包一层引号
  $launcher = Join-Path $PSScriptRoot 'run-hub.cmd'
  $line = '/c ""' + $launcher + '" ' + $Port + ' "' + $node + '""'
  $started = Start-Process -FilePath 'cmd.exe' -ArgumentList $line -WindowStyle Hidden `
    -WorkingDirectory (Split-Path -Parent $PSScriptRoot) -PassThru
}

if (-not $started) {
  Write-Host "failed to launch hub on port $Port"
  exit 1
}

# 拉起后确认端口真的起来了：wscript 被策略禁用 / 脚本缺失时 Start-Process 不报错，
# 但 hub 根本没起，不能无条件报成功
# node 冷启动 + ESM 加载在慢盘上可能超过 5 秒；窗口太短会误报失败并产生告警
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-Hub) { exit 0 }
}
Write-Host "hub did not answer on port $Port after launch"
exit 1
