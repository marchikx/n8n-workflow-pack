# Starts the live run, or starts it again after a reboot, in the order the run needs:
#   ports free -> cloudflared quick tunnel -> n8n with WEBHOOK_URL = the tunnel -> proxy (the tunnel's only target).
# Processes run detached and hidden; their PIDs and the tunnel address go to state.json.
# A new tunnel address means the Shopify subscriptions point at a dead address: a new T0 (see README of this folder).
#   & .\restore.ps1          start everything
#   & .\restore.ps1 -Stop    stop the processes whose PIDs are in state.json
param(
  [string]$State = (Join-Path $env:USERPROFILE 'wf03-live'),
  [int]$N8nPort = 5690, [int]$BrokerPort = 5691, [int]$ProxyPort = 5692,
  [switch]$Stop
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$stateFile = Join-Path $State 'state.json'
$logs = Join-Path $State 'logs'
New-Item -ItemType Directory -Force -Path $logs, (Join-Path $State 'n8n'), (Join-Path $State 'raw') | Out-Null

function Read-State { if (Test-Path $stateFile) { Get-Content -Raw $stateFile | ConvertFrom-Json } else { [pscustomobject]@{} } }
function Save-State($st) {
  $st | Add-Member -NotePropertyName updatedAt -NotePropertyValue ((Get-Date).ToUniversalTime().ToString('o')) -Force
  [IO.File]::WriteAllText($stateFile, ($st | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding $false))
}
function Stop-Ours($procId, $names) {
  if (-not $procId) { return }
  $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if ($p -and ($names -contains $p.ProcessName)) { Stop-Process -Id $procId -Force; Write-Host "stopped $($p.ProcessName) $procId" }
}
function Wait-Until($seconds, [scriptblock]$ok) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) { $r = & $ok; if ($r) { return $r }; Start-Sleep -Milliseconds 700 }
  return $null
}

$st = Read-State
if ($Stop) {
  if ($st.pids) { Stop-Ours $st.pids.proxy @('node'); Stop-Ours $st.pids.n8n @('node'); Stop-Ours $st.pids.cloudflared @('cloudflared') }
  $st | Add-Member -NotePropertyName pids -NotePropertyValue $null -Force
  Save-State $st
  return
}

# 1. ports
foreach ($p in $N8nPort, $BrokerPort, $ProxyPort) {
  if (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) { throw "port $p is busy: run restore.ps1 -Stop first, or find what holds it" }
}

# 2. tunnel (quick tunnel: a new random trycloudflare.com address each start)
$cf = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $cf) { $cf = Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe' }
$cfLog = Join-Path $logs 'cloudflared.log'
Remove-Item $cfLog -ErrorAction SilentlyContinue
$cfProc = Start-Process -FilePath $cf -ArgumentList @('tunnel', '--no-autoupdate', '--url', "http://127.0.0.1:$ProxyPort", '--logfile', "`"$cfLog`"") -WindowStyle Hidden -PassThru
$tunnel = Wait-Until 90 { if (Test-Path $cfLog) { $m = Select-String -Path $cfLog -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1; if ($m) { $m.Matches[0].Value } } }
if (-not $tunnel) { Stop-Process -Id $cfProc.Id -Force; throw "no tunnel address in $cfLog after 90 s" }

# 3. n8n, separate from any other n8n on this computer; production executions run in parallel (no concurrency limit)
$n8nBin = Join-Path $env:APPDATA 'npm\node_modules\n8n\bin\n8n'
$env:N8N_USER_FOLDER = Join-Path $State 'n8n'
$env:N8N_PORT = "$N8nPort"; $env:N8N_RUNNERS_BROKER_PORT = "$BrokerPort"; $env:N8N_LISTEN_ADDRESS = '127.0.0.1'
$env:N8N_EDITOR_BASE_URL = "http://localhost:$N8nPort/"; $env:WEBHOOK_URL = "$tunnel/"
$env:N8N_DIAGNOSTICS_ENABLED = 'false'; $env:N8N_VERSION_NOTIFICATIONS_ENABLED = 'false'; $env:N8N_TEMPLATES_ENABLED = 'false'
$env:N8N_PERSONALIZATION_ENABLED = 'false'; $env:N8N_SECURE_COOKIE = 'false'
Remove-Item Env:N8N_CONCURRENCY_PRODUCTION_LIMIT -ErrorAction SilentlyContinue
$n8nProc = Start-Process -FilePath 'node' -ArgumentList @("`"$n8nBin`"", 'start') -WorkingDirectory $State -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput (Join-Path $logs 'n8n.out.log') -RedirectStandardError (Join-Path $logs 'n8n.err.log')
$up = Wait-Until 240 { try { (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$N8nPort/healthz" -TimeoutSec 3).StatusCode -eq 200 } catch { $false } }
if (-not $up) { throw "n8n did not answer /healthz in 240 s; see $logs\n8n.err.log" }

# 4. proxy
$proxyProc = Start-Process -FilePath 'node' -ArgumentList @("`"$(Join-Path $here 'proxy.mjs')`"", '--listen', "$ProxyPort", '--upstream', "http://127.0.0.1:$N8nPort", '--state', "`"$State`"") `
  -WorkingDirectory $State -WindowStyle Hidden -PassThru
$proxyOk = Wait-Until 20 { try { Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$ProxyPort/rest/login" -TimeoutSec 3 | Out-Null; $false } catch { $_.Exception.Response.StatusCode.value__ -eq 404 } }
if (-not $proxyOk) { throw 'proxy did not start (expected 404 on /rest/login)' }

# 5. state
$previous = $st.tunnelUrl
$st | Add-Member -NotePropertyName pids -NotePropertyValue ([pscustomobject]@{ cloudflared = $cfProc.Id; n8n = $n8nProc.Id; proxy = $proxyProc.Id }) -Force
$st | Add-Member -NotePropertyName ports -NotePropertyValue ([pscustomobject]@{ n8n = $N8nPort; broker = $BrokerPort; proxy = $ProxyPort }) -Force
$st | Add-Member -NotePropertyName tunnelUrl -NotePropertyValue $tunnel -Force
$st | Add-Member -NotePropertyName tunnelStartedAt -NotePropertyValue ((Get-Date).ToUniversalTime().ToString('o')) -Force
if ($previous -and $previous -ne $tunnel) {
  $st | Add-Member -NotePropertyName tunnelChangedSinceT0 -NotePropertyValue ([bool]$st.t0) -Force
  Write-Host 'NEW TUNNEL ADDRESS: the Shopify subscriptions still point at the old one (new T0 needed if T0 was set)'
}
Save-State $st
Write-Host "tunnel  $tunnel"
Write-Host "n8n     http://localhost:$N8nPort/  pid $($n8nProc.Id)"
Write-Host "proxy   127.0.0.1:$ProxyPort  pid $($proxyProc.Id); cloudflared pid $($cfProc.Id)"
