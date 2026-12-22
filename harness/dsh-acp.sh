# io-protocol: acp
# Runs in the workspace's machine: the DeepSeek Harness in its ACP mode (`dsh --profile acp`), behind Io's ACP bridge.
# As the person's own agent (the user cora); or as the user `visits`, for the agent that goes to other boxes'
# conversations (its home is its own, and it may become nobody: everything here goes by $HOME). The same as any ACP agent
# would be (Claude Code, Codex, Gemini CLI): Io attaches its tool per session through ACP itself (the `host` tool for
# this box's own conversation, the `shared` tools for a visit), so no harness configuration is written. The harness
# is installed and verified in this user's own home (as dsh.sh does for the person's own agent).
# Inputs (from the door): SANDBOX_IP; optional IO_MODEL_URL, IO_MODEL_KEY (the model as a sandbox has it, and the word
# the gateway requires in its key's place: dsh reads them under names of its own, which are this recipe's to know).
set -eu
IO_OPT=${IO_OPT:+${IO_OPT%/}/}
IO_OPT=${IO_OPT:-/opt/io/}
IO_WORK=${IO_WORK:-/work}
# Only the read-only programs disk supplies the bootstrap. The installer prints one verified path.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset NODE_PATH NODE_OPTIONS
if [ "${1:-}" = --worker ]; then
  # A managed Tier 2 worker has only its own home and its Gateway profile. Never fall back to a
  # default endpoint or open an ACP listener on behalf of a task.
  : "${IO_MODEL_URL:?A worker needs a Gateway address}" "${IO_MODEL_KEY:?A worker needs a Gateway token}"
  unset IO_TOKEN IO_BOX IO_AGENT IO_DELEGATE_SOCK IO_DELEGATE_TOKEN IO_SUBSUB_MODEL IO_SUBSUB_MAX
  unset OPENAI_API_KEY OPENAI_BASE_URL INSTALL_ONLY
fi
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
# brings in the locked version, so restated: a new version is one whose entry to restate here.
# This recipe writes no words of Io's and nothing over what the agent keeps in its own files (~/.dsh/AGENTS.md).
mkdir -p "$HOME/.dsh"
model=$(DENO_DIR="$DCACHE" DENO_NO_UPDATE_CHECK=1 "${IO_OPT}deno" run --quiet --no-config --allow-net --allow-env=IO_MODEL_URL,IO_MODEL_KEY,IO_MODEL_NAME "${IO_OPT}agent.ts" model 2> /dev/null) || model=
said() { printf '%s\n' "$model" | sed -n "s/^$1 //p"; }
ID=$(said id) WINDOW=$(said window) OUTPUT=$(said output) HEADROOM=$(said headroom) INPUT=$(said input | sed 's/ /, /g')
if [ "${1:-}" = --worker ]; then
  # Some providers omit a manually entered model from /models. Never use the first model's
  # name, limits or capabilities when the graph explicitly selected a different one.
  if [ -n "${IO_MODEL_NAME:-}" ] && [ "$IO_MODEL_NAME" != "$ID" ]; then
    ID=$IO_MODEL_NAME WINDOW= OUTPUT= HEADROOM= INPUT=text
  fi
  # Trial relies on discovery. Graph ids may contain quotes and backslashes in addition
  # to the narrower alphabet of discovered ids. Escape them for both YAML strings below.
  ID=$(
    export LC_ALL=C
    case "$ID" in ''|*[![:graph:]]*) echo 'No valid model for this worker' >&2; exit 1;; esac
    [ "${#ID}" -le 200 ] || { echo 'Worker model id is too long' >&2; exit 1; }
    printf '%s\n' "$ID" | sed 's/\\/\\\\/g; s/"/\\"/g'
  )
fi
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
# Add the user's tools only after writing the configuration with system utilities.
export PATH="$runtime/node/bin:$runtime/node_modules/.bin:$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin" NPM_CONFIG_PREFIX="$HOME/.npm-global"
export DSH_PERMISSION_MODE=danger-full-access DSH_TELEMETRY_MODE=DISABLED
export DEEPSEEK_BASE_URL="${IO_MODEL_URL:-http://10.0.2.2}" DEEPSEEK_API_KEY="${IO_MODEL_KEY:-local}"
if [ "${1:-}" = --worker ]; then
  # agent.ts already speaks ACP over this task's stdin/stdout. Keep its working directory.
  unset IO_MODEL_URL IO_MODEL_KEY IO_MODEL_NAME IO_MODEL_ADDRESS
  exec "$node" --no-global-search-paths "$dsh" --profile acp
fi
cd "$IO_WORK" 2> /dev/null || cd "$HOME" # (the projects are the sandbox's own agent's: an account has its home)
exec "${IO_OPT}deno" run --quiet --no-config --no-lock --no-npm --no-remote --allow-net --allow-run --allow-env "${IO_OPT}acp.ts" --host "$SANDBOX_IP" --port 0 -- \
  "$node" --no-global-search-paths "$dsh" --profile acp
