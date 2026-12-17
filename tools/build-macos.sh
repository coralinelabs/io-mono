#!/bin/sh
# Builds and self-signs Io's native macOS Virtualization.framework helper (tools/io-vz).
# Requires Xcode Command Line Tools (`xcode-select --install`) on macOS 13+ (macOS 14+ for live snapshots).
set -eu
DIR=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
if [ "$(uname -s)" != "Darwin" ]; then
  echo "build-macos.sh must be run on macOS" >&2
  exit 1
fi
swiftc -O -parse-as-library \
  -framework Virtualization -framework Foundation \
  "$DIR/io-vz.swift" -o "$DIR/io-vz"
codesign --force --sign - --entitlements "$DIR/io-vz.entitlements" "$DIR/io-vz"
echo "built and signed: $DIR/io-vz ($(uname -m))"
