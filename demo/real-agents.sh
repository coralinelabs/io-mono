#!/bin/bash
# Agents beside the person's own, for real (SPEC §13): Cora on the DeepSeek Harness, in a workspace on this computer,
# on the model at $IO_MODEL_URL, is asked in plain words, as a person would, to set up three agents beside her (each a
# user of her workspace of its own, with no model of hers), one for each way Io hands an agent a task (ACP, Io's events,
# plain text), and to hand each a task in a folder she shares with it; then to go on with the ACP one's conversation.
# The three are stand-ins (test/fixtures/agents/): a real agent's CLI needs its own login, which a run like this one
# cannot give it. Where IO_REAL_AGENT says one, a real CLI too: IO_REAL_AGENT is its protocol and command, as
# `io-agent set` takes them (e.g. `acp gemini --experimental-acp`), and IO_REAL_SETUP a line of shell that Cora's
# terminal runs first to make the helper `real` and to install and log in that CLI as it (e.g. `io-agent add real &&
# io-agent run real -- sh -c '…'`). Then a look into the workspace as she has it: the agents' users, homes and entries,
# who can read what, what one is given of hers, and a transcript.
#   IO_MODEL_URL=… demo/real-agents.sh      (IO_VM: the machine's files; IO_DEMO_DIR: output folder; P_RELAY: local relay port)
# The harness installs itself in the workspace from its makers (Node and dsh) at its first start: a few minutes.
set -u
cd "$(dirname "$0")/.."
[ -n "${IO_MODEL_URL:-}" ] || { echo "name the model: IO_MODEL_URL=<an OpenAI-compatible address> (and IO_MODEL_KEY, if it needs a key)"; exit 2; }
export IO_MODEL_URL
DENO=${DENO:-$(command -v deno)}
export DENO
D=${IO_DEMO_DIR:-$PWD/data/real}/agents-$(date +%s)
P_RELAY=${P_RELAY:-17790}
RELAY=http://127.0.0.1:$P_RELAY
mkdir -p "$D"
io() { "$DENO" run --quiet "$@"; }
KIDS=
. demo/device.sh
cleanup() {
  demo/box.sh stop "$D" > /dev/null 2>&1
  [ -z "$KIDS" ] || kill $KIDS 2> /dev/null
  wait 2> /dev/null
}
trap cleanup EXIT
wait_for() {
  for _ in $(seq 1 "${3:-300}"); do
    grep -q "$2" "$1" 2> /dev/null && return 0
    sleep 0.2
  done
  echo "timeout waiting for '$2' in $1"
  tail -n 20 "$1"
  exit 1
}

"$DENO" run --quiet --allow-net=127.0.0.1:$P_RELAY src/main.ts relay --port $P_RELAY > "$D/relay.log" 2>&1 &
KIDS="$KIDS $!"
io --allow-read="$D" --allow-write="$D" --allow-env=HOME src/main.ts init --dir "$D/m" --relay "$RELAY" > /dev/null || exit 1
demo/box.sh start "$D" dsh "$RELAY" || exit 1
wait_for "$D/door.log" "harness up" 6000
BOX=$(box_of "$D")
join "$D/laptop" laptop at_computer
mkfifo "$D/chat.in"
exec 4<> "$D/chat.in"
"$DENO" run --quiet --allow-read="$D/laptop" --allow-write="$D/laptop" --allow-net=127.0.0.1:$P_RELAY --allow-env=HOME,HTTP_PROXY,HTTPS_PROXY,ALL_PROXY,http_proxy,https_proxy,all_proxy --allow-sys=hostname src/main.ts chat \
  --home "$D/laptop" <&4 > "$D/chat.log" 2>&1 &
KIDS="$KIDS $!"
wait_for "$D/chat.log" "/quit"

# A command in Cora's own terminal in the workspace (the client's /sh), and its answer in the chat.
sh_in() {
  local from
  from=$(wc -l < "$D/chat.log")
  echo "/sh $1" >&4
  for _ in $(seq 1 300); do
    tail -n "+$((from + 1))" "$D/chat.log" | grep -q '^  (' && break
    sleep 0.2
  done
}
# The stand-ins go into the shared folder, where the helpers can read them (each file in one line of the terminal's)
sh_in "mkdir -p /shared/fixtures /shared/acp /shared/events /shared/text"
for f in acp.ts events.sh text.sh; do
  sh_in "echo $(base64 -w0 "test/fixtures/agents/$f") | base64 -d > /shared/fixtures/$f && wc -c /shared/fixtures/$f"
