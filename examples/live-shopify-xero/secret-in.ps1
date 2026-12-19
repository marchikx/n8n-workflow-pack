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
. (Join-Path $PSScriptRoot 'secret-slip.ps1')
# A slip (a page link, the secret in the id slot, the id in the secret slot) is refused and asked again, not saved.
$secure = $null
for ($try = 1; $try -le 3 -and $null -eq $secure; $try++) {
  $secure = Read-Host -AsSecureString "$(Get-Prompt $Name) - it stays hidden, then press Enter"
  if ($secure.Length -eq 0) { Write-Host 'nothing saved: the value was empty'; exit 1 }
  $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $slip = Get-Slip ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p)) $Name }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }
  if ($slip) { Write-Host "$slip. Copy the right value and paste again."; $secure = $null }
}
if ($null -eq $secure) { Write-Host 'nothing saved'; exit 1 }
$file = Join-Path $dir "$Name.dpapi"
$encrypted = ConvertFrom-SecureString -SecureString $secure
[IO.File]::WriteAllText($file, $encrypted, (New-Object Text.UTF8Encoding $false))
Write-Host "saved, $($secure.Length) chars -> $Name"
