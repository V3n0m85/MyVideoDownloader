// Erzeugt die Installationsdatei für den lokalen Helfer (Windows: .cmd, macOS/Linux: .sh).
// Die Datei bringt alles mit (portables Python, yt-dlp, ffmpeg von GitHub), installiert in den
// Benutzerordner (keine Admin-Rechte) und registriert den Helfer für Chromium-Browser.
// Feste Versionen: geprüfte Download-Adressen statt "neueste".

const PY_TAG = "20241206";
const PY_VER = "3.12.8";
const PY_BASE = `https://github.com/astral-sh/python-build-standalone/releases/download/${PY_TAG}/cpython-${PY_VER}+${PY_TAG}`;
const YTDLP = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";
const FFBUILDS = "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest";
const FFSTATIC_MAC = "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0";

// Prüft den installierten Helfer (Ping-Nachricht) – gleiches Testprogramm auf allen Systemen
const PING_TEST = `import json, struct, subprocess, sys
m = json.dumps({"action": "ping", "details": True}).encode()
p = subprocess.run([sys.executable, "-u", sys.argv[1]], input=struct.pack("=I", len(m)) + m, capture_output=True, timeout=60)
n = struct.unpack("=I", p.stdout[:4])[0]
r = json.loads(p.stdout[4:4 + n])
print("Helfer", r["version"], "| yt-dlp", r.get("ytdlpVersion"), "| ffmpeg", r.get("ffmpegVersion"))
sys.exit(0 if r.get("ytdlp") and r.get("ffmpeg") else 1)
`;

export function hostVersionOf(hostPy) {
  return /VERSION = "([\d.]+)"/.exec(hostPy)?.[1] || "";
}

