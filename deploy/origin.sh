#!/bin/sh
# The runbook of a trial model's origin (SPEC §18; the program is src/relay/origin.ts), for the computer beside the
# model a deployment lends, where no service manager is to keep it: a loop in the background that starts the origin
# again whenever it stops, with its log beside it. (Where systemd is wanted, deploy/io-origin.service runs `run`.)
#   deploy/origin.sh key D        makes its key, once, and prints the public half: put it among the trial's origins in
#                                 the deployment's file, and deploy the relay
#   deploy/origin.sh start D      starts it, and says whether it is in
#   deploy/origin.sh stop D       stops it: it says bye, ends what it has (30 seconds at most), and goes
#   deploy/origin.sh restart D
#   deploy/origin.sh status D     whether it runs, and its last lines
#   deploy/origin.sh log D        its log as it grows (ctrl-c leaves it running)
#   deploy/origin.sh run D        the loop itself, in the foreground (what start runs in the background)
# D is its folder, the origin's alone (0700): key (its key), env (its settings), origin.log, origin.pid.
# Its settings, each kept in D/env when it is given and read from there at every start:
#   IO_ORIGIN_RELAY  the relay's address (https://<domain>/relay)
#   IO_ORIGIN_MODEL  the model's address (http://127.0.0.1:<port>: on this computer, or a tunnel's end here)
#   IO_ORIGIN_MOST   how many requests it takes at once (4 unless told)
#   IO_ORIGIN_KEY    its key's file, where it is not D/key
#   DENO             the runtime (the one on the PATH unless told)
# It heals by itself: the loop starts it again 5 seconds after it stops; it dials again when its socket closes; and
# while its model does not answer it says so, and is given nothing. Nobody needs to be at the computer for any of it.
set -eu
umask 077 # (its folder, its key and its log are its own)
cmd=${1:?key, start, stop, restart, status, log or run}
D=$(realpath -m -- "${2:?its folder}")
APP=$(cd "$(dirname "$0")/.." && pwd -P)
mkdir -p "$D"
chmod 700 "$D"
say() { printf '%s\n' "origin.sh: $*"; }
[ -f "$D/env" ] || : > "$D/env"
for v in IO_ORIGIN_RELAY IO_ORIGIN_MODEL IO_ORIGIN_MOST IO_ORIGIN_KEY DENO; do
  eval "val=\${$v:-}"
  [ -n "$val" ] || continue
  { grep -v "^$v=" "$D/env" || true; } > "$D/env.new"
  printf "%s='%s'\n" "$v" "$(printf '%s' "$val" | sed "s/'/'\\\\''/g")" >> "$D/env.new"
  mv "$D/env.new" "$D/env"
