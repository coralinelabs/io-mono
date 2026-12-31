#!/bin/sh
# A box on this machine, reachable through a relay: its door (which runs the sandbox and approved host scripts) and its
# daemon, each a separate process with only what it needs. The runbook for a box run by hand, and what the installed
# `io` command and the service units call:
#   demo/box.sh start D [harness] [relay]    make the box once (in D, for that relay), then start door and daemon in
#                                            the background
#   demo/box.sh stop D                       stop them (the sandbox goes with the door, and what the door was running)
#   demo/box.sh restart D [harness] [relay]
#   demo/box.sh status D
#   demo/box.sh pair D                       at the computer: the box's first device, let in by the enrollment note it
#                                            made (asked for, or given on the input or in IO_LET_NOTE), while the box
#                                            has no device; every later browser connects through `io connect`
#   demo/box.sh connect D [--inspect | --approve CODE]  at the computer: inspect or approve a new browser's sealed request
#   demo/box.sh devices D [list | remove ID [--keep ID,ID]]   at the computer: the device list, removing a device
#   demo/box.sh name D …                     at the computer: the box's name (io name)
#   demo/box.sh unlock D --forget             at the computer: the vault given up (io unlock)
#   demo/box.sh console D pair|connect|devices|name|unlock …  the same in this terminal, as the installed `io` command runs them
#   demo/box.sh door D [--supervise-box]     the door in the foreground (with --supervise-box for a service unit; see deploy/io-door.service)
#   demo/box.sh inside D program [args]      a program in the daemon's container (test/container_test.ts looks around there)
# A harness is no part of Io: it is a recipe, a shell script the door runs in the sandbox, which says in a line of its
# own which protocol the daemon speaks to what it starts (harness/README.md). `harness` is the name of one that came
# with Io (harness/<name>.sh; `echo` is Io's stand-in, with a sandbox (files, terminal) and no model) or the path of
# any other; a box that is named none has the stand-in.
# What the box is to run with (the model's address and key, IO_MODEL_URL and IO_MODEL_KEY, which the door gives to its
# gateway alone: a harness is given the address a sandbox has for the model, and no key. The address is one that is
# asked the way OpenAI's API is, on the internet or on this computer; there is none unless one is given.
# IO_MODEL_HOURLY, how many questions the gateway passes on to the model within an hour, from everything in the
# sandboxes together (6000 if none is given; 0: any number; what is no whole number is refused at the start); IO_NAME;
# IO_VISITS=<harness> for an account of the sandbox in which your agent visits other boxes' chats) is kept in D/env (yours alone)
# whenever it is given, and read from there at every start: a restart from another shell starts the same box, and a
# start with a new value changes just that one. (A box that is running goes on with what its door was started with:
# a new value is kept at once, and holds from the next start of the door, so `restart`.) The harness is kept the same
# way (D/harness): `box.sh start D` is enough from then on. Only the door is given any of it: the daemon starts with
# nothing of the environment this was run in.
set -eu
umask 077 # the box's files are the person's alone: its logs hold the conversation
# (as the person: a door started as root would run every "as you" script as root)
[ "$(id -u)" != 0 ] || { echo "Io runs as you, not as root"; exit 1; }
# (a folder or a recipe named from where this is run is that one: resolved there once, before this goes to Io's own)
HERE=$(pwd)
cd "$(dirname "$0")/.."
APP=$(pwd -P)
cmd=${1:?start, stop, restart, status, pair, connect, devices, name, door, box, autostart or uninstall}
here() {
  case $1 in /*) p=$1 ;; *) p=$HERE/$1 ;; esac
  realpath -m -- "$p" 2>/dev/null || {
    d=$(dirname -- "$p") b=$(basename -- "$p")
    [ -d "$d" ] && printf '%s/%s\n' "$(cd "$d" && pwd -P)" "$b" || printf '%s\n' "$p"
  }
}
D=$(here "${2:?the workspace folder}")
M=$D/m
bare_metal() {
  [ "${IO_BARE_METAL:-}" = 1 ] || [ -f "$M/door/bare-metal" ] || grep -qs "^IO_BARE_METAL='1'$" "$D/env" 2>/dev/null
}
hash256() {
  if command -v sha256sum >/dev/null; then digest=$(sha256sum < "$1") || return 1
  else digest=$(shasum -a 256 < "$1") || return 1; fi
  printf '%s\n' "${digest%% *}"
}
detach() {
  if command -v setsid >/dev/null; then printf 'setsid nohup'
  else printf 'nohup'; fi
}
# A harness, by the name of one of Io's own recipes or by the path of any other: where its recipe is (`recipe`). The
# door reads it, once, and runs exactly what it read (SPEC §14): nothing here reads it, and nothing here knows a harness.
harness_of() {
  case $1 in
  */*) recipe=$(here "$1") ;;
  *) recipe=$APP/harness/$1.sh ;;
  esac
  [ -f "$recipe" ] || {
    echo "no agent software \"$1\": the name of a recipe that came with Io ($(find "$APP/harness" -maxdepth 1 -name '*.sh' -exec basename {} .sh \; | sort | tr '\n' ' ' | sed 's/ $//')), or the path of a recipe"
    exit 2
  }
}
# The protocol the daemon speaks to a harness: what the door's own copy of its recipe says, which is the copy it runs.
protocol_of() {
  p=$(sed -n 's/^# io-protocol: \([a-z]*\)$/\1/p' "$1" 2> /dev/null | head -n 1)
  case $p in
  acp | dsh | echo) printf '%s\n' "$p" ;;
  *)
    echo "the door has not taken the agent's software for this workspace (start it: demo/box.sh start D)" >&2
    exit 1
    ;;
  esac
}
# Deno: the one given (DENO), else the one this box was installed with (D/bin/deno, its cache beside it), else the
# one on the PATH. So the same line starts a box again from any shell, with nothing to remember.
if [ -z "${DENO:-}" ]; then
  if [ -x "$D/bin/deno" ]; then
    DENO=$D/bin/deno
    export DENO_DIR="${DENO_DIR:-$D/deno-cache}"
  else
    DENO=$(command -v deno || true)
  fi