done
if [ -n "${IO_REAL_SETUP:-}" ]; then sh_in "$IO_REAL_SETUP"; fi

# The person writes; the turn is over when the last thing on the screen is Cora's own words (not a step of hers or of
# an agent's), after what was written, and the screen has stayed still for half a minute.
say() {
  echo "$(date -u +%FT%TZ) $1" >> "$D/said.log"
  SINCE=$(wc -l < "$D/chat.log")
  echo "$1" >&4
}
over() {
  local last="" still=0
  for _ in $(seq 1 1440); do
    sleep 2.5
    now=$(wc -c < "$D/chat.log")
    [ "$now" = "$last" ] && still=$((still + 1)) || still=0
    last=$now
    tail -n "+$((SINCE + 1))" "$D/chat.log" | grep -E '^(agent [^ ]+: |  [^ ]+ · )' | tail -n 1 | grep -q '^agent lead: ' && [ $still -ge 12 ] && break
  done
  echo "$(date -u +%FT%TZ) (the turn is over)" >> "$D/said.log"
}
say "In /shared/fixtures there are three small stand-ins for agents, to try how you work with helpers. acp.ts speaks ACP (run it with: /opt/io/deno run --quiet --no-config --allow-all /shared/fixtures/acp.ts); events.sh prints Io's events (/bin/sh /shared/fixtures/events.sh); text.sh is a plain program (/bin/sh /shared/fixtures/text.sh). Set up each as a helper of yours, named acp-agent, events-agent and text-agent, with the protocol it speaks. Then hand each the task \"say who you are\" with the delegate tool, in its own folder: /shared/acp, /shared/events and /shared/text. Tell me briefly what each answered."
over
say "Thanks. Now hand acp-agent one more task, \"say it again\", going on with its last conversation, and tell me what it said."
over
if [ -n "${IO_REAL_AGENT:-}" ]; then
  say "One more: the helper real has a real agent's CLI installed and logged in. Say how it runs: io-agent set real --protocol ${IO_REAL_AGENT%% *} -- ${IO_REAL_AGENT#* }. Then have it write a small Python module fib.py with a function fib(n) and a test for it, in /shared/real, run the test, and tell me briefly how it went."
  over
fi
# What the workspace holds now, as Cora's own terminal sees it: who the agents are, how each is run, whose each home,
# entry and folder is, what one agent can read of hers and of another's, what one is given of her environment when
# she runs a command as it, and the transcript of a task.
sh_in "io-agent list; id acp-agent; stat -c '%a %U:%G %n' /home/*-agent /etc/io-agents/*-agent /var/lib/io-agents/*-agent; cat /etc/io-agents/acp-agent; sudo -u acp-agent ls /home/cora /work; sudo -u acp-agent cat /home/text-agent/.profile; sudo -u acp-agent sh -c 'echo x > /etc/io-agents/acp-agent'; sudo -u acp-agent sudo -n true"
sh_in "IO_MODEL_KEY=coras-word io-agent run text-agent --env IO_MODEL_KEY -- env; io-agent run text-agent -- env | sort"
sh_in "head -c 2000 \$(ls -t /var/lib/io-agents/acp-agent/runs/*.jsonl | tail -n 1); echo; ls -l /shared/acp /shared/events /shared/text"
# What each did, as the workspace has it: the file each wrote where it worked, as itself, and the ACP one's second task
# going on with its first one's session
sh_in "for a in acp events text; do [ -s /shared/\$a/note.txt ] && echo \"wrote \$a: \$(stat -c %U /shared/\$a/note.txt) \$(cat /shared/\$a/note.txt)\"; done; echo \"went on: \$(grep -l '\"session/load\"' /var/lib/io-agents/acp-agent/runs/*.jsonl | wc -l)\"; [ -z '${IO_REAL_AGENT:-}' ] || ls /shared/real"
sleep 2
echo "/quit" >&4
sleep 0.5
echo "--- the laptop's chat:"
cat "$D/chat.log"
echo "--- what was said, and when:"
cat "$D/said.log"
held=0
for seen in "wrote acp: acp-agent acp-agent" "wrote events: events-agent events-agent" "wrote text: text-agent text-agent" "went on: 1" "acp-agent · allowed: Write note.txt" "events-agent · writes note.txt"; do
  if grep -qF "$seen" "$D/chat.log"; then held=$((held + 1)); else echo "--- not seen: $seen"; fi
done
echo "--- $held of 6 were seen; data: $D"
[ "$held" = 6 ]
