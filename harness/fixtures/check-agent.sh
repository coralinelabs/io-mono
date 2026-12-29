# Called only by the offline worker tests.
set -eu
test "$DEEPSEEK_BASE_URL" = http://gateway.invalid/v1
test "$DEEPSEEK_API_KEY" = worker-token
if [ "$1" = "managed seat" ]; then
  test "$OPENAI_BASE_URL" = "$DEEPSEEK_BASE_URL"
  test "$OPENAI_API_KEY" = "$DEEPSEEK_API_KEY"
  test "$#" = 2
  test "$2" = '--literal=$HOME'
elif [ "$1" = "managed-v1-arg" ]; then
  test "$OPENAI_BASE_URL" = "$DEEPSEEK_BASE_URL"
  test "$OPENAI_API_KEY" = "$DEEPSEEK_API_KEY"
  test "$#" = 2
  test "$2" = 'FOO=bar'
else
  test "$1" = worker
  test -z "${OPENAI_API_KEY:-}${OPENAI_BASE_URL:-}"
fi
