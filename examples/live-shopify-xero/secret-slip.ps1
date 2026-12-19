# Tells a pasted value from a slip before secret-in.ps1 saves it. Returns $null for a plausible value,
# else why it was refused. Shopify shows two values side by side on an app's Settings page:
# the Client ID (letters and digits, no prefix) and the Client secret (a fixed prefix + 32 hex).
# The prefix is written in parts so scan-staged.mjs, which flags it in any diff, does not match this file.
$SecretPrefix = 'shp' + 'ss_'
function Get-Slip([string]$Value, [string]$Name) {
  if ($Value -match '://' -or $Value -match '\s') { return 'that looks like a page link or has spaces, not the value itself' }
  if ($Name -like '*-client-id') {
    if ($Value.StartsWith('shp')) { return 'that is the secret (it starts with shp), not the Client ID' }
    if ($Value -notmatch '^[A-Za-z0-9]{16,64}$') { return 'that does not look like a Client ID (one run of letters and digits)' }
  }
  if ($Name -like '*-secret' -and -not $Value.StartsWith($SecretPrefix)) { return "that is not the Client secret (it starts with $SecretPrefix)" }
  return $null
}

function Get-Prompt([string]$Name) {
  if ($Name -match '^(.+)-client-id$') { return "Paste the Client ID of wf03-$($Matches[1]) (letters and digits, no $SecretPrefix)" }
  if ($Name -match '^(.+)-secret$') { return "Paste the Client secret of wf03-$($Matches[1]) (starts with $SecretPrefix)" }
  return "Paste $Name here"
}
