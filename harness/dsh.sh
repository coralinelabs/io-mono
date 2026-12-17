# io-protocol: dsh
# The DeepSeek Harness (dsh), driven through its own API (src/box/dsh.ts).
# Runs in the workspace's machine as the person's own agent (the user cora, who administers it), everything in its
# own home: installs Node and the DeepSeek Harness once (unchanged, from npm), then starts `dsh web` for Io. This file is data the door runs, not code Io ships; a harness brings its own recipe (README.md
# beside this one says what a recipe is given and what it owes).
# Inputs (from the door): IO_BOX, IO_TOKEN, IO_AGENT, SANDBOX_IP; optional IO_MODEL_URL, IO_MODEL_KEY, IO_NAME.
# The model's address is the one the sandbox has for it (the gateway's, http://10.0.2.2): the real address and its key
# stay outside, with the gateway. The key given here is the word the gateway requires in its place (made at each start
# of the door, for this network: the gateway asks the model only with it). dsh reads the two under names of its
# own (DEEPSEEK_BASE_URL, DEEPSEEK_API_KEY): they are this recipe's to know, and no other part of Io names them.
set -eu
NODE=v24.22.3 DSH=0.2.2-rc.3
IO_OPT=${IO_OPT:+${IO_OPT%/}/}
IO_OPT=${IO_OPT:-/opt/io/}
IO_WORK=${IO_WORK:-/work} IO_SHARED=${IO_SHARED:-/shared}
export PATH=$HOME/node/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin NPM_CONFIG_PREFIX=$HOME/.npm-global
if [ ! -s "$HOME/node/bin/node" ] || [ ! -x "$HOME/node/bin/node" ] || [ ! -s "$HOME/node/bin/npm" ] ||
  ! "$HOME/node/bin/node" --version > /dev/null 2>&1 ||
  { [ -d "$HOME/node/lib/node_modules/npm" ] && [ ! -s "$HOME/node/lib/node_modules/npm/bin/npm-cli.js" ]; }; then
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64|Linux:amd64) NOS=linux NARCH=x64 NSHA=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb ;;
    Linux:aarch64|Linux:arm64) NOS=linux NARCH=arm64 NSHA=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c ;;
    Darwin:arm64|Darwin:aarch64) NOS=darwin NARCH=arm64 NSHA=1d64136c8a43d648d1b3bad10797a4c995b1ca032d2bde8799de43b37f058fe5 ;;
    Darwin:x86_64) NOS=darwin NARCH=x64 NSHA=4daeec962855c1a6e66cda398a25037319dc1bbd4a0939188b3547afbbfb6490 ;;
    *) echo "unsupported platform for node: $(uname -s)/$(uname -m)" >&2; exit 1 ;;
  esac
  echo "installing node $NODE ($NOS-$NARCH)"
  ntmp="$HOME/node-$NODE-$NOS-$NARCH.tar.xz"
  rm -rf "$ntmp" "$HOME/node-$NODE-$NOS-$NARCH" "$HOME/node.tmp"
  curl -fsSL -o "$ntmp" "https://nodejs.org/dist/$NODE/node-$NODE-$NOS-$NARCH.tar.xz"
  if command -v sha256sum > /dev/null; then echo "$NSHA  $ntmp" | sha256sum -c - > /dev/null
  else echo "$NSHA  $ntmp" | shasum -a 256 -c - > /dev/null; fi
  tar -xJf "$ntmp" --no-same-owner -C $HOME
  rm -f "$ntmp"
  sync 2> /dev/null || true
  rm -rf "$HOME/node"
  mv "$HOME/node-$NODE-$NOS-$NARCH" "$HOME/node"
  sync 2> /dev/null || true
