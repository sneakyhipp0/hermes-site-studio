# Store Site Studio's Google sign-in client (the "Desktop app" OAuth client of the Site Studio Google Cloud
# project), so Studio can ask you once for permission to read your Business Profiles.
#   powershell -ExecutionPolicy Bypass -File set-google-client.ps1            (finds the file in Downloads)
#   powershell -ExecutionPolicy Bypass -File set-google-client.ps1 -Path <the downloaded client_secret_....json>
# The file is checked with Google first, then encrypted with Windows' per-user protection (DPAPI): only this
# Windows account on this PC can read it back. The downloaded file is then deleted (you are asked).
param([string]$Path = '')
$ErrorActionPreference = 'Stop'
$hh = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:LOCALAPPDATA 'hermes' }
$dir = Join-Path $hh 'site-studio\secrets'
$file = Join-Path $dir 'google-client.dpapi'

if (-not $Path) {
  $dl = Join-Path $env:USERPROFILE 'Downloads'
  $cands = @(Get-ChildItem -Path $dl -Filter 'client_secret*.json' -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Length -lt 20000 -and $_.LastWriteTime -gt (Get-Date).AddDays(-3) } |
    Where-Object { (Get-Content -Raw -LiteralPath $_.FullName) -match '"installed"\s*:' } |
    Sort-Object LastWriteTime -Descending)
  if (-not $cands.Count) {
    Write-Host 'No Desktop-app client file (client_secret_....json from the last 3 days) was found in Downloads.' -ForegroundColor Yellow
    $Path = (Read-Host 'Drag the downloaded client_secret .json file into this window (or type its path), then press Enter').Trim().Trim('"')
  } else {
    $Path = $cands[0].FullName
    Write-Host "Found $($cands[0].Name) (downloaded $($cands[0].LastWriteTime))."
    $ok = (Read-Host 'Use it? [Y/n]').Trim()
    if ($ok -and $ok -notmatch '^[Yy]') { Write-Host 'Nothing was kept.'; exit 1 }
  }
}
if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { Write-Host 'That file was not found. Nothing was kept.' -ForegroundColor Yellow; exit 1 }
$json = Get-Content -Raw -LiteralPath $Path
try { $c = ($json | ConvertFrom-Json).installed } catch { $c = $null }
if (-not $c -or $c.client_id -notmatch '\.apps\.googleusercontent\.com$' -or -not $c.client_secret) {
  $json = $null; $c = $null
  Write-Host 'That is not a "Desktop app" client file. In Google Cloud, the client type must be "Desktop app". Nothing was kept.' -ForegroundColor Yellow
  exit 1
}

# Google answers "invalid_grant" for a made-up code when the client is right, and "invalid_client" when it is not.
# (redirect_uri_mismatch also means Google found the client.)
Write-Host 'Checking it with Google...'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$why = ''
try {
  $null = Invoke-RestMethod -Method Post -Uri 'https://oauth2.googleapis.com/token' -TimeoutSec 30 -ContentType 'application/x-www-form-urlencoded' `
    -Body @{ client_id = $c.client_id; client_secret = $c.client_secret; code = 'site-studio-check'; grant_type = 'authorization_code'; redirect_uri = 'http://127.0.0.1:1/' }
} catch {
  # Windows PowerShell 5.1 often leaves ErrorDetails empty: read Google's answer from the response itself
  $txt = $_.ErrorDetails.Message
  if (-not $txt -and $_.Exception.Response) {
    try { $txt = (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } catch { $txt = '' }
  }
  try { $why = [string](($txt | ConvertFrom-Json).error) } catch { $why = '' }
  if (-not $why) { $why = 'unreachable' }
}
$c = $null
if ($why -ne 'invalid_grant' -and $why -ne 'redirect_uri_mismatch') {
  $json = $null
  if ($why -eq 'invalid_client' -or $why -eq 'unauthorized_client') { Write-Host 'Google did not recognise that client. Download it again (a brand-new one can take a few minutes to start working). Nothing was kept.' -ForegroundColor Yellow }
  else { Write-Host 'Could not check it with Google (no internet?). Nothing was kept.' -ForegroundColor Yellow }
  exit 1
}

New-Item -ItemType Directory -Force $dir | Out-Null
# ConvertFrom-SecureString without a key = DPAPI, current user (the same as the robot key)
ConvertFrom-SecureString (ConvertTo-SecureString $json -AsPlainText -Force) | Set-Content -Path $file -Encoding ascii
$json = $null
Write-Host 'Kept. Google recognised the client.' -ForegroundColor Green
Write-Host 'Next, in Studio: Business Profile -> Connect Google.'
Write-Host ''
$del = (Read-Host 'Delete the downloaded file now? Studio has its own encrypted copy. [Y/n]').Trim()
if (-not $del -or $del -match '^[Yy]') { Remove-Item -LiteralPath $Path -Force; Write-Host 'Deleted.' } else { Write-Host "Kept at $Path. Delete it yourself when you can." -ForegroundColor Yellow }
