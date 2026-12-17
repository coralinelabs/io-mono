#!/bin/sh
# Deploys the relay, with the names service, Io's installer and its package (one Worker, at /relay on the service's
# domain). Whose service: the deployment this repository carries, or the one whose file IO_DEPLOYMENT names
# (deploy/deployment.ts): the Worker's name, its routes and the names it keeps for its operator come from there, and
# are put around this folder's wrangler.toml (wrangler.deploy.toml, made here each time); so does the list of the
# hashes it retired (retired.json, made here each time, which the Worker is built with: deploy/retire.sh adds to it).
# The Worker keeps the installer and the package it is deployed with, by their SHA-256, beside every one before.
# What is this computer's own is in no file of the repository: the Cloudflare token (CLOUDFLARE_API_TOKEN) and, where
# they are not on the PATH, wrangler (WRANGLER) and Deno (DENO) come from the environment, or from a shell file that
# sets them, which IO_DEPLOY_ENV names.
# Undo: wrangler delete --name <the Worker's name> (from this folder).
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
# (the package and its installer, built here; or, from deploy/deploy.sh, the ones it built for both halves)
[ -n "${IO_PACKAGE_BUILT:-}" ] || ./build-package.sh
"$DENO" run --quiet --allow-read ../deployment.ts ${IO_DEPLOYMENT:+--file "$IO_DEPLOYMENT"} wrangler relay wrangler.toml > wrangler.deploy.toml
# Resolve Deno's cached @noble npm modules for Wrangler's esbuild bundler (Rev 5 suite.ts dependencies).
npm_dir=$("$DENO" info --json | "$DENO" eval --quiet 'const info = JSON.parse(await new Response(Deno.stdin.readable).text()); console.log(info.npmCache);')/registry.npmjs.org
cat >> wrangler.deploy.toml <<EOF

[alias]
"@noble/hashes/sha3.js" = "$npm_dir/@noble/hashes/2.0.1/sha3.js"
"@noble/hashes/sha2.js" = "$npm_dir/@noble/hashes/2.0.1/sha2.js"
"@noble/hashes/hmac.js" = "$npm_dir/@noble/hashes/2.0.1/hmac.js"
"@noble/hashes/hkdf.js" = "$npm_dir/@noble/hashes/2.0.1/hkdf.js"
"@noble/hashes/utils.js" = "$npm_dir/@noble/hashes/2.0.1/utils.js"
"@noble/ciphers/chacha.js" = "$npm_dir/@noble/ciphers/2.0.1/chacha.js"
"@noble/ciphers/aes.js" = "$npm_dir/@noble/ciphers/2.0.1/aes.js"
"@noble/curves/utils.js" = "$npm_dir/@noble/curves/2.0.1/utils.js"
"@noble/curves/abstract/fft.js" = "$npm_dir/@noble/curves/2.0.1/abstract/fft.js"
"@noble/post-quantum/ml-dsa.js" = "$npm_dir/@noble/post-quantum/0.5.2/ml-dsa.js"
"@noble/post-quantum/ml-kem.js" = "$npm_dir/@noble/post-quantum/0.5.2/ml-kem.js"
"@noble/post-quantum/slh-dsa.js" = "$npm_dir/@noble/post-quantum/0.5.2/slh-dsa.js"
EOF
"$DENO" run --quiet --allow-read ../deployment.ts ${IO_DEPLOYMENT:+--file "$IO_DEPLOYMENT"} retired > retired.json
# (never a relay whose own installer or package is retired: every new setup would stop at its first step)
for f in install.sh io.tgz; do
  sha=$(sha256sum "$f" | cut -d' ' -f1)
  if grep -q "\"$sha\"" retired.json; then
    echo "relay: the $f built here ($sha) is retired in the deployment's file: every new setup would stop there. Build one that is not, or take it out of the list"
    exit 1
  fi
done
exec "$WRANGLER" deploy --config wrangler.deploy.toml "$@"
