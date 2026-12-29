#!/bin/sh
# A preview deployment never deploys the relay or the canonical website.
set -eu
cd "$(dirname "$0")/../.."
if [ "${1:-}" != "--built" ]; then
  deploy/next-cf/build.sh
else
  shift
fi
python3 deploy/next-cf/verify.py
if [ -n "${IO_DEPLOY_ENV:-}" ]; then
  set -a
  . "$IO_DEPLOY_ENV"
  set +a
fi
export WRANGLER_SEND_METRICS=false
cd deploy/next-cf
case "${1:-}" in
  --dry-run) exec "${WRANGLER:-wrangler}" deploy --config wrangler.deploy.json --dry-run ;;
  "") : "${CLOUDFLARE_API_TOKEN:?Set CLOUDFLARE_API_TOKEN or IO_DEPLOY_ENV}"
     exec "${WRANGLER:-wrangler}" deploy --config wrangler.deploy.json ;;
  *) echo "Usage: deploy.sh [--built] [--dry-run]" >&2; exit 2 ;;
esac
