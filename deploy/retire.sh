#!/bin/sh
# Retires an installer or a package of Io's by its SHA-256 (SPEC §8): the service's relay keeps every one it has
# served, and gives a retired one to nobody. A line that asks for a retired installer (or one that carries a retired
# package) is told, in Io's words, that it comes from an extension that is out of date, why, and what to do; so is an
# installer that asks for a retired package (and so is a package no installer still given carries). It is added to the
# deployment's file (deploy/deployment.json, or the one IO_DEPLOYMENT names), to its list of retired hashes, sorted and
# with none twice; the relay's next deploy applies it (deploy/deploy.sh; a Deno relay, at its next start with
# --retired). The installer and the package this tree builds now are never retired: every new setup would stop there.
# Undone by taking the entry out of the file, and deploying.
#   deploy/retire.sh <sha256> "<why, in a few plain words>"
set -eu
cd "$(dirname "$0")/.."
[ -z "${IO_DEPLOYMENT:-}" ] || { IO_DEPLOYMENT=$(realpath "$IO_DEPLOYMENT"); export IO_DEPLOYMENT; }
DENO=${DENO:-$(command -v deno)}
export DENO
[ $# -eq 2 ] || { echo 'deploy/retire.sh <sha256> "<why, in a few plain words>"'; exit 2; }
sha=$(printf '%s' "$1" | tr 'A-F' 'a-f')
file=${IO_DEPLOYMENT:-$PWD/deploy/deployment.json}
# (the tree's own installer and package, built as a deploy builds them: the same source gives the same bytes)
sh deploy/relay-cf/build-package.sh > /dev/null
for f in install.sh io.tgz; do
  [ "$(sha256sum "deploy/relay-cf/$f" | cut -d' ' -f1)" != "$sha" ] || {
    echo "retire: $sha is the $([ "$f" = install.sh ] && echo installer || echo package) this tree builds now: retiring it would stop every new setup. Nothing was changed"
    exit 1
  }
done
"$DENO" run --quiet --allow-read --allow-write="$(dirname "$file")" deploy/deployment.ts ${IO_DEPLOYMENT:+--file "$IO_DEPLOYMENT"} retire "$sha" "$2" ||
  { echo "retire: nothing was changed"; exit 1; }
echo "retire: $sha is retired in $file. The relay's next deploy applies it (deploy/deploy.sh; a Deno relay, when it starts again with --retired)"
