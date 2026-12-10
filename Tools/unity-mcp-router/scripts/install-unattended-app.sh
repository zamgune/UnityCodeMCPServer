#!/bin/sh
# Builds "Unity 무인 모드.app": a window with one switch per project over
# `unity-mcp-router-admin unattended on|off` (docs/OPERATIONS.md, 무인 모드).
# The app is compiled here from unattended-switch.swift with the Xcode command
# line tools; nothing is downloaded, and the app keeps working when this
# checkout moves. Run again after the source changes.
#
#   install-unattended-app.sh [TARGET_DIR]     default: ~/Applications
set -eu

case "$0" in */*) SELF_PARENT=${0%/*} ;; *) SELF_PARENT=. ;; esac
SELF_DIR=$(CDPATH= cd -- "$SELF_PARENT" && pwd -P)
TARGET_DIR=${1:-"$HOME/Applications"}
NAME='Unity 무인 모드'

/usr/bin/xcrun --find swiftc >/dev/null 2>&1 || {
  printf '%s\n' 'install-unattended-app: swiftc not found; install the Xcode command line tools (xcode-select --install)' >&2
  exit 69
}

mkdir -p "$TARGET_DIR"
BUILD=$(mktemp -d "$TARGET_DIR/.unattended-app.XXXXXX")
trap 'rm -rf "$BUILD"' EXIT

APP="$BUILD/$NAME.app"
mkdir -p "$APP/Contents/MacOS"
/usr/bin/xcrun swiftc -swift-version 5 -parse-as-library -O \
  -o "$APP/Contents/MacOS/unattended-switch" "$SELF_DIR/unattended-switch.swift"
# The identifier is the one the earlier dialog applet had.
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Unity 무인 모드</string>
  <key>CFBundleDisplayName</key><string>Unity 무인 모드</string>
  <key>CFBundleIdentifier</key><string>com.zamgune.unity-mcp-router.unattended</string>
  <key>CFBundleExecutable</key><string>unattended-switch</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>2.0</string>
  <key>CFBundleVersion</key><string>2</string>
  <key>CFBundleDevelopmentRegion</key><string>ko</string>
  <key>CFBundleAllowMixedLocalizations</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
PLIST
/usr/bin/codesign --force --sign - "$APP" 2>/dev/null
rm -rf "$TARGET_DIR/$NAME.app"
mv "$APP" "$TARGET_DIR/$NAME.app"
printf 'installed: %s\n' "$TARGET_DIR/$NAME.app"
printf '%s\n' 'A copy that is already open keeps the old version until it is closed and opened again.'
