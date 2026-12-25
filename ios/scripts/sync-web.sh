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
echo "web -> $DEST"
