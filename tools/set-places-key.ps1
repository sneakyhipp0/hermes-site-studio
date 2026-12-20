# Store the Google Places API key Site Studio uses to fill in Business Profile details, without it
# ever appearing on screen, in chat, in a command line or in a plain file.
#   powershell -ExecutionPolicy Bypass -File set-places-key.ps1
# The key is encrypted with Windows' per-user protection (DPAPI): only this Windows account on this PC
# can read it back. It is checked with Google before it is kept (an ID-only search, which Google does
# not charge for).
$ErrorActionPreference = 'Stop'
$hh = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:LOCALAPPDATA 'hermes' }
$dir = Join-Path $hh 'site-studio\secrets'
$file = Join-Path $dir 'places-key.dpapi'
Write-Host 'Paste the Google Places API key (it will not be shown), then press Enter.'
Write-Host 'Find it in Google Cloud: APIs & Services -> Credentials -> click the key -> Show key.'
$s = Read-Host 'Key (hidden)' -AsSecureString
$t = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)).Trim()
if ($t.Length -lt 30 -or $t -notmatch '^[A-Za-z0-9_\-]+$') { $t = $null; Write-Host 'That does not look like a Google API key (they start with AIza). Nothing was kept.' -ForegroundColor Yellow; exit 1 }
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$h = @{ 'X-Goog-Api-Key' = $t; 'X-Goog-FieldMask' = 'places.id' }
$body = '{"textQuery":"coffee shop Seattle WA","pageSize":1}'
try {
  $null = Invoke-RestMethod -Method Post -Uri 'https://places.googleapis.com/v1/places:searchText' -Headers $h -Body $body -ContentType 'application/json' -TimeoutSec 30
} catch {
  $t = $null; $h = $null
  $why = ''
  try { $why = (($_.ErrorDetails.Message | ConvertFrom-Json).error.message) } catch { }
  if ($why -match 'has not been used|is disabled') { Write-Host 'Places API (New) is not switched on in the Site Studio project yet. Enable it, wait a minute, and run this again. Nothing was kept.' -ForegroundColor Yellow }
  elseif ($why -match 'billing') { Write-Host 'Google wants a billing account on the Site Studio project first. Nothing was kept.' -ForegroundColor Yellow }
  else { Write-Host 'Google did not accept that key. Check it is restricted to "Places API (New)" and copied in full. Nothing was kept.' -ForegroundColor Yellow }
  exit 1
}
$t = $null; $h = $null
New-Item -ItemType Directory -Force $dir | Out-Null
# ConvertFrom-SecureString without a key = DPAPI, current user
ConvertFrom-SecureString $s | Set-Content -Path $file -Encoding ascii
$s = $null
Write-Host 'Kept. Google accepted the key. In Studio: Business Profile -> Change -> "Fill in from Google".' -ForegroundColor Green
