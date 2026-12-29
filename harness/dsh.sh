# io-protocol: dsh
# The DeepSeek Harness (dsh), driven through its own API (src/box/dsh.ts).
# Runs in the workspace's machine as the person's own agent (the user cora, who administers it), everything in its
# own home: verifies the locked Node and DeepSeek Harness installation, then starts `dsh web` for Io. This file is data the door runs, not code Io ships; a harness brings its own recipe (README.md
# beside this one says what a recipe is given and what it owes).
# Inputs (from the door): IO_BOX, IO_TOKEN, IO_AGENT, SANDBOX_IP; optional IO_MODEL_URL, IO_MODEL_KEY, IO_NAME.
# The model's address is the one the sandbox has for it (the gateway's, http://10.0.2.2): the real address and its key
# stay outside, with the gateway. The key given here is the word the gateway requires in its place (made at each start
# of the door, for this network: the gateway asks the model only with it). dsh reads the two under names of its
# own (DEEPSEEK_BASE_URL, DEEPSEEK_API_KEY): they are this recipe's to know, and no other part of Io names them.
set -eu
IO_OPT=${IO_OPT:+${IO_OPT%/}/}
IO_OPT=${IO_OPT:-/opt/io/}
IO_WORK=${IO_WORK:-/work} IO_SHARED=${IO_SHARED:-/shared}
# Only the read-only programs disk supplies the bootstrap. The installer prints one verified path.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset NODE_PATH NODE_OPTIONS
DCACHE=/var/cache/io-deno
[ "${IO_BARE_METAL:-}" != 1 ] || DCACHE="$HOME/.cache/io-deno"
runtime=$(env -i PATH="$PATH" HOME="$HOME" DENO_DIR="$DCACHE" DENO_NO_UPDATE_CHECK=1 "${IO_OPT}deno" run \
  --quiet --no-code-cache --no-config --no-npm --no-lock --no-remote --allow-read --allow-write="$HOME" --allow-run \
  "${IO_OPT}harness-setup.ts" "$HOME" "$IO_OPT")
node="$runtime/node/bin/node"
dsh="$runtime/node_modules/@deepseek-ai/dsh/lib/bin.js"
if [ "${INSTALL_ONLY:-0}" = 1 ]; then
  "$node" --version
  "$node" --no-global-search-paths "$dsh" --version
  exit 0
