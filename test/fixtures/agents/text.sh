#!/bin/sh
# A stand-in for any program at all, for the tests and the demo (SPEC §13): it reads its task on its input, writes a
# file where it works, and prints its answer. The task's first word: hang (it waits), flood (it prints without end),
# fail (it ends with exit 4, saying why apart).
case "$IO_TASK" in
hang*) exec sleep 600 ;;
flood*) exec yes y ;;
esac
read -r task || true
id -un > note.txt
echo "I am $(id -un). I read: $task"
[ "$task" = "$IO_TASK" ] && echo "(and IO_TASK says the same)"
case "$IO_TASK" in fail*) echo "it did not work" >&2; exit 4 ;; esac