fi
[ -z "${DENO_DIR:-}" ] || export DENO_DIR
export DENO_NO_UPDATE_CHECK=1 # (none of Io's processes asks the runtime's maker whether there is a newer one)
# (nor the person, at a terminal, for what a program was not given: that is refused there as everywhere, SPEC §14)
export DENO_NO_PROMPT=1
run() { "$DENO" run --quiet "$@"; }
needs_deno() {
  [ -n "$DENO" ] && [ -x "$DENO" ] || { echo "no Deno: set DENO to the one Io was installed with (or put deno on the PATH)"; exit 1; }
  DENO=$(realpath "$DENO")
  dv=$("$DENO" --version 2>/dev/null | sed -n 's/^deno \([0-9]*\)\.\([0-9]*\).*/\1 \2/p' | head -n 1)
  if [ -n "$dv" ]; then
    set -- $dv
    if [ "${1:-0}" -lt 2 ] || { [ "${1:-0}" -eq 2 ] && [ "${2:-0}" -lt 9 ]; }; then
      echo "Io requires Deno 2.9 or newer (for unix: --allow-net rules); found Deno $1.$2 at $DENO" >&2
      exit 1
    fi
  fi
}
# a pid file counts only while that process is this box's (after a reboot the number may be anyone's)
alive() {
  [ -f "$D/$1.pid" ] || return 1
  its=$(cat "$D/$1.pid")
  # (the folder as one whole argument after --dir: never as the beginning of another folder's name)
  # (a process that ends between the two looks leaves no file to read: that is "not alive", said without a word)
  [ -n "$its" ] && kill -0 "$its" 2>/dev/null || return 1
  if [ -r "/proc/$its/cmdline" ]; then
    { tr '\0' '\n' < "/proc/$its/cmdline"; } 2>/dev/null | grep -x -F -A1 -- "--dir" | grep -q -x -F -- "$M"
  else
    ps -p "$its" -o args= 2>/dev/null | grep -q -F -- "--dir $M"
  fi
}
# A process that was only just started is, for a moment, still the shell that is about to become it: it counts as
# this box's when it has become the program (or has ended in the attempt). Waited for here, up to two seconds.
became() {
  for _ in $(seq 1 20); do
    alive "$1" && return 0
    kill -0 "$(cat "$D/$1.pid" 2>/dev/null)" 2>/dev/null || return 0
    sleep 0.1
  done
}
# One setting kept in D/env: in place of the one kept before, the others as they are.
keep() {
  { grep -v "^$1=" "$D/env" || true; } > "$D/env.new"
  printf "%s='%s'\n" "$1" "$(printf '%s' "$2" | sed "s/'/'\\\\''/g")" >> "$D/env.new"
  mv "$D/env.new" "$D/env"
}
# What the harness needs: each value given now is kept (in place of the one kept before), and all are read back.
settings() {
  mkdir -p "$D"
  chmod 700 "$D" # also for a box made before this line was here
  [ -f "$D/env" ] || : > "$D/env"
  # A workspace made by the Io before these names (the release of 21 November) keeps what it had: the model's address
  # and key under the names that Io gave them become IO_MODEL_URL and IO_MODEL_KEY, once, unless those are kept already
  # (then the old line goes). The door takes the key into its vault at its start, and out of this file.
  for old in DEEPSEEK_BASE_URL=IO_MODEL_URL DEEPSEEK_API_KEY=IO_MODEL_KEY; do
    new=${old#*=} old=${old%=*}
    grep -q "^$old=" "$D/env" || continue
    if grep -q "^$new=" "$D/env"; then
      sed "/^$old=/d" "$D/env" > "$D/env.new"
    else
      sed "s/^$old=/$new=/" "$D/env" > "$D/env.new"
      echo "kept from the Io before this one: $old, as $new now"
    fi
    mv "$D/env.new" "$D/env"
  done
  for v in IO_MODEL_URL IO_MODEL_KEY IO_MODEL_HOURLY IO_NAME IO_DEVTOOLS IO_VISITS IO_VM IO_VM_CPUS IO_VM_MEMORY IO_VM_DISK IO_BARE_METAL; do
    eval "val=\${$v:-}"
    [ -n "$val" ] || continue
    # (a recipe kept by its path is kept by where it is, from wherever this was run)
    case $v=$val in IO_VISITS=*/*) val=$(here "$val") ;; esac
    keep "$v" "$val"
  done
  # the harness of the account that visits, if the box has one (as kept: this start may not have named it). (The Io
  # before this one called the recipe dsh-acp `acp`, here and as the box's harness, below: kept by its name from now
  # on, unless a recipe of that name came with this Io.)
  visits=$(. "$D/env"; printf '%s' "${IO_VISITS:-}")
  if [ "$visits" = acp ] && [ ! -f "$APP/harness/acp.sh" ]; then
    visits=dsh-acp
    keep IO_VISITS "$visits"
  fi
  vrecipe=
  if [ -n "$visits" ]; then
    harness_of "$visits"
    vrecipe=$recipe
  fi
  # ...and the box's own: the one named now, else the one kept, else Io's stand-in
  harness=${1:-$(cat "$D/harness" 2> /dev/null || echo echo)}
  [ "$harness" != acp ] || [ -f "$APP/harness/acp.sh" ] || harness=dsh-acp
  harness_of "$harness"
  # (a recipe that is a file of the person's is kept by where it is, from any folder this is run in)
  case $harness in */*) harness=$recipe ;; esac
  printf '%s\n' "$harness" > "$D/harness"
  # The Io before this one gave dsh a model at http://127.0.0.1:18888 where it was named none: this one gives it none
  # it is not named. Said where that held, on a workspace from before its machine (its files still in folders here,
  # and no machine made yet), until a model is named.
  if [ ! -e "$M/sandbox/disk.raw" ] && { [ -d "$M/sandbox/root" ] || [ -d "$M/sandbox/work" ]; } && ! grep -q '^IO_MODEL_URL=' "$D/env"; then
    case $harness in dsh | dsh-acp)
      echo "the Io before this one gave the agent the model at http://127.0.0.1:18888 when it was named none; this one gives it none it is not named. If yours is there, run the installer again with IO_MODEL_URL=http://127.0.0.1:18888"
      ;;
    esac
  fi
}
# The door: as the person, with the plain permission to run programs (it runs whatever a device approves). It writes
# its own folder, the folder its socket is in (the sockets of the sandboxes' networks are made there too), the two
# sandboxes and the gateway's folder; it may ask who it runs as, how long the computer has been up and how much memory
# it has to spare (the machine gives some back when it runs short: its monitor's socket, SPEC §12). It has no
# network itself: what a sandbox reaches goes through the gateway, which the door starts in a container of its own
# and gives the model's address and key (a sandbox is given neither: it has an address of its own for the model) and,
# if one is set, the hour's measure for the model (IO_MODEL_HOURLY).
door() {
  set -a
  . "$D/env"
  set +a
  mkdir -p "$M/run" "$M/models"
  chmod 700 "$M/run" "$M/models"
  ulimit -n "$(ulimit -Hn)" 2>/dev/null || true # as many files as the computer allows: connections are files
  ulimit -c 0 # no core of the door, or of anything it starts: they hold the vault's key and what it opens (SPEC §6.9)
  # (in place of this shell, so that the number noted for it is the door's own; "$@": how it is put in the background)
  # (--allow-ffi: one call, to make itself non-dumpable; it may write `env`, to take the model's key out of it once
  # the vault holds it)
  net_allow="unix:$M/run/door.sock,unix:$M/run/door.sock.tmp,unix:$M/sandbox/run/vsock.sock,unix:$M/sandbox/run/api.sock,unix:$M/agents/host.sock,unix:$M/agents/delegate.sock,unix:$M/abroad/shared.sock,unix:$M/run/reach/sandbox/screen.sock"
  bare_flag=
  if bare_metal; then
    net_allow="127.0.0.1,$net_allow,unix:$M/run/reach/sandbox/files.sock,unix:$M/run/reach/sandbox/shared.sock,unix:$M/run/reach/sandbox/term.sock,unix:$M/run/reach/sandbox/harness.sock,unix:$M/run/reach/sandbox/visit.sock,unix:$M/sandbox/run/files.sock,unix:$M/sandbox/run/shared.sock,unix:$M/sandbox/run/term.sock,unix:$M/sandbox/run/harness.sock,unix:$M/sandbox/run/visit.sock,unix:$M/sandbox/run/screen.sock"
    bare_flag="--dangerously-bare-metal"
  elif [ "$(uname -s)" = Darwin ]; then
    net_allow="$net_allow,unix:$M/sandbox/run/ctl.sock,unix:$M/run/reach/sandbox/files.sock,unix:$M/run/reach/sandbox/shared.sock,unix:$M/run/reach/sandbox/term.sock,unix:$M/run/reach/sandbox/harness.sock,unix:$M/run/reach/sandbox/visit.sock"
  fi
  sup_write=
  if [ -n "${SUPERVISE_BOX:-}" ]; then
    sup_write=",$D/box.pid,$D/box.log,$D/box.log.1"
  fi
  exec "$@" "$DENO" run --quiet --no-prompt --allow-read --allow-ffi --allow-write="$M/door,$M/run,$M/models,$M/net,$M/sandbox,$M/abroad,$M/gateway,$M/agents/host.sock,$M/agents/delegate.sock,$D/env,$D/env.door$sup_write" --allow-net="$net_allow" \
    --allow-run --allow-env --allow-sys=osUptime,uid,systemMemoryInfo src/main.ts door --dir "$M" --env "$D/env" --harness "$recipe" --vm "${IO_VM:-$APP/vm}" \
    ${bare_flag:+"$bare_flag"} ${vrecipe:+--visit-harness "$vrecipe"} \
    ${SUPERVISE_BOX:+--supervise-box --box-home "$D" --box-script "$APP/demo/box.sh" --box-log "$D/box.log" --box-pid "$D/box.pid"}
}
# The daemon: the one process strangers reach. It runs in a container of its own (bubblewrap) that holds its folder,
# the folder of the host tool's socket, the folder of the door's socket (read-only: it calls there, and makes nothing;
# the sockets that lead to the sandbox's services are there too), the runtime and Io's source read-only. The
# computer's key, the door's folder, the person's home and the model's key are not in it at all, whatever the
# runtime's own permissions come to; under io-scope it reaches no abstract socket and signals nothing. And it is in
# a network of its own, with nothing in it but itself: what it reaches goes through the door's gateway, which lets
# it reach the box's relay and nothing else (not the computer's own services, not the local network, not the rest
# of the internet). It is given nothing of the environment this was run in.
# Io's own supervisor (`io net`) makes that network and starts the container inside it, and starts both anew if the
# network goes away: it runs programs and writes the network's folder, and has nothing else.
# (`contained`: that container, around the program it is given; `inside`, below, runs any other program there, to
# look at what the daemon is given.)
BEFORE=
# The package covers both launchers and their checksums. On a developer checkout these
# are only local build records. Rebuild if either the source or the executable changed.
launchers() {
  if bare_metal || [ "$(uname -s)" != Linux ]; then return 0; fi
  for t in io-scope io-net; do
    bin=$APP/tools/$t
    source_hash=$(hash256 "$bin.c") || exit 1
    if [ -f "$bin" ] && [ ! -L "$bin" ] && [ -x "$bin" ] && [ -f "$bin.sha256" ] && [ ! -L "$bin.sha256" ]; then
      binary_hash=$(hash256 "$bin") || exit 1
      [ "$(cat "$bin.sha256")" != "$source_hash $binary_hash" ] || continue
    fi
    build=$(mktemp -d "$APP/tools/.build.XXXXXXXX") || exit 1
    if ! cc -O2 -static -o "$build/$t" "$bin.c"; then
      rm -rf -- "$build"
      echo "tools/$t is missing or changed. Install a C compiler and static libc to rebuild it."
      exit 1
    fi
    binary_hash=$(hash256 "$build/$t") || exit 1
    printf '%s %s\n' "$source_hash" "$binary_hash" > "$build/$t.sha256"
    mv -fT "$build/$t" "$bin"
    mv -fT "$build/$t.sha256" "$bin.sha256"
    rmdir "$build"
  done
}
contained() {
  launchers
  cache=${DENO_DIR:-$HOME/.cache/deno}
  # the one thing Io's source needs from outside (a library for the channel's post-quantum part) is fetched here,
  # once, checked against the lock file; inside its container the daemon fetches nothing
  { [ -d "$cache/npm/registry.npmjs.org/@noble/post-quantum/0.5.2" ] &&
    [ -d "$cache/npm/registry.npmjs.org/@noble/ciphers/2.0.1" ] &&
    [ -d "$cache/npm/registry.npmjs.org/@noble/hashes/2.0.1" ] &&
    [ -d "$cache/npm/registry.npmjs.org/@noble/curves/2.0.1" ]; } || "$DENO" cache --quiet --frozen --config "$APP/deno.json" src/main.ts
  mkdir -p "$M/run" "$M/net/daemon" "$M/abroad" "$M/box/.deno/npm/registry.npmjs.org/@noble"
  chmod 700 "$M/abroad"
  ulimit -n "$(ulimit -Hn)" 2>/dev/null || true
  ulimit -c 0
  if bare_metal || [ "$(uname -s)" != Linux ]; then
    # Explicit --dangerously-bare-metal (or non-Linux host without bwrap/nft): runs directly under Deno's own narrow
    # read/write/env flags, with no bubblewrap or network namespace wall. Door token arrives on stdin, never in env.
    exec $BEFORE env -i HOME="$M/box" PATH=/usr/bin:/bin DENO_DIR="$cache" DENO_NO_UPDATE_CHECK=1 DENO_NO_PROMPT=1 "$@"
  fi
  # (of the runtime's cache it is shown that library's own folder, which holds it and the two it stands on, and
  # nothing else the person has ever fetched)
  # (the container ends with the supervisor, and the supervisor with its own process group, which is how `stop`
  # ends them, or with the service that started it)
  # Always run bwrap with --clearenv; when Door supervises the daemon, the per-boot token flows over stdin only.
  BWRAP=$(command -v bwrap || echo /usr/bin/bwrap)
  exec $BEFORE env -i HOME="$HOME" PATH=/usr/bin:/bin DENO_DIR="$cache" DENO_NO_UPDATE_CHECK=1 DENO_NO_PROMPT=1 \
    "$DENO" run --quiet --no-prompt --cached-only --frozen --config "$APP/deno.json" --allow-run --allow-ffi \
    --allow-read="/usr,/bin,/sbin,$M/net/daemon,$APP/tools" --allow-write="$M/net/daemon" \
    "$APP/src/main.ts" net --dir "$M" --name daemon ${NET_TOKEN_STDIN:+--door-token-stdin} -- \
    "$BWRAP" --die-with-parent --unshare-user --disable-userns --uid "$(id -u)" --gid "$(id -g)" --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/sbin /sbin \
    --ro-bind "$M/net/daemon/resolv.conf" /etc/resolv.conf --ro-bind "$M/net/daemon/hosts" /etc/hosts --ro-bind-try /etc/ssl/certs /etc/ssl/certs \
    --proc /proc --dev /dev --tmpfs /tmp \
    --ro-bind "$DENO" "$DENO" --ro-bind "$APP/src" "$APP/src" --ro-bind "$APP/deno.json" "$APP/deno.json" \
    --ro-bind "$APP/deno.lock" "$APP/deno.lock" --ro-bind "$APP/tools/io-scope" "$APP/tools/io-scope" \
    --bind "$M/box" "$M/box" --bind "$M/agents" "$M/agents" --bind "$M/abroad" "$M/abroad" --ro-bind "$M/run" "$M/run" \
    --ro-bind "$cache/npm/registry.npmjs.org/@noble" "$M/box/.deno/npm/registry.npmjs.org/@noble" \
    --clearenv --setenv HOME "$M/box" --setenv DENO_DIR "$M/box/.deno" --setenv DENO_NO_UPDATE_CHECK 1 --setenv DENO_NO_PROMPT 1 --setenv PATH /usr/bin:/bin \
    --chdir "$APP" \
    "$APP/tools/io-scope" "$@"
}
# ("$@": how it is put in the background, if it is)
box() {
  BEFORE="$*"
  # (the daemon is told which protocol each harness speaks, and nothing else of it: it is shown no recipe; which, the
  # door's own copy of each recipe says, as the door has it for its start, which comes first)
  protocol=$(protocol_of "$M/door/harness.sh")
  vprotocol=
  [ -z "$vrecipe" ] || vprotocol=$(protocol_of "$M/door/visit-harness.sh")
  # (it reads the proxy variables only to know that none is set, as none is in its container: its sockets are then
  # Io's own client's, src/core/ws.ts; and it is told bare metal as the door is: that workspace has no desktop, and no
  # address that adds a bound secret to a request)
  bare_flag=
  if bare_metal; then bare_flag="--dangerously-bare-metal"; fi
  token_flag=
  if [ -n "${BOX_TOKEN_STDIN:-}" ]; then token_flag="--door-token-stdin"; fi
  contained "$DENO" run --quiet --no-prompt --cached-only --frozen --config "$APP/deno.json" --allow-net --allow-ffi \
    --allow-read="$M/box,$M/run,$M/agents,$M/abroad" --allow-write="$M/box,$M/agents,$M/abroad,$M/run/door.sock,$M/run/reach" --allow-env=HOME,HTTP_PROXY,HTTPS_PROXY,ALL_PROXY,http_proxy,https_proxy,all_proxy \
    src/main.ts box --dir "$M" --harness "$protocol" ${vprotocol:+--visit-harness "$vprotocol"} ${bare_flag:+"$bare_flag"} ${token_flag:+"$token_flag"}
}
start() {
  needs_deno
  launchers
  settings "${1:-}"
  relay=${2:-}
  if [ ! -f "$M/box.pub" ]; then
    # (a box is made for one relay, and Io has none of its own: whoever makes the box names it)
    [ -n "$relay" ] || { echo "a new box is made for one relay: name it (demo/box.sh start D [harness] <relay>)"; exit 2; }
    run --allow-read="$D" --allow-write="$D" --allow-env=HOME src/main.ts init --dir "$M" --relay "$relay"
  fi
  # If door is running without box (or box without door), restart both cleanly so Door parents the daemon and
  # delivers the per-boot door.sock authentication token exclusively over an anonymous stdin pipe (zero env/disk).
  if { alive door && ! alive box; } || { ! alive door && alive box; }; then
    stop >/dev/null
  fi
  alive door || {
    # (what the door of the run before said is kept, one run back: it is where a box that would not start says why)
    [ ! -s "$D/door.log" ] || mv "$D/door.log" "$D/door.log.1"
    : > "$D/door.log"
    [ ! -s "$D/box.log" ] || mv "$D/box.log" "$D/box.log.1"
    : > "$D/box.log"
    SUPERVISE_BOX=1
    # shellcheck disable=SC2046
    door $(detach) > "$D/door.log" 2>&1 &
    echo $! > "$D/door.pid"
    SUPERVISE_BOX=
    became door
  }
  # (its own line, said when its socket is there: the gateway it starts first says a line of its own before that)
  for _ in $(seq 1 150); do
    grep -q "^door: listening on " "$D/door.log" 2>/dev/null && break
    alive door || break
    sleep 0.2
  done
  if ! alive door || ! grep -q "^door: listening on " "$D/door.log"; then
    echo "the door did not start; see $D/door.log"
    tail -n 3 "$D/door.log" 2>/dev/null
    exit 1
  fi
  for _ in $(seq 1 150); do
    grep -q "^box: reachable" "$D/box.log" 2>/dev/null && break
    alive door || break
    sleep 0.2
  done
  # (said to whoever started it, in a person's words: what Io's parts are called is the runbook's own business)
  up="Io is running: workspace $(grep -o '^box [A-Za-z0-9_-]\{22,\}' "$D/box.log" | tail -n 1 | cut -d' ' -f2) (agent software: $harness)"
  if alive box && grep -q "^box: reachable" "$D/box.log"; then
    echo "$up, $(grep -o 'reachable through .*' "$D/box.log" | tail -n 1)"
  elif alive box; then
    # (it runs, and keeps trying: the computer's own console works without the relay, and so does everything already paired once the relay is back)
    echo "$up, not reachable through the relay yet (it keeps trying; see $D/box.log)"
  else
    echo "Io did not start; see $D/box.log"
    tail -n 3 "$D/box.log" 2>/dev/null
    exit 1
  fi
}
# Io started again by itself after a restart of the computer, or not (SPEC §14): `on`, `off`. Where the person's own
# systemd is: a user unit that runs this runbook's start and stop (so the door and the daemon run in its group, and a
# logout ends nothing), with lingering, so that it starts at the computer's start and not at the person's first login
# (turned on only if it was off, and off again only if Io turned it on). Elsewhere: a line of the person's crontab.
# What was done is kept in D/autostart (`systemd`, `systemd linger`, `cron`), so that `off` undoes that and no more.
UNIT=io.service
unit_file() { printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT"; }
systemd_user() { command -v systemctl > /dev/null && systemctl --user show-environment > /dev/null 2>&1; }
xml_escape() {
  printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g'
}
autostart() {
  mkdir -p "$D"
  case ${1:-} in
  on)
    [ ! -s "$D/autostart" ] || { echo "it starts by itself already ($(cat "$D/autostart"))"; return 0; }
    nl=$(printf '\n_') nl=${nl%_} tab=$(printf '\t') cr=$(printf '\r')
    case "$D$APP$DENO${DENO_DIR:-}" in
      *[\'\"\\%\$\`\&\<\>\;\|"$nl""$tab""$cr"]*)
        echo "Io's folder holds a character a unit cannot name: it is not started by itself here; start it with $D/bin/io start"
        return 0
        ;;
    esac
    if systemd_user; then
      f=$(unit_file)
      if [ -f "$f" ] && ! grep -qF -- "$D" "$f"; then echo "another Io starts by itself for this account ($f): this one does not"; return 0; fi
      mkdir -p "$(dirname "$f")"
      {
        echo "# Io, started by itself after a restart of the computer ($D/bin/io autostart off undoes it)"
        echo "[Unit]"
        echo "Description=Io (the workspace in $D)"
        echo "[Service]"
        echo "Type=oneshot"
        echo "RemainAfterExit=yes"
        echo "Environment=\"DENO=$DENO\" \"DENO_DIR=${DENO_DIR:-$D/deno-cache}\""
        echo "ExecStart=/bin/sh \"$APP/demo/box.sh\" start \"$D\""
        echo "ExecStop=/bin/sh \"$APP/demo/box.sh\" stop \"$D\""
        echo "TimeoutStopSec=60"
        echo "[Install]"
        echo "WantedBy=default.target"
      } > "$f.new" && mv "$f.new" "$f"
      how=systemd
      if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2> /dev/null)" != yes ]; then
        if loginctl enable-linger 2> /dev/null; then how="systemd linger"
        else echo "lingering could not be turned on for $(id -un): Io starts at your first login, not at the computer's start (sudo loginctl enable-linger $(id -un) changes that)"; fi
      fi
      systemctl --user daemon-reload && systemctl --user enable "$UNIT" > /dev/null 2>&1 || { echo "systemd did not take the unit: Io does not start by itself"; rm -f "$f"; return 0; }
      # (an Io that runs now was started outside the unit, as the installer starts it: it is handed to the unit,
      # stopped and started by it, so that the door and the daemon run in its group and io stop and restart reach them)
      if alive door || alive box; then
        stop > /dev/null
        if systemctl --user restart "$UNIT" > /dev/null 2>&1; then echo "Io was started again, by its unit"
        else echo "systemd did not start the unit: start Io with $D/bin/io start"; fi
      fi
    elif [ "$(uname -s)" = Darwin ] && command -v launchctl > /dev/null; then
      plist="$HOME/Library/LaunchAgents/local.io.box.plist"
      mkdir -p "$HOME/Library/LaunchAgents"
      xapp=$(xml_escape "$APP/demo/box.sh")
      xd=$(xml_escape "$D")
      xdeno=$(xml_escape "$DENO")
      xdir=$(xml_escape "${DENO_DIR:-$D/deno-cache}")
      cat > "$plist.new" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.io.box</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>$xapp</string><string>start</string><string>$xd</string></array>
  <key>EnvironmentVariables</key><dict><key>DENO</key><string>$xdeno</string><key>DENO_DIR</key><string>$xdir</string></dict>
  <key>RunAtLoad</key><true/>
</dict></plist>
PLIST
      mv "$plist.new" "$plist"
      launchctl load -w "$plist" > /dev/null 2>&1 || true
      how=launchd
    elif command -v crontab > /dev/null; then
      # (with the runtime it was installed with, as the unit has it: cron's PATH has none)
      ctmp=$(mktemp "$D/.crontab.XXXXXXXX") || { echo "crontab did not take the line: Io does not start by itself"; return 0; }
      cerr=$(mktemp "$D/.crontab.err.XXXXXXXX") || { rm -f "$ctmp"; echo "crontab did not take the line: Io does not start by itself"; return 0; }
      if crontab -l > "$ctmp" 2> "$cerr"; then
        :
      elif grep -qiE 'no crontab for|can.?t open' "$cerr" || [ ! -s "$cerr" ]; then
        : > "$ctmp"
      else
        rm -f "$ctmp" "$cerr"
        echo "crontab did not take the line: Io does not start by itself"
        return 0
      fi
      rm -f "$cerr"
      { grep -vF "# io autostart $D" "$ctmp" || true; printf '@reboot DENO="%s" DENO_DIR="%s" /bin/sh "%s/demo/box.sh" start "%s" # io autostart %s\n' "$DENO" "${DENO_DIR:-$D/deno-cache}" "$APP" "$D" "$D"; } |
        crontab - || { rm -f "$ctmp"; echo "crontab did not take the line: Io does not start by itself"; return 0; }
      rm -f "$ctmp"
      how=cron
    else
      echo "this computer has neither systemd for you nor cron: Io does not start by itself after a restart; start it with $D/bin/io start"
      return 0
    fi
    printf '%s\n' "$how" > "$D/autostart"
    echo "Io starts by itself after a restart of the computer ($how; $D/bin/io autostart off undoes it)"
    ;;
  off)
    how=$(cat "$D/autostart" 2> /dev/null || true)
    case $how in
    systemd*)
      systemctl --user stop "$UNIT" > /dev/null 2>&1 || true
      systemctl --user disable "$UNIT" > /dev/null 2>&1 || true
      rm -f "$(unit_file)"
      systemctl --user daemon-reload > /dev/null 2>&1 || true
      [ "$how" != "systemd linger" ] || loginctl disable-linger 2> /dev/null || true
      ;;
    launchd)
      plist="$HOME/Library/LaunchAgents/local.io.box.plist"
      launchctl unload -w "$plist" > /dev/null 2>&1 || true
      rm -f "$plist"
      ;;
    cron)
      ctmp=$(mktemp "$D/.crontab.XXXXXXXX") || ctmp=
      if [ -n "$ctmp" ]; then
        if crontab -l > "$ctmp" 2> /dev/null; then
          { grep -vF "# io autostart $D" "$ctmp" || true; } | crontab -
        fi
        rm -f "$ctmp"
      fi
      ;;
    esac
    rm -f "$D/autostart"
    [ -z "$how" ] || echo "Io does not start by itself any more after a restart of the computer"
    ;;
  *)
    echo "autostart on, or autostart off"
    exit 2
    ;;
  esac
}
stop() {
  # (and a pairing an Io before this one left waiting in the background: this one runs none)
  for p in pair box door; do
    if alive "$p"; then
      its=$(cat "$D/$p.pid")
      # (the daemon is a small tree: its container, and itself inside; started by this script, they are one process
      # group, named by the number that was noted)
      { [ "$p" = box ] && kill -- "-$its" 2>/dev/null; } || kill "$its"
      # It has ended when it has ended, not when it was told to: the door finishes what it must first (it turns the
      # workspace's machine off: seconds), and holds its records until then. Whoever starts a box again, or puts
      # another Io in its place, does so after this returns.
      for _ in $(seq 1 400); do
        alive "$p" || break
        sleep 0.1
      done
      if alive "$p"; then echo "$p has not ended after 40 s (process $its): look at it before starting this box again"; else echo "stopped $p"; fi
    fi
    if [ -f "${D:?}/${p:?}.pid" ] && ! alive "$p"; then unlink "${D:?}/${p:?}.pid"; fi
  done
}
# At the computer, with the computer's own key: these reach the daemon through its console socket (a file only this
# account can open), and read and write the box's folder. `name` also asks the names service.
console() { run --allow-read="$M" --allow-write="$M" --allow-net=unix:"$M/box/console.sock" --allow-env=HOME "$@"; }
# (`io pair` lets the computer's first device in: it also gives that device's enrollment note to the door, through the
# door's socket, and takes the note from IO_LET_NOTE where it is not typed or given on its input. A variable the
# program may not read is no variable that is unset: the runtime stops, or asks the person at the terminal.)
pairing() { run --allow-read="$M" --allow-write="$M" --allow-net=unix:"$M/box/console.sock",unix:"$M/run/door.sock" --allow-env=HOME,IO_LET_NOTE "$@"; }
# The pasted here-document contains only ciphertext. Keep it off argv and separate from
# interactive approval. On an interactive terminal, open /dev/tty for live [y/N] confirmation;
# non-interactive callers (host agents or explicit one-time host escalations) run with /dev/null
# and default to read-only inspection unless --approve <check code> is passed (in one word, or as its four groups).
connecting() {
  shift
  group='[0-9A-Za-z][0-9A-Za-z][0-9A-Za-z][0-9A-Za-z][0-9A-Za-z]'
  case "$#" in
  0)
    if [ -t 0 ]; then echo "Copy the command from the new browser and run it here." >&2; return 2; fi
    ;;
  1)
    [ "$1" = "--inspect" ] || { echo "Run the command copied from the new browser without extra options." >&2; return 2; }
    ;;
  2)
    [ "$1" = "--approve" ] && [ -n "$2" ] || { echo "Run the command copied from the new browser without extra options." >&2; return 2; }
    ;;
  5)
    case "$1:$2:$3:$4:$5" in
    --approve:$group:$group:$group:$group) set -- --approve "$2-$3-$4-$5" ;;
    *) echo "Run the command copied from the new browser without extra options." >&2; return 2 ;;
    esac
    ;;
  *)
    echo "Run the command copied from the new browser without extra options." >&2; return 2
    ;;
  esac
  # At most 32 KiB plus line endings. The extra byte detects overflow. Base64 preserves
  # exactly what was pasted, including NUL and trailing newlines, through a shell variable.
  # When stdin is a terminal (e.g. `io connect --inspect` or `--approve CODE`), leave it empty
  # so connect can look up a recent verified request from the workspace's own chat log.
  if [ -t 0 ]; then
    IO_CONNECT_INPUT=""
  else
    IO_CONNECT_INPUT=$(head -c 33025 | base64)
  fi
  export IO_CONNECT_INPUT
  if [ -t 1 ] && [ -t 2 ] && ( : < /dev/tty ) 2>/dev/null; then
    run --allow-read="$M" --allow-write="$M" --allow-net=unix:"$M/box/console.sock",unix:"$M/run/door.sock" \
      --allow-env=HOME,IO_CONNECT_INPUT src/main.ts connect "$@" --dir "$M" < /dev/tty
  else
    run --allow-read="$M" --allow-write="$M" --allow-net=unix:"$M/box/console.sock",unix:"$M/run/door.sock" \
      --allow-env=HOME,IO_CONNECT_INPUT src/main.ts connect "$@" --dir "$M" < /dev/null
  fi
}
# (`io name` talks to no daemon: it signs with the computer's key by itself and asks the names service, wherever
# that is. A new recovery key's code goes to the terminal, or into the one new file named with --code-file: that
# file's folder is all it may write beside the box's.)
named() {
  into=
  prev=
  for a in "$@"; do
    [ "$prev" = "--code-file" ] && into=$(dirname -- "$(realpath -m -- "$a")")
    prev=$a
  done
  run --allow-read="$M" --allow-write="$M${into:+,$into}" --allow-net --allow-env=HOME "$@"
}
# (`io unlock` reaches the box console for history resets and the door through its socket, or $M/box when offline.)
unlocking() { run --allow-read="$M" --allow-write="$M/run/door.sock,$M/door,$M/box" --allow-net=unix:"$M/box/console.sock",unix:"$M/run/door.sock" --allow-env=HOME src/main.ts "$@" --dir "$M"; }
# (`io model` without arguments reads at the console; with an address it loads ~/.io/device/device.json and talks over the relay.)
modeling() {
  if [ "$#" -gt 1 ]; then
    run --allow-read="$M,$HOME/.io/device" --allow-write="$M,$HOME/.io/device" --allow-net --allow-env=HOME src/main.ts "$@" --dir "$M"
  else
    console src/main.ts "$@" --dir "$M"
  fi
}
start_args() {
  s1= s2= SUPERVISE_BOX=
  for a in "$@"; do
    if [ "$a" = "--dangerously-bare-metal" ]; then
      export IO_BARE_METAL=1
    elif [ "$a" = "--supervise-box" ]; then
      SUPERVISE_BOX=1
    elif [ -z "$s1" ]; then
      s1=$a
    elif [ -z "$s2" ]; then
      s2=$a
    fi
  done
}
case $cmd in
start)
  shift 2
  start_args "$@"
  start "$s1" "$s2"
  ;;