fi
dsh_bin=$(command -v dsh 2> /dev/null || true)
if [ -z "$dsh_bin" ] || [ ! -s "$dsh_bin" ]; then
  echo "installing @deepseek-ai/dsh@$DSH"
  # Remove any partial package tree left if the VM was restarted mid-install (e.g. systemd autostart handoff),
  # otherwise npm sees package.json already at $DSH and exits 0 without linking bin/dsh.
  rm -rf "$HOME/.npm-global/bin/dsh" "$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh" "$HOME/.npm-global/lib/node_modules/@deepseek-ai"/.dsh-*
  if ! npm install -g --no-fund --no-audit "@deepseek-ai/dsh@$DSH" > "$HOME/dsh-install.log" 2>&1 || [ ! -s "$HOME/.npm-global/bin/dsh" ]; then
    rm -rf "$HOME/.npm-global/bin/dsh" "$HOME/.npm-global/lib/node_modules/@deepseek-ai" "$HOME/.npm/_cacache"
    npm install -g --force --no-fund --no-audit "@deepseek-ai/dsh@$DSH" > "$HOME/dsh-install.log" 2>&1 || { tail -n 10 "$HOME/dsh-install.log" >&2 || true; exit 1; }
  fi
  [ -s "$HOME/.npm-global/bin/dsh" ] || { echo "dsh binary missing after npm install (node=$(node -v 2>&1 || true) npm=$(npm -v 2>&1 || true))" >&2; tail -n 10 "$HOME/dsh-install.log" >&2 || true; exit 1; }
  sync 2> /dev/null || true
fi
[ "${INSTALL_ONLY:-0}" = 1 ] && { echo "installed: node $(node --version), dsh $(dsh --version 2>/dev/null | head -n 1)"; exit 0; }
mkdir -p $HOME/.dsh $HOME/.agents
# The model the address serves, as Io's runner reads it there (SPEC §13): a line for each of what it found (its id, the
# window it is served with, what one answer may take, the headroom to keep, what it takes in). The runner runs on the
# runtime's cache that root fills, never on one in this user's home.
DCACHE=/var/cache/io-deno
[ "${IO_BARE_METAL:-}" != 1 ] || DCACHE="$HOME/.cache/io-deno"
model=$(DENO_DIR="$DCACHE" DENO_NO_UPDATE_CHECK=1 "${IO_OPT}deno" run --quiet --no-config --allow-net --allow-env=IO_MODEL_URL,IO_MODEL_KEY,IO_MODEL_NAME "${IO_OPT}agent.ts" model 2> /dev/null) || model=
said() { printf '%s\n' "$model" | sed -n "s/^$1 //p"; }
ID=$(said id) WINDOW=$(said window) OUTPUT=$(said output) HEADROOM=$(said headroom) INPUT=$(said input | sed 's/ /, /g')
# dsh's model is that one, by its id, sized by its window: what one answer may take, and the same for a model the entry
# does not list (a session made before asks for the id it was made with); new sessions ask for it, and the
# conversation is made shorter in time, with that headroom. The entry is stated without the two kinds of change dsh
# would tell in the conversation (toolUpdate, systemPromptUpdate): with them, a tool added after a session began (a
# new tool of Io's, after an update) is told in a block that a model's server need not know, and one that does not
# refuses that session's every request after; without them the model is asked with its whole system prompt first and
# every tool. Where the address says nothing of its model, the entry is the one dsh brings in the version above (DSH),
# so restated: a new version is one whose entry to restate here.
if [ -n "$ID" ]; then
  MODELS="- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:${WINDOW:+
    defaultContextWindow: $WINDOW
    maxTokens: $OUTPUT}
    models:
      - { id: \"$ID\", name: \"$ID\"${WINDOW:+, contextWindow: $WINDOW, maxTokens: $OUTPUT}, inputModalities: [$INPUT] }
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: deepseek-official
    model: \"$ID\"${HEADROOM:+
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    headroomTokens: $HEADROOM}"
else
  MODELS="- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    models:
      - { id: deepseek-flash, name: DeepSeek-V4.1-Flash, contextWindow: 1048576, inputModalities: [text, image] }
      - { id: deepseek-v4-pro, name: DeepSeek-V4-Pro, contextWindow: 1048576 }"
