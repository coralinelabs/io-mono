#!/bin/sh
# Deploys Io's pages (one Worker: the service's domain, every name's address, its operator's own site), with the
# extension's packages and the page at Io's own address for a browser without it.
# Whose service: the deployment this repository carries, or the one whose file IO_DEPLOYMENT names
# (deploy/deployment.ts): the Worker's name, its routes and what it is told come from there, and are put around this
# folder's wrangler.toml (wrangler.deploy.toml, made here each time).
# What is this computer's own is in no file of the repository: the Cloudflare token (CLOUDFLARE_API_TOKEN) and, where
# they are not on the PATH, wrangler (WRANGLER) and Deno (DENO) come from the environment, or from a shell file that
# sets them, which IO_DEPLOY_ENV names.
# A route that another Worker holds is not taken: free it first (deploy/site-cf/routes.py), which is how the site
# before this one is brought back as well.
set -eu
[ -z "${IO_DEPLOYMENT:-}" ] || { IO_DEPLOYMENT=$(realpath "$IO_DEPLOYMENT"); export IO_DEPLOYMENT; }
if [ -n "${IO_DEPLOY_ENV:-}" ]; then
  set -a
  . "$IO_DEPLOY_ENV"
  set +a
fi
: "${CLOUDFLARE_API_TOKEN:?the Cloudflare token: in the environment, or set by the file IO_DEPLOY_ENV names}"
DENO=${DENO:-$(command -v deno)}
WRANGLER=${WRANGLER:-$(command -v wrangler)}
export DENO WRANGLER_SEND_METRICS=false
cd "$(dirname "$0")"
./build.sh
"$DENO" run --quiet --allow-read ../deployment.ts ${IO_DEPLOYMENT:+--file "$IO_DEPLOYMENT"} wrangler site wrangler.toml > wrangler.deploy.toml
"$WRANGLER" deploy --config wrangler.deploy.toml "$@"
# (the packages just deployed vouch for an installer: whether the relay serves that one is said now; from
# deploy/deploy.sh, once both halves are deployed)
[ -n "${IO_PACKAGE_BUILT:-}" ] || ../agree.sh
