# Aliases for managed Tier 1 CLIs. The only key here is the Gateway profile token.
set -eu
: "${IO_MODEL_URL:?Missing Gateway address}" "${IO_MODEL_KEY:?Missing Gateway token}"
export OPENAI_BASE_URL="$IO_MODEL_URL" OPENAI_API_KEY="$IO_MODEL_KEY"
export DEEPSEEK_BASE_URL="$IO_MODEL_URL" DEEPSEEK_API_KEY="$IO_MODEL_KEY"
# Preserve the exact argv, working directory, streams and process group of the assigned task.
exec /usr/bin/env -- "$@"
