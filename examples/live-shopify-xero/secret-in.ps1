# Asks for one secret without showing it and stores it encrypted for the current Windows user (DPAPI).
# Nothing is printed but its length. Used for the Shopify client secrets of wf03-reader and wf03-driver.
#   & .\secret-in.ps1 -Name reader-secret
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^[a-z0-9-]+$')][string]$Name,
  [string]$State = (Join-Path $env:USERPROFILE 'wf03-live')
)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $State 'secrets'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$secure = Read-Host -AsSecureString "Paste $Name here (it stays hidden), then press Enter"
if ($secure.Length -eq 0) { Write-Host 'nothing saved: the value was empty'; exit 1 }
$file = Join-Path $dir "$Name.dpapi"
$encrypted = ConvertFrom-SecureString -SecureString $secure
[IO.File]::WriteAllText($file, $encrypted, (New-Object Text.UTF8Encoding $false))
Write-Host "saved, $($secure.Length) chars -> $Name"
