#!/bin/sh
# Deploys Io's service whole, from one build, in the one order that holds: Io's package and its installer are built
# once (deploy/relay-cf/build-package.sh); the relay is deployed with them (with the names service: the extension of
# this tree asks it for what this tree's relay has); then the pages with the extension's packages, which vouch for that
# very installer; then the installer is fetched as anyone fetches it and held against the packages' hash
# (deploy/agree.sh), as the latest and by its hash: the relay keeps it by its hash from then on, beside every one before
# it. An extension that a person added by hand before vouches for the installer it was built with, which the relay
# keeps: its install and recovery lines go on working, unless that installer is retired (deploy/retire.sh), and then
# they say so, and what to do (SPEC §8, §16).
# What is this computer's own (the Cloudflare token, wrangler, Deno) comes as the two deploy scripts take it.
#   deploy/deploy.sh
set -eu
[ -z "${IO_DEPLOYMENT:-}" ] || { IO_DEPLOYMENT=$(realpath "$IO_DEPLOYMENT"); export IO_DEPLOYMENT; }
if [ -n "${IO_DEPLOY_ENV:-}" ]; then
  set -a
  . "$IO_DEPLOY_ENV"
  set +a
fi
: "${CLOUDFLARE_API_TOKEN:?the Cloudflare token: in the environment, or set by the file IO_DEPLOY_ENV names}"
DENO=${DENO:-$(command -v deno)}
export DENO
here=$(cd "$(dirname "$0")" && pwd)
"$here/relay-cf/build-package.sh"
# (each half deploys what was built here, and builds no package of its own)
IO_PACKAGE_BUILT=1 "$here/relay-cf/deploy.sh"
IO_PACKAGE_BUILT=1 "$here/site-cf/deploy.sh"
"$here/agree.sh"