done
. "$D/env"
DENO=${DENO:-$(command -v deno || true)}
[ -n "$DENO" ] && [ -x "$DENO" ] || { say "no Deno: set DENO"; exit 1; }
KEY=${IO_ORIGIN_KEY:-$D/key}
export DENO_DIR="${DENO_DIR:-$D/deno-cache}" DENO_NO_UPDATE_CHECK=1
# a pid file counts only while that process is this folder's loop (after a reboot the number may be anyone's)
alive() {
  [ -f "$D/origin.pid" ] || return 1
  its=$(cat "$D/origin.pid")
  [ -n "$its" ] && kill -0 "$its" 2> /dev/null && { tr '\0' '\n' < "/proc/$its/cmdline"; } 2> /dev/null | grep -qxF -- "$D"
}
# (the log is kept to its last 10 MB or so: when it is longer, its newer half is what stays)
rotate() {
  [ "$(wc -c < "$D/origin.log" 2> /dev/null || echo 0)" -le 10485760 ] && return
  tail -c 5242880 "$D/origin.log" > "$D/origin.log.new" && mv "$D/origin.log.new" "$D/origin.log"
}
host_of() { printf '%s\n' "$1" | sed -E 's#^[a-z]+://([^/]+).*#\1#'; }
run() {
  : "${IO_ORIGIN_RELAY:?the relay's address: IO_ORIGIN_RELAY=https://<domain>/relay}" "${IO_ORIGIN_MODEL:?the model's address: IO_ORIGIN_MODEL=http://127.0.0.1:<port>}"
  [ -f "$KEY" ] || { say "no key at $KEY: make one with deploy/origin.sh key $D"; exit 1; }
  net="$(host_of "$IO_ORIGIN_RELAY"),$(host_of "$IO_ORIGIN_MODEL")"
  # (the key systemd hands io-origin.service, as its credential: the origin is told so, and reads it as one)
  cred=
  case $KEY in "${CREDENTIALS_DIRECTORY:-/nowhere}"/*) cred=--credential ;; esac
  stopping= child=
  trap 'stopping=1; [ -z "$child" ] || kill -TERM "$child" 2> /dev/null || true' TERM INT HUP
  while [ -z "$stopping" ]; do
    rotate
    "$DENO" run --quiet --allow-net="$net" --allow-read="$KEY" --allow-env=HTTP_PROXY,HTTPS_PROXY,ALL_PROXY,http_proxy,https_proxy,all_proxy "$APP/src/relay/origin.ts" --relay "$IO_ORIGIN_RELAY" --key "$KEY" $cred \
      --model "$IO_ORIGIN_MODEL" --most "${IO_ORIGIN_MOST:-4}" >> "$D/origin.log" 2>&1 &
    child=$!
    # (a signal ends a wait: the loop waits again until the origin itself has ended)
    while kill -0 "$child" 2> /dev/null; do wait "$child" || true; done
    child=
    [ -z "$stopping" ] || break
    say "it stopped; it is started again in 5 seconds" >> "$D/origin.log"
    sleep 5 &
    wait $! || true
  done
}
case $cmd in
key)
  [ ! -e "$KEY" ] || { say "$KEY is there already: an origin keeps its key (remove it from the deployment's file before you make another)"; exit 1; }
  "$DENO" run --quiet --allow-write="$(dirname "$KEY")" "$APP/src/relay/origin.ts" --new-key "$KEY"
  ;;
run) run ;;
start)
  if alive; then say "it runs already"; exit 0; fi
  : "${IO_ORIGIN_RELAY:?the relay's address: IO_ORIGIN_RELAY=https://<domain>/relay}" "${IO_ORIGIN_MODEL:?the model's address: IO_ORIGIN_MODEL=http://127.0.0.1:<port>}"
  [ -f "$KEY" ] || { say "no key at $KEY: make one with deploy/origin.sh key $D"; exit 1; }
  : >> "$D/origin.log"
  lines=$(wc -l < "$D/origin.log")
  setsid nohup "$0" run "$D" > /dev/null 2>&1 < /dev/null &
  echo $! > "$D/origin.pid"
  for _ in $(seq 1 100); do
    tail -n "+$((lines + 1))" "$D/origin.log" | grep -q '^origin: in at ' && break
    sleep 0.2
  done
  if tail -n "+$((lines + 1))" "$D/origin.log" | grep -q '^origin: in at '; then say "it runs, and is in: $(tail -n "+$((lines + 1))" "$D/origin.log" | grep '^origin: in at ' | tail -n 1 | sed 's/^origin: //')"
  elif alive; then say "it runs, and is not in yet (it keeps dialing; see deploy/origin.sh log $D)"
  else
    say "it did not start; its last lines:"
    tail -n 5 "$D/origin.log"
    exit 1
  fi
  ;;
stop)
  if alive; then
    its=$(cat "$D/origin.pid")
    kill -TERM "$its" 2> /dev/null || true
    for _ in $(seq 1 400); do alive || break; sleep 0.1; done
    if alive; then say "it has not ended after 40 s (process $its)"; exit 1; fi
    say "stopped"
  fi
  rm -f "$D/origin.pid"
  ;;
restart)
  "$0" stop "$D"
  "$0" start "$D"
  ;;
status)
  if alive; then say "running"; else say "stopped"; fi
  tail -n 5 "$D/origin.log" 2> /dev/null || true
  ;;
log) tail -n 50 -f "$D/origin.log" ;;
*)
  say "key, start, stop, restart, status, log or run"
  exit 2
  ;;
esac
