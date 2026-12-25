#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! command -v xcodegen >/dev/null 2>&1; then
  echo "xcodegen requis: brew install xcodegen" >&2
  exit 1
fi

VERSION="$(grep -E 'MARKETING_VERSION' project.yml | head -n1 | sed -E 's/.*"([^"]+)".*/\1/')"
VERSION="${VERSION:-1.5.4}"

xcodegen generate --spec project.yml

DERIVED="$ROOT/build"
rm -rf "$DERIVED"

xcodebuild \
  -project FLXSLSound.xcodeproj \
  -scheme FLXSLSound \
  -configuration Release \
  -sdk iphoneos \
  -archivePath "$DERIVED/FLXSLSound.xcarchive" \
  archive \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  DEVELOPMENT_TEAM=""

APP="$DERIVED/FLXSLSound.xcarchive/Products/Applications/FLXSLSound.app"
if [ ! -d "$APP" ]; then
  echo "app introuvable: $APP" >&2
  exit 1
fi

OUT="$DERIVED/Payload"
IPA="$ROOT/build/FLXSLSound-${VERSION}-unsigned.ipa"
rm -rf "$OUT" "$IPA"
mkdir -p "$OUT"
cp -R "$APP" "$OUT/FLXSLSound.app"
(cd "$DERIVED" && zip -qry "$IPA" Payload)
shasum -a 256 "$IPA"
echo "IPA: $IPA"
