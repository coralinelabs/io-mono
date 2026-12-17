#!/bin/sh
# Builds Io's package for the installer (io.tgz, served by the relay for a setup under way): the box's source, the
# harness recipes Io comes with, its runbook, and Io's two launchers (io-scope, io-net) built static so they run on
# any Linux x86_64. The package names nobody who runs a service: it is the same for every one. Then writes the
# installer (install.sh, from install.sh.in) with the package's checksum in it, and the harness this deployment sets
# up when it is told none (deploy/deployment.ts; IO_DEPLOYMENT names another deployment's file): the installer takes
# no other package, and the app, built after this, takes no other installer (app/build.ts).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../.."
DENO=${DENO:-$(command -v deno || true)}
[ -n "$DENO" ] && [ -x "$DENO" ] || { echo "no Deno: set DENO (the deployment's file is read with it)"; exit 1; }
harness=$("$DENO" run --quiet --allow-read deploy/deployment.ts ${IO_DEPLOYMENT:+--file "$IO_DEPLOYMENT"} harness)
[ -f "harness/$harness.sh" ] || { echo "the deployment's harness, $harness, is no recipe in harness/"; exit 1; }
P="$here/.pkg"
[ ! -e "$P" ] || find "${P:?}" -depth -delete
mkdir -p "$P/tools" "$P/demo" "$P/harness"
cp -r src deno.json deno.lock "$P/"
# (the lab's platform, src/lab, runs rollouts on Io's wall from this same tree; it is no part of what a person installs)
rm -rf "$P/src/lab"
cp demo/box.sh "$P/demo/"
cp harness/*.sh harness/README.md "$P/harness/" # (the recipes Io comes with; a box may be given any other, as a file)
cc -O2 -static -o "$P/tools/io-scope" tools/io-scope.c
cc -O2 -static -o "$P/tools/io-net" tools/io-net.c
cp tools/io-scope.c tools/io-net.c "$P/tools/"
cp tools/vm-fetch.sh tools/vm.pins "$P/tools/" # (what a workspace's machine is made of: where it is fetched from, and its checksums)
cp tools/io-vm-darwin.swift tools/io-vm-darwin.entitlements "$P/tools/" # (Apple Virtualization.framework launcher, compiled on macOS)
# (each with the SHA-256 of the source it was built from: the runbook builds a launcher again only where these differ)
for t in io-scope io-net; do sha256sum "tools/$t.c" | cut -d" " -f1 > "$P/tools/$t.sha256"; done
# Include prebuilt static Linux aarch64 launchers when present and matching the current source checksums.
if [ -x tools/aarch64/io-scope ] && [ -x tools/aarch64/io-net ] &&
  cmp -s "$P/tools/io-scope.sha256" tools/aarch64/io-scope.sha256 2> /dev/null &&
  cmp -s "$P/tools/io-net.sha256" tools/aarch64/io-net.sha256 2> /dev/null; then
  mkdir -p "$P/tools/aarch64"
  cp tools/aarch64/io-scope tools/aarch64/io-net "$P/tools/aarch64/"
  cp "$P/tools/io-scope.sha256" "$P/tools/io-net.sha256" "$P/tools/aarch64/"
fi
# the same source gives the same bytes when it is built with the same compiler (the launchers are compiled here, static):
# the installer's hash of the package, and the app's hash of the installer, change only when Io or that compiler does
tar --sort=name --mtime='2026-01-01 00:00:00 UTC' --owner=0 --group=0 --numeric-owner --mode=u+rwX,go-rwx -cf - -C "$P" . | gzip -n -9 > "$here/io.tgz"
find "${P:?}" -depth -delete
sha=$(sha256sum "$here/io.tgz" | cut -d' ' -f1)
sed -e "s/@IO_SHA256@/$sha/" -e "s/@IO_HARNESS@/$harness/g" "$here/install.sh.in" > "$here/install.sh"
echo "io.tgz: $(wc -c < "$here/io.tgz") bytes, sha256 $sha"
echo "install.sh: sha256 $(sha256sum "$here/install.sh" | cut -d' ' -f1), sets up the harness $harness when it is told none"
