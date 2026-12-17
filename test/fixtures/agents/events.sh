#!/bin/sh
# A stand-in for an adapter that speaks Io's events, for the tests and the demo (SPEC §13): on a task it prints what an
# adapter of an agent's would (the session to go on with, its steps and how each ended, a line that is no event, an
# event of a kind Io does not know, its answer as its last line, with no line break after it), and writes a file where
# it works. The task's first word: hang (a step, then it waits), linger (it leaves a program running in a session of
# its own, and waits), flood (lines without end, none an event), fail (it says it failed).
set -u
case "$IO_TASK" in
hang*) echo '{"step":"s1","text":"waits for something"}'; exec sleep 600 ;;
linger*) setsid sleep 600 < /dev/null > /dev/null 2>&1 & echo '{"step":"s1","text":"lingers"}'; exec sleep 600 ;;
flood*) exec yes 'a line that is no event' ;;
esac
echo "a word of its own, apart" >&2
echo '{"session":"ev-'"$$"'"}'
[ -z "${IO_SESSION:-}" ] || printf '{"step":"s0","text":"goes on with %s"}\n{"ended":"s0","how":"done"}\n' "$IO_SESSION"
printf '{"step":"s1","text":"writes note.txt","path":"%s/note.txt"}\n' "$PWD"
id -un > note.txt
echo 'compiling: a line that is no event'
echo '{"ended":"s1","how":"done"}'
echo '{"progress":50}'
echo '{"step":"s2","text":"tries the tests"}'
echo '{"ended":"s2","how":"failed","note":"exit 1"}'
case "$IO_TASK" in fail*) echo '{"failed":"the tests did not pass"}' ;; esac
printf '{"answer":"I am %s, on: %s"}' "$(id -un)" "$IO_TASK"