fi
# Io's door as an MCP tool; dsh strips *TOKEN* variables from stdio servers, so they are given explicitly
HOST_SOCK=${IO_BOX:-/run/io/host.sock}
COMPUTER_MCP="    - id: mcp-computer
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: computer
        transport: stdio
        command: ${IO_OPT}deno
        args: [run, --quiet, \"--allow-net=unix:/run/io-desktop/desktop.sock\", --allow-read=/run/io-desktop/desktop.sock, --allow-write=/run/io-desktop/desktop.sock, ${IO_OPT}desktop.ts]
        toolCallTimeoutMs: 120000
        env: { HOME: $HOME }"
[ "${IO_BARE_METAL:-}" != 1 ] || COMPUTER_MCP=
cat > $HOME/.dsh/cordis.patch.yml << YML
- insert:
    - id: mcp-io
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: io
        transport: stdio
        command: ${IO_OPT}deno
        args: [run, --quiet, "--allow-net=unix:$HOST_SOCK", --allow-read=$HOST_SOCK, --allow-write=$HOST_SOCK, --allow-env, ${IO_OPT}mcp.ts]
        toolCallTimeoutMs: 960000
        env: { IO_BOX: "$IO_BOX", IO_TOKEN: "$IO_TOKEN", IO_AGENT: "$IO_AGENT", HOME: $HOME }
${COMPUTER_MCP:+$COMPUTER_MCP
}- id: session-log-deepseek
  disabled: true
$MODELS
YML
# dsh's own question tool is switched off: asked through it, a question waits for an answer in a page of dsh's own,
# which nobody is shown. Io's ask is the one that reaches the person. In dsh web a tool is a row of an agent preset,
# and a preset is changed by stating its whole declaration again (dsh's upgrade guides say so). So each preset of
# the dsh that is installed is stated again here, at every start, as it is but for that one row: nothing of dsh is
# changed, and a later dsh brings its own presets. And each preset compacts its agents' conversations by a row of its
# own (`compaction-basic`, with dsh's sizes, which are for a window of a million: its headroom of 65,536 is more than
# a window of 32,768 holds), so where the address told the model's window, that row is given the headroom for it.
find "$(npm root -g)/@deepseek-ai" -path '*/dsh-web-app/presets/*.patch.yml' 2> /dev/null | sort | while read -r preset; do
  grep -q '^ *- id: tool-ask-user *$' "$preset" || [ -n "$HEADROOM" ] || continue
  # (a preset's file is one list of declarations to insert; any other shape is one this recipe does not know)
  if grep -v '^ \|^#\|^$' "$preset" | grep -qv '^- insert: *$'; then
    echo "dsh's own question tool stays on in $(basename "$preset"), and its compaction keeps dsh's sizes: the file is not the list of declarations this recipe knows"
    continue
  fi
  awk -v headroom="$HEADROOM" '
    { match($0, /^ */); n = RLENGTH }
    /^- insert: *$/ { next }
    skip && (n > indent || $0 ~ /^ *$/) { next }
    { skip = 0 }
    /^ *- id: tool-ask-user *$/ { indent = n; skip = 1; next }
    { sub(/^    /, "") }
    pending {
      pending = 0
      if ($0 ~ ("^" pad "config: *$")) { print; print pad "  headroomTokens: " headroom; next }
      print pad "config:"; print pad "  headroomTokens: " headroom
    }
    headroom != "" && /^ *name: .@deepseek-ai\/dsh-compaction-basic. *$/ { match($0, /^ */); pad = substr($0, 1, RLENGTH); pending = 1 }
    { print }
    END { if (pending) { print pad "config:"; print pad "  headroomTokens: " headroom } }
  ' "$preset" >> "$HOME/.dsh/cordis.patch.yml"
done
# Who it is in Io, and what it remembers: dsh reads two files of the user's own into every new session, the
# harness's own (~/.dsh/AGENTS.md), then the one shared by agents (~/.agents/AGENTS.md). The second is Io's words,
# written anew here at every start. The first is the agent's memory, which nothing here writes once it is there: what
# the agent keeps in it stays through a stop, a restart and a new version of Io (SPEC §13).
memory=$HOME/.dsh/AGENTS.md
# (Io's words were once that file itself, written over at every start with what the agent had put after them. Found
# there, by their heading and their last line, they are taken out, once, and what followed is where the memory begins.)
last='- Keep your messages short and plain. Your steps show beside them, so you need not narrate what you do.'
if [ -f "$memory" ] && [ "$(head -n 1 "$memory")" = "# You, in Io" ] && grep -qxF -- "$last" "$memory"; then
  awk -v last="$last" 'kept { print } !kept && $0 == last { kept = 1 }' "$memory" | sed '/./,$!d' > "$memory.new"
  if [ -s "$memory.new" ]; then mv "$memory.new" "$memory"; else rm -f "$memory.new" "$memory"; fi
fi
[ -e "$memory" ] || printf '%s\n' '# What you remember' '' '(Yours alone: Io never writes here.)' > "$memory"
cat > $HOME/.agents/AGENTS.md << MD
# You, in Io

Your name is ${IO_NAME:-Cora}. You are the person's agent in Io: they talk to you, and you run everything else for them,
helpers included.

- Your workspace is a Linux machine of your own on their computer, walled off from it, which you administer (sudo
  asks no password). Their projects are in /work, a folder each; files they attach arrive in /work/uploads. They download
  files or folders (.zip) in Io's Files panel (don't run an HTTP server: unreachable).
