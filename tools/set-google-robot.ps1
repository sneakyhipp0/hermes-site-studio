# Store the key of Site Studio's Search Console "robot" (a Google service account), without it ever
# appearing on screen, in chat, in a command line or in a plain file Studio keeps.
#   powershell -ExecutionPolicy Bypass -File set-google-robot.ps1            (finds the key in Downloads)
#   powershell -ExecutionPolicy Bypass -File set-google-robot.ps1 -Path <the downloaded .json file>
# The key is checked with Google first, then encrypted with Windows' per-user protection (DPAPI): only
# this Windows account on this PC can read it back. The downloaded file is then deleted (you are asked).
param([string]$Path = '')
$ErrorActionPreference = 'Stop'
$hh = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:LOCALAPPDATA 'hermes' }
$dir = Join-Path $hh 'site-studio\secrets'
$file = Join-Path $dir 'google-robot.dpapi'
$py = Join-Path $hh 'hermes-agent\venv\Scripts\python.exe'
if (-not (Test-Path $py)) { $py = Join-Path $env:LOCALAPPDATA 'hermes\hermes-agent\venv\Scripts\python.exe' }
$gsc = Join-Path $PSScriptRoot 'gsc.py'
if (-not (Test-Path $py)) { Write-Host "Hermes' Python was not found at $py. Nothing was kept." -ForegroundColor Yellow; exit 1 }

if (-not $Path) {
  $dl = Join-Path $env:USERPROFILE 'Downloads'
  $cands = @(Get-ChildItem -Path $dl -Filter *.json -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Length -lt 20000 -and $_.LastWriteTime -gt (Get-Date).AddDays(-3) } |
    Where-Object { (Get-Content -Raw -LiteralPath $_.FullName) -match '"type"\s*:\s*"service_account"' } |
    Sort-Object LastWriteTime -Descending)
  if (-not $cands.Count) {
    Write-Host 'No robot key (a service-account .json from the last 3 days) was found in Downloads.' -ForegroundColor Yellow
    $Path = (Read-Host 'Drag the downloaded .json key file into this window (or type its path), then press Enter').Trim().Trim('"')
  } else {
    $Path = $cands[0].FullName
    Write-Host "Found the key $($cands[0].Name) (downloaded $($cands[0].LastWriteTime))."
    $ok = (Read-Host 'Use it? [Y/n]').Trim()
    if ($ok -and $ok -notmatch '^[Yy]') { Write-Host 'Nothing was kept.'; exit 1 }
  }
}
if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { Write-Host 'That file was not found. Nothing was kept.' -ForegroundColor Yellow; exit 1 }
$json = Get-Content -Raw -LiteralPath $Path

Write-Host 'Checking the key with Google...'
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$res = $json | & $py -I $gsc check
try { $r = ($res | Select-Object -Last 1) | ConvertFrom-Json } catch { $r = $null }
if (-not $r) { $json = $null; Write-Host 'The check did not finish. Nothing was kept.' -ForegroundColor Yellow; exit 1 }
if (-not $r.ok) {
  $json = $null
  Write-Host "$($r.error) Nothing was kept." -ForegroundColor Yellow
  if ($r.email) { Write-Host 'A brand-new key can take a minute or two to start working: wait a moment and run this again.' }
  exit 1
}

New-Item -ItemType Directory -Force $dir | Out-Null
# ConvertFrom-SecureString without a key = DPAPI, current user (the same as the Cloudflare token)
ConvertFrom-SecureString (ConvertTo-SecureString $json -AsPlainText -Force) | Set-Content -Path $file -Encoding ascii
$json = $null
Write-Host 'Kept. Google accepted the key.' -ForegroundColor Green
Write-Host ''
Write-Host "The robot's email (add it to each site in Search Console, with Full permission):"
Write-Host "  $($r.email)" -ForegroundColor Cyan
if ($r.sites.Count) { Write-Host "Sites it can already see: $($r.sites -join ', ')" } else { Write-Host 'It cannot see any sites yet: add its email in Search Console (Settings, Users and permissions, Add user).' }
try { Set-Clipboard -Value $r.email; Write-Host '(The email is on the clipboard, ready to paste.)' } catch {}
Write-Host ''
$del = (Read-Host "Delete the downloaded key file now? Studio has its own encrypted copy. [Y/n]").Trim()
if (-not $del -or $del -match '^[Yy]') { Remove-Item -LiteralPath $Path -Force; Write-Host 'Deleted.' } else { Write-Host "Kept at $Path. Delete it yourself when you can: anyone with it can sign in as the robot." -ForegroundColor Yellow }
