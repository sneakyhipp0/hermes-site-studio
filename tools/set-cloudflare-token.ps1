# Store the Cloudflare API token Site Studio uses for DNS changes, without it ever appearing
# on screen, in chat, in a command line or in a plain file.
#   powershell -ExecutionPolicy Bypass -File set-cloudflare-token.ps1
# The token is encrypted with Windows' per-user protection (DPAPI): only this Windows account on
# this PC can read it back. It is checked with Cloudflare before it is kept.
$ErrorActionPreference = 'Stop'
$hh = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:LOCALAPPDATA 'hermes' }
$dir = Join-Path $hh 'site-studio\secrets'
$file = Join-Path $dir 'cloudflare-token.dpapi'
Write-Host 'Paste the Cloudflare API token (it will not be shown), then press Enter.'
$s = Read-Host 'Token (hidden)' -AsSecureString
$t = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)).Trim()
if ($t.Length -lt 20) { Write-Host 'That is too short to be a Cloudflare token. Nothing was kept.' -ForegroundColor Yellow; exit 1 }
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$h = @{ Authorization = "Bearer $t" }
try {
  $v = Invoke-RestMethod -Uri 'https://api.cloudflare.com/client/v4/user/tokens/verify' -Headers $h -TimeoutSec 30
} catch {
  $t = $null; Write-Host "Cloudflare did not accept that token ($($_.Exception.Message)). Nothing was kept." -ForegroundColor Yellow; exit 1
}
if (-not $v.success -or $v.result.status -ne 'active') { $t = $null; Write-Host 'Cloudflare says that token is not active. Nothing was kept.' -ForegroundColor Yellow; exit 1 }
try {
  $z = Invoke-RestMethod -Uri 'https://api.cloudflare.com/client/v4/zones?per_page=50' -Headers $h -TimeoutSec 30
  $names = @($z.result | ForEach-Object { "$($_.name) ($($_.status))" })
} catch { $names = @() }
$t = $null; $h = $null
New-Item -ItemType Directory -Force $dir | Out-Null
# ConvertFrom-SecureString without a key = DPAPI, current user
ConvertFrom-SecureString $s | Set-Content -Path $file -Encoding ascii
$s = $null
Write-Host 'Kept. Cloudflare accepted the token.' -ForegroundColor Green
if ($names.Count) { Write-Host "Domains it can see: $($names -join ', ')" } else { Write-Host 'It cannot see any domains yet: check its Zone Resources.' -ForegroundColor Yellow }
if ($v.result.expires_on) { Write-Host "It expires on $($v.result.expires_on)." }
