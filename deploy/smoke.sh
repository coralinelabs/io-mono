#!/bin/bash
# After a deploy: Io as a browser that has nothing of it gets it, in a real browser on this machine, against a box that
# runs here, through the service's relay (deploy/smoke.ts). The page at Io's own address serves no app; the extension's
# package is fetched from the service's page for it and held to the SHA-256 that page names; a full Chrome with a fresh
# profile adds it as Load unpacked does, is given a link to the box in its page and let in at the computer by the
# enrollment note the page shows (SPEC §10), says hello, approves one host script with real clicks, and opens the
# device list. Ends with SMOKE OK, or SMOKE FAILED and 1.
#   EXT_CHROME=<a full Chrome> [EXT_CHROME_LIB=<its libraries>] deploy/smoke.sh <out folder> [box folder] [homepage]
# The homepage, when none is given: the one of the deployment this repository carries (deploy/deployment.ts). The box:
# a disposable test box with the stand-in harness (echo), started by demo/box.sh against that service's relay, and with no device (the
# computer lets in a box's first device alone); default data/apptest. The browser is let in as that device, and taken
# out again at the end, so that the box is left as it was found. The browser
# (Chrome for Testing's chrome: the headless shell loads no extension) reaches the service's host and this computer
# and nothing else, uses a profile of its own in the out folder, and is ended with this script. EXT_PORT: its DevTools
# port (9440 unless told); EXT_CHROME_TMP: a short folder for its temp files.
set -u
cd "$(dirname "$0")/.."
OUT=$(realpath -m "${1:?where the pictures and logs go}")
BOX=${2:-data/apptest}
[ -x "$BOX/bin/deno" ] && DENO=${DENO:-$PWD/$BOX/bin/deno} && export DENO_DIR=${DENO_DIR:-$PWD/$BOX/deno-cache}
DENO=${DENO:-$(command -v deno)}
export DENO
HOMEPAGE=${3:-$("$DENO" run --quiet --allow-read deploy/deployment.ts home)}
[ -x "${EXT_CHROME:-}" ] || { echo "no browser: EXT_CHROME=<a full Chrome> (Chrome for Testing's chrome)"; exit 1; }
mkdir -p "$OUT"
case $(demo/box.sh devices "$BOX" list 2>&1) in "no devices yet"*) ;; *)
  echo "$BOX has a device already, or does not answer (the computer lets in a box's first device alone: remove them there, demo/box.sh devices $BOX remove <id>, or start a box of its own):"
  demo/box.sh devices "$BOX" list
  exit 1
  ;;
esac
EXT_OUT="$OUT" "$DENO" run --quiet --config app/deno.json -A deploy/smoke.ts "$HOMEPAGE" "$BOX" 2>&1 | tee "$OUT/smoke.log"
code=${PIPESTATUS[0]}
echo "--- the box's devices:"
demo/box.sh devices "$BOX" list
# (the browser's own, taken out again: the box had none, and the browser's profile goes with this run)
for id in $(demo/box.sh devices "$BOX" list | cut -d' ' -f1 | grep -E '^[A-Za-z0-9_-]{43}$'); do demo/box.sh devices "$BOX" remove "$id"; done
exit "$code"
