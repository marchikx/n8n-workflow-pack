# powershell -NoProfile -File .\secret-slip.test.ps1  -> prints each case and exits 1 on a failure.
. (Join-Path $PSScriptRoot 'secret-slip.ps1')
$id = '0123456789abcdef0123456789abcdef'
$secret = $SecretPrefix + '0123456789abcdef0123456789abcdef'
$cases = @(
  @{ n = 'reader-client-id'; v = 'https://dev.shopify.com/dashboard/1/apps/2/settings'; ok = $false },
  @{ n = 'reader-client-id'; v = $secret; ok = $false },
  @{ n = 'reader-client-id'; v = 'abc def'; ok = $false },
  @{ n = 'reader-client-id'; v = $id; ok = $true },
  @{ n = 'driver-secret'; v = $id; ok = $false },
  @{ n = 'driver-secret'; v = $secret; ok = $true },
  @{ n = 'other-name'; v = 'anything-goes'; ok = $true }
)
$failed = 0
foreach ($c in $cases) {
  $slip = Get-Slip $c.v $c.n
  $pass = ($null -eq $slip) -eq $c.ok
  if (-not $pass) { $failed++ }
  '{0} {1,-18} ok={2,-5} slip={3}' -f ($(if ($pass) { 'PASS' } else { 'FAIL' })), $c.n, $c.ok, $slip
}
if ((Get-Prompt 'driver-client-id') -notlike '*Client ID of wf03-driver*') { $failed++; 'FAIL prompt' } else { 'PASS prompt' }
if ($failed) { exit 1 }