function unixScript(extId, hostPy) {
  return `#!/usr/bin/env bash
# My Video Downloader – Installation des lokalen Helfers (macOS und Linux)
# Aufruf:   bash "<diese Datei>"            (installieren oder aktualisieren)
#           bash "<diese Datei>" --uninstall
# Installiert in den Benutzerordner, keine Administratorrechte nötig.
set -euo pipefail

EXT_ID="${extId}"
NAME="net.myvideodownloader.host"
OS="$(uname -s)"
ARCH="$(uname -m)"
if [ "$OS" = "Darwin" ]; then
  DIR="$HOME/Library/Application Support/MyVideoDownloader"
  BASE="$HOME/Library/Application Support"
  BROWSERS=("Google/Chrome" "Google/Chrome Beta" "Chromium" "Microsoft Edge" "BraveSoftware/Brave-Browser" "Vivaldi")
elif [ "$OS" = "Linux" ]; then
  DIR="\${XDG_DATA_HOME:-$HOME/.local/share}/my-video-downloader"
  BASE="\${XDG_CONFIG_HOME:-$HOME/.config}"
  BROWSERS=("google-chrome" "google-chrome-beta" "chromium" "microsoft-edge" "BraveSoftware/Brave-Browser" "vivaldi")
else
  echo "Nicht unterstütztes System: $OS"; exit 1
fi

if [ "\${1:-}" = "--uninstall" ]; then
  for b in "\${BROWSERS[@]}"; do rm -f "$BASE/$b/NativeMessagingHosts/$NAME.json"; done
  rm -rf "$DIR"
  echo "Helfer entfernt."
  exit 0
fi

command -v curl >/dev/null || { echo "curl wird benötigt."; exit 1; }
mkdir -p "$DIR/bin"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
dl() { echo "Lade $(basename "$1") …"; curl -fL --retry 3 --progress-bar -o "$2" "$1"; }

# ---------- Python ----------
PY=""
if [ "$OS" = "Linux" ] && [ -z "\${MVD_FORCE_PORTABLE_PY:-}" ] && command -v python3 >/dev/null \\
   && python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' 2>/dev/null; then
  PY="$(command -v python3)"
fi
if [ -z "$PY" ]; then
  case "$OS-$ARCH" in
    Darwin-arm64) T="aarch64-apple-darwin" ;;
    Darwin-x86_64) T="x86_64-apple-darwin" ;;
    Linux-x86_64) T="x86_64-unknown-linux-gnu" ;;
    Linux-aarch64|Linux-arm64) T="aarch64-unknown-linux-gnu" ;;
    *) echo "Keine passende Python-Version für $OS/$ARCH."; exit 1 ;;
  esac
  if [ ! -x "$DIR/python/bin/python3" ]; then
    dl "${PY_BASE}-$T-install_only.tar.gz" "$TMP/python.tar.gz"
    rm -rf "$DIR/python"
    tar -xzf "$TMP/python.tar.gz" -C "$DIR"
  fi
  PY="$DIR/python/bin/python3"
fi

# ---------- yt-dlp ----------
# macOS: die Python-Zipapp statt yt-dlp_macos. Die macOS-Fassung entpackt bei jedem Start ein
# Python.framework in einen Temp-Ordner; unter Chrome erhält das ein Quarantäne-Attribut und
# Gatekeeper meldet "Python.framework ist beschädigt". Eine alte Installation wird ersetzt.
if [ "$OS" = "Darwin" ] && [ -f "$DIR/bin/yt-dlp" ] && [ "$(head -c 2 "$DIR/bin/yt-dlp")" != "#!" ]; then
  rm -f "$DIR/bin/yt-dlp"
fi
if [ ! -x "$DIR/bin/yt-dlp" ] || [ -n "\${MVD_FORCE:-}" ]; then
  case "$OS-$ARCH" in
    Darwin-*) Y="yt-dlp" ;;
    Linux-x86_64) Y="yt-dlp_linux" ;;
    Linux-aarch64|Linux-arm64) Y="yt-dlp_linux_aarch64" ;;
    *) echo "Kein yt-dlp für $OS/$ARCH."; exit 1 ;;
  esac
  dl "${YTDLP}/$Y" "$DIR/bin/yt-dlp"
  chmod +x "$DIR/bin/yt-dlp"
fi

# ---------- ffmpeg ----------
if [ ! -x "$DIR/bin/ffmpeg" ] || [ -n "\${MVD_FORCE:-}" ]; then
  if [ "$OS" = "Darwin" ]; then
    A="x64"; [ "$ARCH" = "arm64" ] && A="arm64"
    for t in ffmpeg ffprobe; do
      dl "${FFSTATIC_MAC}/$t-darwin-$A.gz" "$TMP/$t.gz"
      gunzip -c "$TMP/$t.gz" > "$DIR/bin/$t"
      chmod +x "$DIR/bin/$t"
      # Apple Silicon verlangt eine (Ad-hoc-)Signatur
      codesign --force --sign - "$DIR/bin/$t" >/dev/null 2>&1 || true
    done
  else
    F="linux64"; { [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; } && F="linuxarm64"
    if command -v xz >/dev/null; then
      dl "${FFBUILDS}/ffmpeg-master-latest-$F-gpl.tar.xz" "$TMP/ffmpeg.tar.xz"
      tar -xJf "$TMP/ffmpeg.tar.xz" -C "$TMP"
      cp "$TMP"/ffmpeg-master-latest-$F-gpl/bin/ffmpeg "$TMP"/ffmpeg-master-latest-$F-gpl/bin/ffprobe "$DIR/bin/"
      chmod +x "$DIR/bin/ffmpeg" "$DIR/bin/ffprobe"
    elif command -v ffmpeg >/dev/null; then
      echo "Hinweis: xz fehlt, verwende das installierte ffmpeg ($(command -v ffmpeg))."
    else
      echo "Hinweis: xz fehlt und kein ffmpeg installiert – bitte 'xz-utils' oder 'ffmpeg' über die Paketverwaltung installieren und erneut ausführen."
    fi
  fi
fi

# ---------- Helfer ----------
cat > "$DIR/host.py" <<'MVD_HOST_PY_EOF'
${hostPy.replace(/\r\n/g, "\n").trimEnd()}
MVD_HOST_PY_EOF
{
  echo '#!/bin/sh'
  # macOS: Zertifikate des Systems für das portable Python
  if [ "$OS" = "Darwin" ] && [ -f /etc/ssl/cert.pem ]; then echo '[ -n "$SSL_CERT_FILE" ] || export SSL_CERT_FILE=/etc/ssl/cert.pem'; fi
  printf 'exec "%s" -u "%s" "$@"\\n' "$PY" "$DIR/host.py"
} > "$DIR/host.sh"
chmod +x "$DIR/host.sh"

# macOS: Quarantäne-Attribute entfernen, falls vorhanden
if [ "$OS" = "Darwin" ]; then
  xattr -dr com.apple.quarantine "$DIR" 2>/dev/null || true
fi

# ---------- bei den Browsern registrieren ----------
MANIFEST="$("$PY" -c 'import json, sys; print(json.dumps({"name": sys.argv[1], "description": "My Video Downloader Helfer (ffmpeg/yt-dlp)", "path": sys.argv[2], "type": "stdio", "allowed_origins": ["chrome-extension://" + sys.argv[3] + "/"]}, indent=2))' "$NAME" "$DIR/host.sh" "$EXT_ID")"
REGISTERED=0
for b in "\${BROWSERS[@]}"; do
  if [ -d "$BASE/$b" ] || [ "$b" = "\${BROWSERS[0]}" ]; then
    mkdir -p "$BASE/$b/NativeMessagingHosts"
    printf '%s\\n' "$MANIFEST" > "$BASE/$b/NativeMessagingHosts/$NAME.json"
    echo "Registriert: $b"
    REGISTERED=1
  fi
done

# ---------- Test ----------
cat > "$TMP/ping.py" <<'MVD_PING_EOF'
${PING_TEST.trimEnd()}
MVD_PING_EOF
if "$PY" "$TMP/ping.py" "$DIR/host.py"; then
  echo ""
  echo "Fertig. Der Helfer ist eingerichtet – in der Erweiterung unter Optionen erscheint er automatisch."
else
  echo ""
  echo "Der Helfer ist installiert, aber ein Test ist fehlgeschlagen (siehe oben)."
  exit 1
fi
`;
}

