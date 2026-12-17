#!/bin/sh
# Builds what the pages' Worker serves into deploy/site-cf/dist: home/ (the homepage, at the service's domain, with the
# extension's packages at /extension/ and, at Io's own address /app/, the page for a browser without the extension)
# with its other daily views in scenes/, and org/ (its operator's own site). No app is served: Io in a browser is its extension (SPEC §16).
# Whose service: the deployment this repository carries, or the one whose file IO_DEPLOYMENT names
# (deploy/deployment.ts). The pages are public; the legal ones still say they are drafts.
#   deploy/site-cf/build.sh [flags for site/build.ts in place of the default: --legal-drafts]
set -eu
[ -z "${IO_DEPLOYMENT:-}" ] || IO_DEPLOYMENT=$(realpath "$IO_DEPLOYMENT")
cd "$(dirname "$0")/../.."
DENO=${DENO:-$(command -v deno)}
of() { "$DENO" run --quiet --allow-read deploy/deployment.ts ${IO_DEPLOYMENT:+--file "$IO_DEPLOYMENT"} "$1"; }
home=$(of home)
org=$(of org)
# The extension vouches for the installer of this tree, built now (the same source gives the same bytes:
# deploy/relay-cf/build-package.sh), never for one that happens to be on the disk; deploy/deploy.sh builds it once for
# both halves, and so does the page for recovering a name.
[ -n "${IO_PACKAGE_BUILT:-}" ] || DENO="$DENO" deploy/relay-cf/build-package.sh
# The extension, for the same deployment and as a release is built (SPEC §16): until it is in the browsers' stores,
# its two packages are served beside the page that says how to add them by hand (/extension/), and the page at Io's
# own address offers them too.
ext=deploy/site-cf/.ext
rm -rf "$ext"
mkdir -p "$ext"
for browser in chrome firefox; do
  "$DENO" run --allow-read --allow-write --allow-run --allow-env app/build.ts --extension $([ $browser = chrome ] || echo --firefox) --minify \
    --out "$ext/io-$browser" ${IO_DEPLOYMENT:+--deployment "$IO_DEPLOYMENT"}
done
[ "$#" -gt 0 ] || set -- --legal-drafts
"$DENO" run --allow-read --allow-write site/build.ts "$@" --app /app/ --io "$home" --org "https://$org/" \
  --extension "$PWD/$ext" ${IO_DEPLOYMENT:+--deployment "$IO_DEPLOYMENT"}
rm -rf "$ext"
out=deploy/site-cf/dist
rm -rf "$out"
mkdir -p "$out"
cp -r site/dist/home "$out/home"
cp -r site/dist/scenes "$out/scenes"
cp -r site/dist/org "$out/org"
echo "deploy/site-cf/dist: $(find "$out" -type f | wc -l) files"