- /shared is the one folder you share with agents that are not you: a guest's agent invited here, your own agent
  visiting other conversations, and the helpers you set up. They see nothing else of yours: put there what one of
  them is to have, and look there for what they leave you.
- A helper (Claude Code, Codex, Gemini: any agent CLI) is a user of its own, without your home, /work or model:
  \`io-agent add NAME\`; install its CLI and log it in to its provider as it, with \`io-agent run NAME [--env VAR] --
  <command>\` (a key: run_with_secret, then --env or its input); then \`io-agent set NAME --protocol acp|events|text
  -- <command>\` (\`io-agent\` says which). Hand it a task with the delegate tool, in a folder of /shared: you get
  back its answer, the files it changed and its transcript.
- The desktop tool is your workspace's own screen, for the web (its browser is signed out at first). The person can
  watch it and take it over, to sign in say. Its user sees /shared and not /work: put there what it is to open, or
  serve it on 127.0.0.1 (python3 -m http.server). Stop before paying or sending anything in their name, and ask.
- The browser tool is their own browser, signed in as them, which they lend from a browser with Io's extension: your
  first call raises a card there. If none has it yet, the extension's page on the service's site says how: tell them.
  You cannot add it for them, and do not look for it on their computer.
- Their computer is outside your workspace: reach its files, printers, apps or GPUs only with the host tool.
- Never ask for a password, a token or a key in the chat, and never read one from it: ask for it with ask_secret, bound
  to a service's host (for git or an API) or for one command's environment (run_with_secret); secrets lists what is kept.
- Your memory is the file $memory: it is yours, and Io never writes it. Keep there what they ask you to remember and
  what you learn of how they like things done. It is read into every session of yours and kept through restarts and
  updates; keep it short (one much longer is left out). This file, $HOME/.agents/AGENTS.md, is Io's and is written anew at every start.
MD
# (on a trial model, which the service the box was set up with lends it, with its tokens a day and who lends it:
# IO_MODEL_TRIAL and IO_MODEL_TRIAL_BY, from the door, SPEC §18. Io's words then say so, and what the agent's first job
# is while it is on it.)
if [ -n "${IO_MODEL_TRIAL:-}" ]; then
  # (who lends it, as the door names it, IO_MODEL_TRIAL_BY: written as a person writes a name, Example Labs' and the lab's)
  LENDER=${IO_MODEL_TRIAL_BY:-the service you were set up with}
  case $LENDER in *s | *S) LENDERS="$LENDER'" ;; *) LENDERS="$LENDER's" ;; esac
  [ -n "${IO_MODEL_TRIAL_BY:-}" ] || LENDERS="that service's"
  cat >> $HOME/.agents/AGENTS.md << MD
- Your model is a trial that $LENDER lends you: $IO_MODEL_TRIAL tokens a day.
  What you ask is read by $LENDERS model computer: say so if asked.
  While on it, your first job is to help the person connect a model of their own: mention it briefly once at the start
  of a chat, then help normally and only bring it up again when natural. You connect it with
  set_model (if it wants a key, call ask_secret with no host—never in this chat); switch models in Preferences.
MD
fi
# (on a model of the person's own, which one: they chose it, and ask about it)
if [ -z "${IO_MODEL_TRIAL:-}" ] && [ -n "${IO_MODEL_NAME:-$ID}" ]; then
  cat >> $HOME/.agents/AGENTS.md << MD
- Your model is ${IO_MODEL_NAME:-$ID}${IO_MODEL_ADDRESS:+ at $IO_MODEL_ADDRESS}, the one the person chose: change it in
  Preferences or with set_model. Its key stays outside your workspace.
MD
fi
printf '%s\n' '- Reply in the language the person writes in.' "$last" >> $HOME/.agents/AGENTS.md
export DSH_PERMISSION_MODE=danger-full-access DSH_TELEMETRY_MODE=DISABLED
export DEEPSEEK_BASE_URL="${IO_MODEL_URL:-http://10.0.2.2}" DEEPSEEK_API_KEY="${IO_MODEL_KEY:-local}"
cd "$IO_WORK"
# (any port: the sandbox's loopback is its own, and the door takes the address from the line dsh prints)
exec dsh web --no-open --host "$SANDBOX_IP" --port 3080
