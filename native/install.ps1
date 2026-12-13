# Registriert den Native-Messaging-Helfer unter Windows für Chrome, Edge und Brave (aktueller Benutzer).
# Aufruf in PowerShell:  .\install.ps1            (Standard-Extension-ID)
#                        .\install.ps1 -ExtId <ID>
#                        .\install.ps1 -Uninstall
param(
  [string]$ExtId = "dkkpgpepddmogpogcbckdimfagfmdcno",
  [switch]$Uninstall
)
$ErrorActionPreference = "Stop"
$Name = "net.myvideodownloader.host"
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Keys = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$Name",
  "HKCU:\Software\Chromium\NativeMessagingHosts\$Name",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$Name",
  "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$Name"
)

if ($Uninstall) {
  foreach ($k in $Keys) { if (Test-Path $k) { Remove-Item $k -Force } }
  Write-Host "Helfer entfernt."
  exit 0
}

$py = (Get-Command py -ErrorAction SilentlyContinue)
if (-not $py) { $py = (Get-Command python -ErrorAction SilentlyContinue) }
if (-not $py) { throw "Python 3 wird benötigt (https://www.python.org)" }

# Chrome startet unter Windows eine .bat bzw. .exe, daher ein kleiner Wrapper
$bat = Join-Path $Dir "host.bat"
$pyCmd = if ($py.Name -like "py*") { "py -3" } else { "`"$($py.Source)`"" }
Set-Content -Path $bat -Encoding ASCII -Value "@echo off`r`n$pyCmd `"%~dp0host.py`" %*"

$manifest = Join-Path $Dir "$Name.json"
@{
  name = $Name
  description = "My Video Downloader Helfer (ffmpeg/yt-dlp)"
  path = $bat
  type = "stdio"
  allowed_origins = @("chrome-extension://$ExtId/")
} | ConvertTo-Json | Set-Content -Path $manifest -Encoding UTF8

foreach ($k in $Keys) {
  New-Item -Path $k -Force | Out-Null
  Set-ItemProperty -Path $k -Name "(default)" -Value $manifest
}
Write-Host "Registriert: $manifest"
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { Write-Host "Hinweis: ffmpeg nicht gefunden (winget install Gyan.FFmpeg)" }
if (-not (Get-Command yt-dlp -ErrorAction SilentlyContinue)) { Write-Host "Hinweis: yt-dlp nicht gefunden (winget install yt-dlp.yt-dlp)" }
Write-Host "Fertig. Browser neu starten und in den Optionen 'Helfer testen' klicken."
