# io-protocol: acp
# Runs in the workspace's machine: the DeepSeek Harness in its ACP mode (`dsh --profile acp`), behind Io's ACP bridge.
# As the person's own agent (the user cora); or as the user `visits`, for the agent that goes to other boxes'
# conversations (its home is its own, and it may become nobody: everything here goes by $HOME). The same as any ACP agent
# would be (Claude Code, Codex, Gemini CLI): Io attaches its tool per session through ACP itself (the `host` tool for
# this box's own conversation, the `shared` tools for a visit), so no harness configuration is written. The harness
# is installed into this user's own home when it is not there (as dsh.sh does for the person's own agent).
# Inputs (from the door): SANDBOX_IP; optional IO_MODEL_URL, IO_MODEL_KEY (the model as a sandbox has it, and the word
# the gateway requires in its key's place: dsh reads them under names of its own, which are this recipe's to know).
set -eu
IO_OPT=${IO_OPT:+${IO_OPT%/}/}
IO_OPT=${IO_OPT:-/opt/io/}
IO_WORK=${IO_WORK:-/work}
export PATH="$HOME/node/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" NPM_CONFIG_PREFIX="$HOME/.npm-global"
NODE=v24.22.3 DSH=0.2.2-rc.3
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
  rm -rf "$ntmp" "$HOME/node-$NODE-$NOS-$NARCH"
  curl -fsSL -o "$ntmp" "https://nodejs.org/dist/$NODE/node-$NODE-$NOS-$NARCH.tar.xz"
  if command -v sha256sum > /dev/null; then echo "$NSHA  $ntmp" | sha256sum -c - > /dev/null
  else echo "$NSHA  $ntmp" | shasum -a 256 -c - > /dev/null; fi
  tar -xJf "$ntmp" --no-same-owner -C "$HOME"
  rm -f "$ntmp"
  sync 2> /dev/null || true
  rm -rf "$HOME/node"
  mv "$HOME/node-$NODE-$NOS-$NARCH" "$HOME/node"
  sync 2> /dev/null || true
fi
dsh_bin=$(command -v dsh 2> /dev/null || true)
if [ -z "$dsh_bin" ] || [ ! -s "$dsh_bin" ]; then
  echo "installing @deepseek-ai/dsh@$DSH"
  rm -rf "$HOME/.npm-global/bin/dsh" "$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh" "$HOME/.npm-global/lib/node_modules/@deepseek-ai"/.dsh-*
  if ! npm install -g --no-fund --no-audit "@deepseek-ai/dsh@$DSH" > "$HOME/dsh-install.log" 2>&1 || [ ! -s "$HOME/.npm-global/bin/dsh" ]; then
    rm -rf "$HOME/.npm-global/bin/dsh" "$HOME/.npm-global/lib/node_modules/@deepseek-ai" "$HOME/.npm/_cacache"
    npm install -g --force --no-fund --no-audit "@deepseek-ai/dsh@$DSH" > "$HOME/dsh-install.log" 2>&1 || { tail -n 10 "$HOME/dsh-install.log" >&2 || true; exit 1; }
  fi
  [ -s "$HOME/.npm-global/bin/dsh" ] || { echo "dsh binary missing after npm install (node=$(node -v 2>&1 || true) npm=$(npm -v 2>&1 || true))" >&2; tail -n 10 "$HOME/dsh-install.log" >&2 || true; exit 1; }
  sync 2> /dev/null || true
fi
# The dsh-web recipe's configuration is not needed here. A few rows are. dsh's own question tool stays off (asked
# through it, a question waits for an answer nobody is shown; the person's own agent asks through Io's ask). This
# profile of dsh brings none today (0.2.2-rc.3); where a later dsh gives it one, it is a row of its own, which dsh's
# configuration switches off by its id (a row that is not there is passed over). The log of each session, which dsh
# would add to what it sends the model, is switched off the same way, as in dsh.sh. And the model, as in dsh.sh (SPEC
# §13): the one the address serves, as Io's runner reads it there (on the runtime's cache that root fills, never on one
# in this user's home), by its id and sized by the window it is served with (what one answer may take, also for an id
# the entry does not list; the conversation is made shorter in time); stated without the two kinds of change dsh would
# tell in the conversation (toolUpdate, systemPromptUpdate), which a server that does not know the block it tells them
# in refuses at that session's every request after. New sessions ask for that model by the row dsh's ACP side makes
# its sessions with (`acp`: it reads no other default, and would ask for a model of DeepSeek's by name, which a server
# that holds its model to its name refuses). Where the address says nothing of its model, the entry is the one dsh
# brings in the version above (DSH), so restated: a new version is one whose entry to restate here.
# This recipe writes no words of Io's and nothing over what the agent keeps in its own files (~/.dsh/AGENTS.md).
mkdir -p "$HOME/.dsh"
DCACHE=/var/cache/io-deno
[ "${IO_BARE_METAL:-}" != 1 ] || DCACHE="$HOME/.cache/io-deno"
model=$(DENO_DIR="$DCACHE" DENO_NO_UPDATE_CHECK=1 "${IO_OPT}deno" run --quiet --no-config --allow-net --allow-env=IO_MODEL_URL,IO_MODEL_KEY,IO_MODEL_NAME "${IO_OPT}agent.ts" model 2> /dev/null) || model=
said() { printf '%s\n' "$model" | sed -n "s/^$1 //p"; }
ID=$(said id) WINDOW=$(said window) OUTPUT=$(said output) HEADROOM=$(said headroom) INPUT=$(said input | sed 's/ /, /g')
if [ -n "$ID" ]; then
  MODELS="- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:${WINDOW:+
    defaultContextWindow: $WINDOW
    maxTokens: $OUTPUT}
    models:
      - { id: \"$ID\", name: \"$ID\"${WINDOW:+, contextWindow: $WINDOW, maxTokens: $OUTPUT}, inputModalities: [$INPUT] }
- id: acp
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
printf '%s\n' '- id: tool-ask-user' '  disabled: true' '- id: session-log-deepseek' '  disabled: true' "$MODELS" > "$HOME/.dsh/cordis.patch.yml"
export DSH_PERMISSION_MODE=danger-full-access DSH_TELEMETRY_MODE=DISABLED
export DEEPSEEK_BASE_URL="${IO_MODEL_URL:-http://10.0.2.2}" DEEPSEEK_API_KEY="${IO_MODEL_KEY:-local}"
cd "$IO_WORK" 2> /dev/null || cd "$HOME" # (the projects are the sandbox's own agent's: an account has its home)
exec "${IO_OPT}deno" run --quiet --allow-net --allow-run --allow-env "${IO_OPT}acp.ts" --host "$SANDBOX_IP" --port 0 -- \
  dsh --profile acp
