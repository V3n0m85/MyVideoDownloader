#!/usr/bin/env bash
# Registriert den Native-Messaging-Helfer für Chrome, Chromium, Edge und Brave (Linux/macOS).
# Aufruf: ./install.sh            (Standard-Extension-ID)
#         ./install.sh <ID>       (falls die Extension eine andere ID hat, siehe chrome://extensions)
#         ./install.sh --uninstall
set -euo pipefail

NAME="net.myvideodownloader.host"
EXT_ID="${1:-dkkpgpepddmogpogcbckdimfagfmdcno}"
DIR="$(cd "$(dirname "$0")" && pwd)"
HOST="$DIR/host.py"

if [[ "$(uname)" == "Darwin" ]]; then
  BASE="$HOME/Library/Application Support"
  TARGETS=("$BASE/Google/Chrome" "$BASE/Google/Chrome for Testing" "$BASE/Chromium" "$BASE/Microsoft Edge" "$BASE/BraveSoftware/Brave-Browser")
else
  BASE="$HOME/.config"
  TARGETS=("$BASE/google-chrome" "$BASE/google-chrome-for-testing" "$BASE/chromium" "$BASE/microsoft-edge" "$BASE/BraveSoftware/Brave-Browser")
fi

if [[ "$EXT_ID" == "--uninstall" ]]; then
  for t in "${TARGETS[@]}"; do rm -f "$t/NativeMessagingHosts/$NAME.json"; done
  echo "Helfer entfernt."
  exit 0
fi

command -v python3 >/dev/null || { echo "python3 wird benötigt"; exit 1; }
chmod +x "$HOST"

for t in "${TARGETS[@]}"; do
  [[ -d "$t" ]] || continue
  mkdir -p "$t/NativeMessagingHosts"
  cat > "$t/NativeMessagingHosts/$NAME.json" <<EOF
{
  "name": "$NAME",
  "description": "My Video Downloader Helfer (ffmpeg/yt-dlp)",
  "path": "$HOST",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF
  echo "Registriert: $t"
done

command -v ffmpeg >/dev/null && echo "ffmpeg: $(command -v ffmpeg)" || echo "Hinweis: ffmpeg nicht gefunden (für HLS/DASH über den Helfer nötig)"
command -v yt-dlp >/dev/null && echo "yt-dlp: $(command -v yt-dlp)" || echo "Hinweis: yt-dlp nicht gefunden (für 'Seite laden' nötig)"
echo "Fertig. Browser neu starten und in den Optionen 'Helfer testen' klicken."
