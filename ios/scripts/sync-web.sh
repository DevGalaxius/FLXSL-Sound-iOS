#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${1:-$ROOT/../web}"
DEST="$ROOT/FLXSLSound/web"

if [ ! -f "$SRC/index.html" ]; then
  echo "web introuvable: $SRC" >&2
  exit 1
fi

rm -rf "$DEST"
mkdir -p "$DEST"
cp -R "$SRC/." "$DEST/"

# La copie embarquée sur iOS diffère de la source partagée sur deux lignes.
# 1. Plein écran bord à bord, comme la coque Android immersive.
perl -pi -e 's/initial-scale=1,/initial-scale=1, viewport-fit=cover,/' "$DEST/index.html"
# 2. Pas de MSE dans WKWebView : tout le flux passe par AVPlayer.
perl -pi -e 's#<script src="api.js"></script>#<script>if (window.Hls) { Hls.isSupported = function () { return false; }; }</script><script src="api.js"></script>#' "$DEST/index.html"

grep -q 'viewport-fit=cover' "$DEST/index.html"
grep -q 'Hls.isSupported = function' "$DEST/index.html"
echo "web -> $DEST"
