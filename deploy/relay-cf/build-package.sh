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
# The preview build cannot overwrite the release installer or archive.
out=$here
case "${1:-}" in
  --next) out="$here/../next-cf/.host"; mkdir -p "$out" ;;
  "") ;;
  *) echo "usage: build-package.sh [--next]" >&2; exit 2 ;;
esac
P="$out/.pkg"
[ ! -e "$P" ] || find "${P:?}" -depth -delete
mkdir -p "$P/tools" "$P/demo" "$P/harness"
cp -r src deno.json deno.lock "$P/"
# (the lab's platform, src/lab, runs rollouts on Io's wall from this same tree; it is no part of what a person installs)
rm -rf "$P/src/lab"
cp demo/box.sh "$P/demo/"
cp harness/*.sh harness/README.md "$P/harness/" # (the recipes Io comes with; a box may be given any other, as a file)
mkdir "$P/harness/locked"
mkdir "$P/harness/agents"
cp harness/agents/managed.sh "$P/harness/agents/"
cp harness/locked/setup.ts harness/locked/package.json harness/locked/package-lock.json "$P/harness/locked/"
cc -O2 -static -o "$P/tools/io-scope" tools/io-scope.c
cc -O2 -static -o "$P/tools/io-net" tools/io-net.c
cp tools/io-scope.c tools/io-net.c "$P/tools/"
cp tools/vm-fetch.sh tools/vm.pins "$P/tools/" # (what a workspace's machine is made of: where it is fetched from, and its checksums)
cp tools/io-vm-darwin.swift tools/io-vm-darwin.entitlements "$P/tools/" # (Apple Virtualization.framework launcher, compiled on macOS)
# Cover source and executable together. The Linux ARM installer builds from these
# same sources, without picking up any untracked prebuilt executables.
for t in io-scope io-net; do
  src=$(sha256sum "$P/tools/$t.c")
  bin=$(sha256sum "$P/tools/$t")
  printf '%s %s\n' "${src%% *}" "${bin%% *}" > "$P/tools/$t.sha256"
done
# the same source gives the same bytes when it is built with the same compiler (the launchers are compiled here, static):
# the installer's hash of the package, and the app's hash of the installer, change only when Io or that compiler does
tar --sort=name --mtime='2026-01-01 00:00:00 UTC' --owner=0 --group=0 --numeric-owner --mode=u+rwX,go-rwx -cf - -C "$P" . | gzip -n -9 > "$out/io.tgz"
find "${P:?}" -depth -delete
sha=$(sha256sum "$out/io.tgz" | cut -d' ' -f1)
sed -e "s/@IO_SHA256@/$sha/" -e "s/@IO_HARNESS@/$harness/g" "$here/install.sh.in" > "$out/install.sh"
if [ "$out" != "$here" ]; then
  domain=$("$DENO" run --quiet --allow-read deploy/deployment.ts ${IO_DEPLOYMENT:+--file "$IO_DEPLOYMENT"} domain)
  # Only the package origin changes. Never send a proof for a different deployment to Next.
  "$DENO" run --quiet --allow-read="$out" --allow-write="$out" deploy/next-cf/installer.ts "$out/install.sh" "$domain"
fi
echo "io.tgz: $(wc -c < "$out/io.tgz") bytes, sha256 $sha"
echo "install.sh: sha256 $(sha256sum "$out/install.sh" | cut -d' ' -f1), sets up the harness $harness when it is told none"
