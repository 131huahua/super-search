param(
  [int]$Port = 0,
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
  [string]$TaskName = ""
)

# 端口/任务名从配置里取：install-task.ps1 -Port 9000 -TaskName X 是受支持的非默认安装
$cfgPath = if ($env:WEBSEARCH_CONFIG) {
  $env:WEBSEARCH_CONFIG
} else {
  $baseDir = if ($env:WEBSEARCH_HOME) { $env:WEBSEARCH_HOME } else { Join-Path $env:USERPROFILE ".websearch" }
  Join-Path $baseDir "config.json"
}
if ($Port -le 0) {
  $Port = 8787
  if (Test-Path $cfgPath) {
    try {
      $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
      if ($cfg.server.port) { $Port = [int]$cfg.server.port }
    } catch { }
  }
}
if (-not $TaskName) {
  $TaskName = if ($env:WEBSEARCH_TASK) { $env:WEBSEARCH_TASK } else { "SuperSearch" }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$entry = Join-Path $Repo "dist\main.js"
if (-not (Test-Path $entry)) {
  throw "dist\main.js not found. Run 'npm run build' first."
}

$node = (Get-Command node -ErrorAction Stop).Source
$base = "http://127.0.0.1:$Port"

function Test-Hub {
  try {
    $res = Invoke-WebRequest -Uri "$base/api/status" -TimeoutSec 2 -UseBasicParsing
    return $res.StatusCode -eq 200
  } catch {
    # 配了 authToken 时 /api/status 回 401：能回 401 就说明 hub 活着
    $code = 0
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    return $code -eq 401
  }
}

function Test-PortBusy {
  return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

function Start-Hub {
  if (Test-Hub) { return }
  # 优先走计划任务：Start-Process 拉起的实例不属于任务，RestartCount /
  # MultipleInstances / 隐藏启动都管不到，日志也不会重定向
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    try { Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch { }
  } else {
    Start-Process -FilePath $node `
      -ArgumentList "`"$entry`" --port $Port" `
      -WorkingDirectory $Repo `
      -WindowStyle Hidden | Out-Null
  }
  # createApp 会先探活（最长 10s）再等 open-websearch（最长 20s）才 listen，
  # 20 秒窗口会把正常启动误报成「端口仍被占用」
  for ($i = 0; $i -lt 100; $i++) {
    Start-Sleep -Milliseconds 400
    if (Test-Hub) { return }
  }
}

function Get-HubNeedle {
  # 用路径分隔符拼出来，避免在这一层写反斜杠字面量：
  # 多一层转义就变成非法正则 \m，运行时直接抛错
  return 'dist' + [System.IO.Path]::DirectorySeparatorChar + 'main.js'
}

function Stop-Hub {
  $needle = Get-HubNeedle
  # 先认端口：服务本身监听 $Port，进程号最准，也不受启动时用的是哪种斜杠影响。
  # 端口也可能被别的程序占着，确认命令行是我们的 main.js 才动手
  $procs = @()
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($listener) {
    $candidate = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
    if ($candidate -and $candidate.CommandLine -and (($candidate.CommandLine -replace '/', '\')).Contains($needle)) {
      $procs += $candidate
    }
  }
  # 端口空着（服务挂了或没起来）时退回到命令行匹配；stdio 子进程属于别的客户端
  # （dsh 之类），碰了会把人家打断
  if ($procs.Count -eq 0) {
    $procs = Get-CimInstance Win32_Process | Where-Object {
      if (-not $_.CommandLine) { return $false }
      $cmd = $_.CommandLine -replace '/', '\'
      # 只按 dist\main.js 匹配会误杀其它项目（这是很常见的构建入口名）
      return $cmd.Contains($needle) -and $cmd.Contains($Repo) -and (-not $cmd.Contains('--stdio'))
    }
  }
  foreach ($proc in $procs) {
    # /T 连 open-websearch 的 npx 外壳一起收，否则孙进程会活下来继续占端口
    & taskkill.exe /PID $proc.ProcessId /T /F 2>$null | Out-Null
  }
  # 等端口真的空出来，进程退出和端口释放之间有个间隙
  for ($i = 0; $i -lt 15; $i++) {
    if (-not (Test-PortBusy)) { return }
    Start-Sleep -Milliseconds 200
  }
}

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Application
$icon.Text = "Super Search"
$icon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$open = $menu.Items.Add("Open panel")
$open.add_Click({ Start-Hub; Start-Process "$base/" })

$restart = $menu.Items.Add("Restart service")
$restart.add_Click({
  Stop-Hub
  Start-Hub
  if (-not (Test-Hub)) {
    $icon.ShowBalloonTip(4000, "Super Search", "重启失败：端口 $Port 可能仍被占用", [System.Windows.Forms.ToolTipIcon]::Warning)
  }
})

[void]$menu.Items.Add("-")

$quit = $menu.Items.Add("Quit tray")
$quit.add_Click({
  $icon.Visible = $false
  $icon.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$icon.ContextMenuStrip = $menu
$icon.add_MouseDoubleClick({ Start-Hub; Start-Process "$base/" })

Start-Hub
[System.Windows.Forms.Application]::Run()