function windowsScript(extId, hostPy) {
  const ps = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ExtId = '${extId}'
$Name = 'net.myvideodownloader.host'
$Dir = Join-Path $env:LOCALAPPDATA 'MyVideoDownloader'
$Bin = Join-Path $Dir 'bin'
$Keys = @(
  "HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\$Name",
  "HKCU:\\Software\\Chromium\\NativeMessagingHosts\\$Name",
  "HKCU:\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\$Name",
  "HKCU:\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\$Name",
  "HKCU:\\Software\\Vivaldi\\NativeMessagingHosts\\$Name"
)

if ($env:MVD_ARGS -match 'uninstall') {
  foreach ($k in $Keys) { if (Test-Path $k) { Remove-Item $k -Force } }
  if (Test-Path $Dir) { Remove-Item $Dir -Recurse -Force }
  Write-Host 'Helfer entfernt.'
  return
}

function Get-Download([string]$Url, [string]$Out) {
  Write-Host ('Lade ' + [IO.Path]::GetFileName($Out) + ' ...')
  Invoke-WebRequest -Uri $Url -OutFile $Out -UseBasicParsing
}

New-Item -ItemType Directory -Force -Path $Bin | Out-Null
$Tmp = Join-Path $env:TEMP ('mvd-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
$Arm = ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') -or ($env:PROCESSOR_ARCHITEW6432 -eq 'ARM64')
$Force = [bool]$env:MVD_FORCE

try {
  # ---------- Python (portabel; auf ARM läuft die x64-Version in der Emulation) ----------
  $Py = Join-Path $Dir 'python\\python.exe'
  if (-not (Test-Path $Py)) {
    $Archive = Join-Path $Tmp 'python.tar.gz'
    Get-Download '${PY_BASE}-x86_64-pc-windows-msvc-install_only.tar.gz' $Archive
    & tar.exe -xzf $Archive -C $Dir
    if ($LASTEXITCODE -ne 0) { throw 'Python konnte nicht entpackt werden (tar.exe).' }
  }

  # ---------- yt-dlp ----------
  $Ytdlp = Join-Path $Bin 'yt-dlp.exe'
  if ($Force -or -not (Test-Path $Ytdlp)) {
    if ($Arm) { $YName = 'yt-dlp_arm64.exe' } else { $YName = 'yt-dlp.exe' }
    Get-Download ('${YTDLP}/' + $YName) $Ytdlp
  }

  # ---------- ffmpeg ----------
  $Ffmpeg = Join-Path $Bin 'ffmpeg.exe'
  if ($Force -or -not (Test-Path $Ffmpeg)) {
    if ($Arm) { $FName = 'ffmpeg-master-latest-winarm64-gpl' } else { $FName = 'ffmpeg-master-latest-win64-gpl' }
    $Zip = Join-Path $Tmp 'ffmpeg.zip'
    Get-Download ('${FFBUILDS}/' + $FName + '.zip') $Zip
    # nur ffmpeg.exe und ffprobe.exe aus dem Archiv holen
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $Archive = [IO.Compression.ZipFile]::OpenRead($Zip)
    try {
      foreach ($t in @('ffmpeg.exe', 'ffprobe.exe')) {
        $entry = $Archive.Entries | Where-Object { $_.Name -eq $t } | Select-Object -First 1
        if (-not $entry) { throw "$t nicht im Archiv gefunden." }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $Bin $t), $true)
      }
    }
    finally { $Archive.Dispose() }
  }

  # ---------- Helfer ----------
  $HostPy = @'
${hostPy.replace(/\r\n/g, "\n").trimEnd()}
'@
  $Utf8 = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText((Join-Path $Dir 'host.py'), $HostPy + "\`n", $Utf8)
  $HostCmd = Join-Path $Dir 'host.cmd'
  [IO.File]::WriteAllText($HostCmd, "@echo off\`r\`n\`"%~dp0python\\python.exe\`" -u \`"%~dp0host.py\`" %*\`r\`n", [Text.Encoding]::ASCII)

  # macOS: Quarantäne-Attribute entfernen, falls vorhanden
if [ "$OS" = "Darwin" ]; then
  xattr -dr com.apple.quarantine "$DIR" 2>/dev/null || true
fi

# ---------- bei den Browsern registrieren ----------
  $ManifestPath = Join-Path $Dir "$Name.json"
  $Manifest = [ordered]@{
    name = $Name
    description = 'My Video Downloader Helfer (ffmpeg/yt-dlp)'
    path = $HostCmd
    type = 'stdio'
    allowed_origins = @("chrome-extension://$ExtId/")
  }
  [IO.File]::WriteAllText($ManifestPath, ($Manifest | ConvertTo-Json), $Utf8)
  foreach ($k in $Keys) {
    New-Item -Path $k -Force | Out-Null
    Set-Item -Path $k -Value $ManifestPath
  }
  Write-Host 'Registriert fuer Chrome, Edge, Brave, Chromium und Vivaldi.'

  # ---------- Test ----------
  $Ping = Join-Path $Tmp 'ping.py'
  $PingCode = @'
${PING_TEST.trimEnd()}
'@
  [IO.File]::WriteAllText($Ping, $PingCode, $Utf8)
  & $Py $Ping (Join-Path $Dir 'host.py')
  if ($LASTEXITCODE -ne 0) { throw 'Der Test des Helfers ist fehlgeschlagen (siehe oben).' }
  Write-Host ''
  Write-Host 'Fertig. Der Helfer ist eingerichtet - in der Erweiterung unter Optionen erscheint er automatisch.' -ForegroundColor Green
}
catch {
  Write-Host ''
  Write-Host ('Fehler: ' + $_.Exception.Message) -ForegroundColor Red
  $global:LASTEXITCODE = 1
}
finally {
  Remove-Item $Tmp -Recurse -Force -ErrorAction SilentlyContinue
}
`;
  // Batch/PowerShell-Hybrid: cmd startet PowerShell mit dem Rest der Datei (zwischen <# #> steht der Batch-Teil)
  const cmd = `<# : Batch-Teil (fuer PowerShell ein Kommentar)
@echo off
title My Video Downloader - Helfer-Installation
set "MVD_ARGS=%*"
set "MVD_SELF=%~f0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "iex ([IO.File]::ReadAllText($env:MVD_SELF))"
echo.
pause
exit /b
#>
# My Video Downloader - Installation des lokalen Helfers (Windows)
# Doppelklick: installieren oder aktualisieren. Entfernen: in cmd  "<diese Datei>" --uninstall
${ps}`;
  return cmd.replace(/\r?\n/g, "\r\n");
}

// Liefert { os, filename, content, hostVersion }
export async function buildInstaller() {
  const { os } = await chrome.runtime.getPlatformInfo();
  const hostPy = await (await fetch(chrome.runtime.getURL("native/host.py"))).text();
  const extId = chrome.runtime.id;
  if (os === "win") {
    return { os, filename: "MyVideoDownloader-Helfer-Setup.cmd", content: windowsScript(extId, hostPy), hostVersion: hostVersionOf(hostPy) };
  }
  return { os, filename: "myvideodownloader-helfer-setup.sh", content: unixScript(extId, hostPy), hostVersion: hostVersionOf(hostPy) };
}

export async function bundledHostVersion() {
  return hostVersionOf(await (await fetch(chrome.runtime.getURL("native/host.py"))).text());
}

export { unixScript, windowsScript };
