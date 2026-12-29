#!/bin/sh
# Build the preview in its own output directory, never on top of the release packages.
set -eu
cd "$(dirname "$0")/../.."
DENO=${DENO:-$(command -v deno)}
[ -z "${IO_DEPLOYMENT:-}" ] || IO_DEPLOYMENT=$(realpath "$IO_DEPLOYMENT")
out="$PWD/deploy/next-cf"
DENO="$DENO" deploy/relay-cf/build-package.sh --next
mkdir -p "$out/.ext"
for browser in chrome firefox; do
  "$DENO" run --allow-read --allow-write --allow-run --allow-env app/build.ts --extension --next --minify \
    $([ "$browser" = firefox ] && echo --firefox) --out "$out/.ext/io-$browser" ${IO_DEPLOYMENT:+--deployment "$IO_DEPLOYMENT"}
done
"$DENO" run --allow-read --allow-write site/build.ts --next --legal-drafts --app /open/ \
  --extension "$out/.ext" ${IO_DEPLOYMENT:+--deployment "$IO_DEPLOYMENT"}
# The site worker serves only files under home and org. Host files have their own
# route and use the same authorization decision as the release package.
mkdir -p "$out/dist/releases"
cp "$out/.host/install.sh" "$out/dist/releases/$(sha256sum "$out/.host/install.sh" | cut -d' ' -f1).sh"
cp "$out/.host/io.tgz" "$out/dist/releases/$(sha256sum "$out/.host/io.tgz" | cut -d' ' -f1).tgz"
"$DENO" run --allow-read deploy/next-cf/config.ts ${IO_DEPLOYMENT:+"$IO_DEPLOYMENT"} > "$out/wrangler.deploy.json"
