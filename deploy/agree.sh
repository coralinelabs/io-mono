#!/bin/sh
# After a deploy: whether the relay serves the very installer that the extension built here vouches for (app/build.ts
# takes the hash of deploy/relay-cf/install.sh into the extension, and every install and recovery line it gives asks
# the relay for the installer by that hash, and checks it against it). The installer is fetched as anyone fetches it,
# by its hash and as the latest (/install.sh, which lines handed out before asked for), and held against that hash
# and against the copy in each package the pages serve (and in the page for recovering a name); one that does not
# agree is said, and this fails: then no new person could set up, and no name be recovered, until the two are
# deployed from one build (deploy/deploy.sh). Asking for it by its hash is also what makes the relay keep it (its
# object of releases keeps a deploy's own the first time that deploy's code runs): a deploy is not done until the
# release it carries is addressable, for as long as it is not retired. (An extension added by hand before vouches
# for the installer it was built with, which the relay keeps: its lines go on working. SPEC §8, §16.)
#   deploy/agree.sh [the relay's address]   (default: the relay of the deployment this repository carries)
set -eu
cd "$(dirname "$0")/.."
[ -z "${IO_DEPLOYMENT:-}" ] || IO_DEPLOYMENT=$(realpath "$IO_DEPLOYMENT")
DENO=${DENO:-$(command -v deno)}
RELAY=${1:-$("$DENO" run --quiet --allow-read deploy/deployment.ts ${IO_DEPLOYMENT:+--file "$IO_DEPLOYMENT"} relay)}
[ -f deploy/relay-cf/install.sh ] || { echo "agree: there is no installer built here (deploy/relay-cf/build-package.sh)"; exit 1; }
want=$(sha256sum deploy/relay-cf/install.sh | cut -d' ' -f1)
# (the extension's two packages, whose files are stored as they are, and the page for recovering a name, which gives a
# line of its own)
for page in home/extension/io-chrome.zip home/extension/io-firefox.zip home/recover/index.html; do
  grep -a -q "$want" "deploy/site-cf/dist/$page" 2> /dev/null || {
    echo "agree: the $page built here (deploy/site-cf/dist) does not vouch for the installer built here ($want): build them together (deploy/deploy.sh)"
    exit 1
  }
done
# (fetched anew each time, past any cache on the way: a deploy takes a moment to be everywhere, and the relay's
# object of releases a moment to start on its code; IO_AGREE_TRIES, 12 unless told, five seconds apart)
# (what nothing hashes to is what a refused fetch gives: said as nothing)
NOTHING=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
got= latest= i=0
while [ "$i" -lt "${IO_AGREE_TRIES:-12}" ]; do
  i=$((i + 1))
  got=$(curl -fsSL "${RELAY%/}/install/$want.sh?agree=$(date +%s)$i" | sha256sum | cut -d' ' -f1) || got=
  latest=$(curl -fsSL "${RELAY%/}/install.sh?agree=$(date +%s)$i" | sha256sum | cut -d' ' -f1) || latest=
  [ "$got" != "$NOTHING" ] || got=
  [ "$latest" != "$NOTHING" ] || latest=
  [ "$got" != "$want" ] || [ "$latest" != "$want" ] || break
  [ "$i" -ge "${IO_AGREE_TRIES:-12}" ] || sleep 5
done
if [ "$got" != "$want" ]; then
  echo "agree: ${RELAY%/}/install/$want.sh is not the installer the extension vouches for (it serves ${got:-nothing} there): every install and recovery line it gives would stop at its first step. Deploy both from one build: deploy/deploy.sh"
  exit 1
fi
if [ "$latest" != "$want" ]; then
  echo "agree: ${RELAY%/}/install.sh is not the installer the extension vouches for (it serves ${latest:-nothing}, the extension vouches for $want): the latest is not this deploy's. Deploy both from one build: deploy/deploy.sh"
  exit 1
fi
echo "agree: ${RELAY%/}/install.sh is the installer the extension vouches for ($want), and it is kept by its hash"