restart)
  shift 2
  start_args "$@"
  stop
  start "$s1" "$s2"
  ;;
stop) stop ;;
door)
  shift 2
  start_args "$@"
  needs_deno
  launchers
  settings "$s1"
  door
  ;;
box)
  echo "demo/box.sh box can no longer run standalone because the door authenticates the daemon over an anonymous pipe." >&2
  echo "Use 'demo/box.sh start D [harness] [relay]' (background) or 'demo/box.sh door D --supervise-box' (foreground / service unit, see deploy/io-door.service)." >&2
  exit 2
  ;;
box-child)
  shift 2
  start_args "$@"
  needs_deno
  settings "$s1"
  NET_TOKEN_STDIN=1
  BOX_TOKEN_STDIN=1
  box
  ;;
inside) # a program of your choosing in the daemon's container, in this terminal: to see what the daemon is given
  needs_deno
  [ -d "$M/box" ] || { echo "no box in $D"; exit 1; }
  shift 2
  contained "$@"
  ;;
pair) # at the computer: the first device, by its enrollment note (io pair)
  needs_deno
  shift 2
  pairing src/main.ts pair "$@" --dir "$M"
  ;;
connect)
  needs_deno
  shift 2
  connecting connect "$@"
  ;;
console) # at the computer, in this terminal: io pair, io connect, io devices …, io model …, io name … (what the installed `io` command calls)
  needs_deno
  shift 2
  case ${1:-} in
  pair) pairing src/main.ts "$@" --dir "$M" ;;
  connect) connecting "$@" ;;
  devices) console src/main.ts "$@" --dir "$M" ;;
  model) modeling "$@" ;;
  name) named src/main.ts "$@" --dir "$M" ;;
  unlock) unlocking "$@" ;;
  *)
    echo "pair, connect, devices, model, name or unlock"
    exit 2
    ;;
  esac
  ;;
