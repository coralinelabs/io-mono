#!/bin/sh
# Online release check. Use a disposable home and a clean Deno cache. No provider or deployment credentials are needed.
set -eu
umask 077
cd "$(dirname "$0")/.."
deno=${DENO:-$(command -v deno)}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/io-dependencies.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$tmp/home" "$tmp/opt"
clean() {
  env -i HOME="$tmp/home" PATH=/usr/bin:/bin:/usr/sbin:/sbin DENO_DIR="$tmp/cache" DENO_NO_UPDATE_CHECK=1 "$@"
}
# Check every lock separately. Pull the actual Deno modules into an empty cache.
clean "$deno" cache --frozen --config deno.json src/main.ts src/relay/relay.ts
clean "$deno" audit --frozen-lockfile
(
  cd app
  clean "$deno" cache --frozen --config deno.json src/main.ts ext/background.ts
  clean "$deno" audit --frozen-lockfile
)
for f in setup.ts package.json package-lock.json; do cp "harness/locked/$f" "$tmp/opt/harness-$f"; done
# Match the native target, including optional prebuilt binaries. No dependency hooks or agent code run here.
runtime=$(clean "$deno" run --no-config --no-lock --no-npm --no-remote --no-code-cache --allow-read \
  --allow-write="$tmp/home" --allow-run "$tmp/opt/harness-setup.ts" "$tmp/home" "$tmp/opt")
cd "$runtime"
audit() {
  clean "$runtime/node/bin/node" "$runtime/node/lib/node_modules/npm/bin/npm-cli.js" audit "$@" \
    --ignore-scripts --no-update-notifier --registry=https://registry.npmjs.org/
}
audit
audit signatures
