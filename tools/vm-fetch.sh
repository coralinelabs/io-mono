#!/bin/sh
# tools/vm-fetch.sh DIR: fetches what a workspace's machine is made of (SPEC §12) into DIR:
# - Linux (x86_64 / aarch64): monitor (`vmm`), UEFI/firmware (`firmware`), and Debian 13 disk image (`image.raw`).
# - macOS (arm64 / x86_64): Debian 13 disk image (`image.raw`); Apple Virtualization.framework provides the VMM + EFI.
# Every download is verified against tools/vm.pins before being moved into place.
# IO_VM_FROM=<folder>: take matching downloads from that folder instead of fetching over the network.
set -eu
[ $# -eq 1 ] || { echo "usage: tools/vm-fetch.sh DIR" >&2; exit 2; }
DIR=$1
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/vm.pins"
OS=$(uname -s)
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64)
    VMM_URL=$VMM_URL_X86_64 VMM_SHA256=$VMM_SHA256_X86_64
    FIRMWARE_URL=$FIRMWARE_URL_X86_64 FIRMWARE_SHA256=$FIRMWARE_SHA256_X86_64
    IMAGE_URL=$IMAGE_URL_X86_64 IMAGE_SHA512=$IMAGE_SHA512_X86_64
    ;;
  aarch64|arm64)
    VMM_URL=$VMM_URL_AARCH64 VMM_SHA256=$VMM_SHA256_AARCH64
    FIRMWARE_URL=$FIRMWARE_URL_AARCH64 FIRMWARE_SHA256=$FIRMWARE_SHA256_AARCH64
    IMAGE_URL=$IMAGE_URL_AARCH64 IMAGE_SHA512=$IMAGE_SHA512_AARCH64
    ;;
  *)
    echo "Io's workspace supports x86_64 and aarch64/arm64 (this one is $ARCH)." >&2
    exit 1
    ;;
esac
mkdir -p "$DIR"
chmod 700 "$DIR"
sum() {
  if command -v "sha$1sum" > /dev/null 2>&1; then "sha$1sum" "$2" | cut -d' ' -f1
  else shasum -a "$1" "$2" | cut -d' ' -f1; fi
}
got() {
  from=${IO_VM_FROM:+$IO_VM_FROM/$(basename "$1")}
  if [ -n "$from" ] && [ -f "$from" ]; then cp -- "$from" "$2"; else curl -fsSL --retry 2 -o "$2" "$1"; fi
}
one() {
  [ -f "$DIR/$4" ] && return 0
  echo "io: fetching $4 ($OS/$ARCH)"
  got "$1" "$DIR/$4.part"
  if [ "$(sum "$2" "$DIR/$4.part")" != "$3" ]; then
    rm -f "$DIR/$4.part"
    echo "io: $1 is not the file Io names (its SHA-$2 is another): nothing of it was kept." >&2
    exit 1
  fi
  chmod "${5:-600}" "$DIR/$4.part"
  mv "$DIR/$4.part" "$DIR/$4"
}
if [ "$OS" = Linux ]; then
  one "$VMM_URL" 256 "$VMM_SHA256" vmm 700
  one "$FIRMWARE_URL" 256 "$FIRMWARE_SHA256" firmware
elif [ "$OS" != Darwin ]; then
  echo "Io's VM kit supports Linux and macOS (this is $OS)." >&2
  exit 1
fi
if [ ! -f "$DIR/image.raw" ]; then
  one "$IMAGE_URL" 512 "$IMAGE_SHA512" image.tar.xz
  echo "io: unpacking the image"
  rm -rf "$DIR/image.new"
  mkdir "$DIR/image.new"
  if [ "$OS" = Linux ]; then
    tar -xJf "$DIR/image.tar.xz" -C "$DIR/image.new" --sparse disk.raw
  else
    tar -xJf "$DIR/image.tar.xz" -C "$DIR/image.new" disk.raw
  fi
  chmod 600 "$DIR/image.new/disk.raw"
  mv "$DIR/image.new/disk.raw" "$DIR/image.raw"
  rm -rf "$DIR/image.new" "$DIR/image.tar.xz"
fi
echo "io: the machine's files are in $DIR"