devices)
  needs_deno
  shift 2
  console src/main.ts devices "$@" --dir "$M"
  ;;
name)
  needs_deno
  shift 2
  named src/main.ts name "$@" --dir "$M"
  ;;
unlock) # at the computer: the vault opened with the name's recovery code (asked for), or given up (--forget)
  needs_deno
  shift 2
  unlocking unlock "$@"
  ;;
status)
  # (first in a person's words, then each part by the runbook's own name for it)
  if alive door && alive box; then echo "Io is running"; else echo "Io is not running"; fi
  for p in door box; do
    if alive "$p"; then echo "$p: running"; else echo "$p: stopped"; fi
  done
  if [ -s "$D/autostart" ]; then echo "it starts by itself after a restart of the computer ($(cat "$D/autostart"))"; else echo "it does not start by itself after a restart of the computer"; fi
  ;;
autostart) # on | off: Io started by itself after a restart of the computer, or not (SPEC §14)
  needs_deno
  autostart "${3:-}"
  ;;
uninstall) # Io stopped, and started by itself no more: what is left, and how it goes, is said
  stop
  autostart off
  name=$(sed -n 's/.*"name": *"\([a-z0-9-]*\)".*/\1/p' "$M/setup.json" 2> /dev/null || true)
  echo "Io is stopped, and does not start by itself any more. What is left is yours, and stays until you remove it:"
  echo "  the workspace in $D (its files, the records of the conversation, the computer's keys): rm -rf '$D' removes it"
  [ -z "$name" ] || echo "  the name $name, still yours (its recovery code points it at another computer): $D/bin/io name release $name gives it up"
  ;;
*)
  echo "start, stop, restart, status, pair, connect, devices, name, door, box, autostart or uninstall"
  exit 2
  ;;
esac
