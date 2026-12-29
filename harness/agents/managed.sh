# Aliases for managed Tier 1 CLIs. The only key here is the Gateway profile token.
set -eu
: "${IO_MODEL_URL:?Missing Gateway address}" "${IO_MODEL_KEY:?Missing Gateway token}"
base=${IO_MODEL_URL%/}
case "$base" in
  */v[0-9]|*/v[0-9][0-9]|*/v[0-9]/*|*/v[0-9][0-9]/*) ;;
  *) base="$base/v1" ;;
esac
export OPENAI_BASE_URL="$base" OPENAI_API_KEY="$IO_MODEL_KEY"
export DEEPSEEK_BASE_URL="$base" DEEPSEEK_API_KEY="$IO_MODEL_KEY"
# Preserve the exact argv (including leading NAME=value tokens), working directory, streams and process group.
exec "$@"