fi
mkdir -p "$HOME/.dsh" "$HOME/.agents"
# The model the address serves, as Io's runner reads it there (SPEC §13): a line for each of what it found (its id, the
# window it is served with, what one answer may take, the headroom to keep, what it takes in). The runner runs on the
# runtime's cache that root fills, never on one in this user's home.
model=$(DENO_DIR="$DCACHE" DENO_NO_UPDATE_CHECK=1 "${IO_OPT}deno" run --quiet --no-config --allow-net --allow-env=IO_MODEL_URL,IO_MODEL_KEY,IO_MODEL_NAME "${IO_OPT}agent.ts" model 2> /dev/null) || model=
said() { printf '%s\n' "$model" | sed -n "s/^$1 //p"; }
ID=$(said id) WINDOW=$(said window) OUTPUT=$(said output) HEADROOM=$(said headroom) INPUT=$(said input | sed 's/ /, /g')
RATIO=$(said compact_ratio) SUMMARY=$(said summary_max)
# dsh's model is that one, by its id, sized by its window: what one answer may take, and the same for a model the entry
# does not list (a session made before asks for the id it was made with); new sessions ask for it, and the
# conversation is made shorter in time, with that headroom. The entry is stated without the two kinds of change dsh
# would tell in the conversation (toolUpdate, systemPromptUpdate): with them, a tool added after a session began (a
# new tool of Io's, after an update) is told in a block that a model's server need not know, and one that does not
# refuses that session's every request after; without them the model is asked with its whole system prompt first and
# every tool. Where the address says nothing of its model, the entry is the one dsh brings in the locked version,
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
    auto: true
    thresholdRatio: $RATIO
    headroomTokens: $HEADROOM
    maxTokens: $SUMMARY}"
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
        args: [run, --quiet, --no-config, --no-lock, --no-npm, --no-remote, \"--allow-net=unix:/run/io-desktop/desktop.sock\", --allow-read=/run/io-desktop/desktop.sock, --allow-write=/run/io-desktop/desktop.sock, ${IO_OPT}desktop.ts]
        toolCallTimeoutMs: 120000
        env: { HOME: $HOME }"
[ "${IO_BARE_METAL:-}" != 1 ] || COMPUTER_MCP=
cat > "$HOME/.dsh/cordis.patch.yml" << YML
- insert:
    - id: mcp-io
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: io
        transport: stdio
        command: ${IO_OPT}deno
        args: [run, --quiet, --no-config, --no-lock, --no-npm, --no-remote, "--allow-net=unix:$HOST_SOCK", --allow-read=$HOST_SOCK, --allow-write=$HOST_SOCK, --allow-env, ${IO_OPT}mcp.ts]
        toolCallTimeoutMs: 960000
        env: { IO_BOX: "$IO_BOX", IO_TOKEN: "$IO_TOKEN", IO_AGENT: "$IO_AGENT", HOME: $HOME }
${COMPUTER_MCP:+$COMPUTER_MCP
}- id: session-title-llm
  disabled: true
- id: plugin-manager
  disabled: true
- id: tool-plugin-manager
  disabled: true
- id: user-questions
  disabled: true
$MODELS
YML
# The Web client owns dsh's questions. Io uses its own ask tool. Disabling the user-questions
# service also makes exit_plan_mode return immediately if called despite the plan guidance.
# Each Web preset owns its plugins. Restate the locked declarations with Io's plan and
# compaction policies, omitting the native question tool and installers outside the lock.
for preset in "$runtime"/node_modules/@deepseek-ai/dsh-web-app/presets/*.patch.yml; do
  [ -f "$preset" ] || { echo "missing harness presets" >&2; exit 1; }
  grep -Eq '^ *- id: (plan-mode|tool-(ask-user|plugin-manager|plugin-market)) *$' "$preset" || [ -n "$HEADROOM" ] || continue
  # (a preset's file is one list of declarations to insert; any other shape is one this recipe does not know)
  if grep -v '^ \|^#\|^$' "$preset" | grep -qv '^- insert: *$'; then
    echo "unexpected format for the locked harness preset $(basename "$preset")" >&2
    exit 1
  fi
  awk -v headroom="$HEADROOM" -v ratio="$RATIO" -v summary="$SUMMARY" '
    { match($0, /^ */); n = RLENGTH }
    /^- insert: *$/ { next }
    skip && (n > indent || $0 ~ /^ *$/) { next }
    { skip = 0 }
    /^ *- id: tool-(ask-user|plugin-manager|plugin-market) *$/ { indent = n; skip = 1; next }
    # Replace the config of a matched plugin, whether or not one was already present.
    replace && n == replace && /^ *config:/ { indent = n; skip = 1; replace = 0; next }
    { replace = 0; sub(/^    /, ""); print }
    /^ *name: .@deepseek-ai\/dsh-plan-mode. *$/ {
      replace = n; pad = substr($0, 1, n - 4)
      print pad "config:"
      print pad "  section: |"
      print pad "    Plan mode is read-only. Explore with non-mutating checks. Do not edit files, change settings or implement anything."
      print pad "    Present the complete plan in chat with assumptions, steps and tests. Use mcp__io__ask for feedback or approval."
      print pad "    Never call exit_plan_mode or ask_user_question. They cannot reach the user here."
      print pad "    Approval alone leaves plan mode active. Ask the user to send /plan off and then request implementation."
    }
    headroom != "" && /^ *name: .@deepseek-ai\/dsh-compaction-basic. *$/ {
      replace = n; pad = substr($0, 1, n - 4)
      print pad "config:"
      print pad "  auto: true"
      print pad "  thresholdRatio: " ratio
      print pad "  headroomTokens: " headroom
      print pad "  maxTokens: " summary
    }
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
cat > "$HOME/.agents/AGENTS.md" << MD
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
# Add the user's tools only after writing the configuration with system utilities.
export PATH="$runtime/node/bin:$runtime/node_modules/.bin:$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin" NPM_CONFIG_PREFIX="$HOME/.npm-global"
export DSH_PERMISSION_MODE=danger-full-access DSH_TELEMETRY_MODE=DISABLED
export DEEPSEEK_BASE_URL="${IO_MODEL_URL:-http://10.0.2.2}" DEEPSEEK_API_KEY="${IO_MODEL_KEY:-local}"
cd "$IO_WORK"
# Let the OS assign a free port even when workspaces share loopback. The door reads the bound URL from dsh.
exec "$node" --no-global-search-paths "$dsh" web --no-open --host "$SANDBOX_IP" --port 0
