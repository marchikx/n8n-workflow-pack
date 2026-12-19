# Walks the owner through the four Shopify values, one app at a time: shows the app's Settings page link
# (Enter opens it in the browser), then asks for its Client ID and Client secret through secret-in.ps1.
# Values stay hidden and are saved encrypted (DPAPI); links come from state.json, nothing is hardcoded.
#   & .\keys-in.ps1
param([string]$State)
$ErrorActionPreference = 'Stop'
# The state folder is defined once, in state.mjs (WF03_STATE or the default there).
if (-not $State) { $mod = ([Uri](Join-Path $PSScriptRoot 'state.mjs')).AbsoluteUri; $State = (& node --input-type=module -e "const m = await import('$mod'); console.log(m.STATE_DIR)").Trim() }
. (Join-Path $PSScriptRoot 'secret-slip.ps1')
$s = Get-Content (Join-Path $State 'state.json') -Raw | ConvertFrom-Json
$apps = @('reader', 'driver')
for ($i = 0; $i -lt $apps.Count; $i++) {
  $app = $apps[$i]
  $url = "https://dev.shopify.com/dashboard/$($s.shopifyOrg.id)/apps/$($s.apps.$app.appId)/settings"
  Write-Host ''
  Write-Host "=== Step $($i + 1) of $($apps.Count): app wf03-$app ==="
  Write-Host "Its Settings page: $url"
  Write-Host "That page shows two values: the Client ID (letters and digits) and the Client secret (starts with $SecretPrefix)."
  # Hidden too: a value pasted here by mistake must not show on screen.
  Read-Host -AsSecureString 'Press Enter to open the page in your browser' | Out-Null
  Start-Process $url
  foreach ($kind in 'client-id', 'secret') {
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'secret-in.ps1') -Name "$app-$kind" -State $State
    if ($LASTEXITCODE -ne 0) { Write-Host 'Stopped. Run .\keys-in.ps1 again to start over.'; exit 1 }
  }
}
Write-Host ''
Write-Host 'All four values saved. Tell Claude: done.'
