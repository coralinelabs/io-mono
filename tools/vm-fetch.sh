#!/bin/sh
# tools/vm-fetch.sh DIR: fetches what a workspace's machine is made of (SPEC §12) into DIR:
# - Linux (x86_64 / aarch64): monitor (`vmm`), UEFI/firmware (`firmware`), and Debian 13 disk image (`image.raw`).
# - macOS (arm64 / x86_64): Debian 13 disk image (`image.raw`); Apple Virtualization.framework provides the VMM + EFI.
# Verify every input against tools/vm.pins, including files kept from an earlier installation.
# IO_VM_FROM=<folder>: take matching downloads from that folder instead of fetching over the network.
set -eu
[ $# -eq 1 ] || { echo "usage: tools/vm-fetch.sh DIR" >&2; exit 2; }
DIR=$1
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/vm.pins"
OS=$(uname -s)
ARCH=$(uname -m)
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
case "$ARCH" in
  x86_64|amd64)
    VMM_URL=$VMM_URL_X86_64 VMM_SHA256=$VMM_SHA256_X86_64
    FIRMWARE_URL=$FIRMWARE_URL_X86_64 FIRMWARE_SHA256=$FIRMWARE_SHA256_X86_64
    IMAGE_URL=$IMAGE_URL_X86_64 IMAGE_SHA512=$IMAGE_SHA512_X86_64 RAW_SHA256=$RAW_SHA256_X86_64
    ;;
  aarch64|arm64)
    VMM_URL=$VMM_URL_AARCH64 VMM_SHA256=$VMM_SHA256_AARCH64
    FIRMWARE_URL=$FIRMWARE_URL_AARCH64 FIRMWARE_SHA256=$FIRMWARE_SHA256_AARCH64
    IMAGE_URL=$IMAGE_URL_AARCH64 IMAGE_SHA512=$IMAGE_SHA512_AARCH64 RAW_SHA256=$RAW_SHA256_AARCH64
    ;;
  *)
    echo "Io's workspace supports x86_64 and aarch64/arm64 (this one is $ARCH)." >&2
    exit 1
    ;;
esac
umask 077
mkdir -p "$DIR"
chmod 700 "$DIR"
stage=$(mktemp -d "$DIR/.fetch.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM

verify() {
  if [ -L "$1" ] || [ ! -f "$1" ]; then
    echo "io: expected a regular VM file at $1" >&2
    exit 1
  fi
  if command -v "sha$2sum" > /dev/null 2>&1; then digest=$("sha$2sum" < "$1")
  else digest=$(shasum -a "$2" < "$1"); fi
  if [ "${digest%% *}" != "$3" ]; then
    echo "io: $1 does not match tools/vm.pins (SHA-$2). No VM files were replaced." >&2
    exit 1
  fi
}
# Leave the path of the verified input in $file. Stage fresh files privately, alongside the cache.
one() {
  file=$DIR/$4
  if [ ! -e "$file" ] && [ ! -L "$file" ]; then
    file=$stage/$4
    echo "io: fetching $4 ($OS/$ARCH)"
    from=${IO_VM_FROM:+$IO_VM_FROM/$(basename "$1")}
    if [ -n "$from" ] && [ -f "$from" ]; then cp -- "$from" "$file"; else curl -qfsSL --proto '=https' --proto-redir '=https' --retry 2 -o "$file" "$1"; fi
    chmod "${5:-600}" "$file"
  fi
  verify "$file" "$2" "$3"
}
if [ "$OS" = Linux ]; then
  one "$VMM_URL" 256 "$VMM_SHA256" vmm 700
  one "$FIRMWARE_URL" 256 "$FIRMWARE_SHA256" firmware
elif [ "$OS" != Darwin ]; then
  echo "Io's VM kit supports Linux and macOS (this is $OS)." >&2
  exit 1
fi
if [ -e "$DIR/image.raw" ] || [ -L "$DIR/image.raw" ]; then
  verify "$DIR/image.raw" 256 "$RAW_SHA256"
else
  one "$IMAGE_URL" 512 "$IMAGE_SHA512" image.tar.xz
  echo "io: unpacking the image"
  if [ "$OS" = Linux ]; then
    tar -xJf "$file" -C "$stage" --sparse disk.raw
  else
    tar -xJf "$file" -C "$stage" disk.raw
  fi
  verify "$stage/disk.raw" 256 "$RAW_SHA256"
  chmod 600 "$stage/disk.raw"
  mv "$stage/disk.raw" "$stage/image.raw"
fi
# Only publish new files once the entire kit checks out. Never repair a mismatched disk in place.
for name in vmm firmware image.raw; do
  if [ -f "$stage/$name" ]; then mv "$stage/$name" "$DIR/$name"; fi
done
echo "io: the machine's files are in $DIR"
