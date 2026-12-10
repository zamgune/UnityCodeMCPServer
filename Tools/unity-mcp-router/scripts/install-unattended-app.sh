#!/bin/sh
# Builds "Unity 무인 모드.app": a dialog over
# `unity-mcp-router-admin unattended on|off` (docs/OPERATIONS.md, 무인 모드).
# The applet carries its own copy of the script, so it keeps working when this
# checkout moves. Run again after the script changes.
#
#   install-unattended-app.sh [TARGET_DIR]     default: ~/Applications
set -eu

case "$0" in */*) SELF_PARENT=${0%/*} ;; *) SELF_PARENT=. ;; esac
SELF_DIR=$(CDPATH= cd -- "$SELF_PARENT" && pwd -P)
TARGET_DIR=${1:-"$HOME/Applications"}
NAME='Unity 무인 모드'

mkdir -p "$TARGET_DIR"
BUILD=$(mktemp -d "$TARGET_DIR/.unattended-app.XXXXXX")
trap 'rm -rf "$BUILD"' EXIT

/usr/bin/osacompile -l JavaScript -o "$BUILD/$NAME.app" "$SELF_DIR/unattended-toggle.jxa.js"
# osacompile leaves the applet without an identifier; give it one, then sign
# the changed bundle again (ad hoc, as osacompile did).
/usr/libexec/PlistBuddy -c 'Add :CFBundleIdentifier string com.zamgune.unity-mcp-router.unattended' \
  "$BUILD/$NAME.app/Contents/Info.plist"
/usr/bin/codesign --force --sign - "$BUILD/$NAME.app" 2>/dev/null
rm -rf "$TARGET_DIR/$NAME.app"
mv "$BUILD/$NAME.app" "$TARGET_DIR/$NAME.app"
printf 'installed: %s\n' "$TARGET_DIR/$NAME.app"
