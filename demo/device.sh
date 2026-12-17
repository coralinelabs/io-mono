# A terminal device of a box, as the demos let one in (SPEC §10); sourced by them, never run. It needs DENO, RELAY,
# BOX (the box's id: box_of, below), the demo's own wait_for and its list of what it started (KIDS).
#   box_of DIR          the id of the box demo/box.sh started in DIR
#   join DIR NAME LET   the device in the folder DIR, called NAME, makes its key and its enrollment note (`io join`);
#                       LET, a command given the note's file, lets it in (at_computer, below: while the box has no
#                       device; else a device that is in, by_chat); then the same key joins
#   note DIR NAME       the first half: the note, in DIR.note (the demo's alone, and never on a command line: it holds
#                       the pairing's first key). Without a terminal `io join` does not wait to be told that its note
#                       was let in: its run is ended once the note is out, and is gone before the next takes the same
#                       key up, so that the device never calls from two programs at once
#   joined DIR NAME     the second: the key kept in DIR joins, saying so in DIR.join (without the note)
#   at_computer FILE    the note let in at the computer, as the first device of the box in D (demo/box.sh pair)
#   by_chat FILE        the note let in by a device that is in: /pair, typed into its chat (fd 4, its screen in
#                       D/chat.log), which says when the new device is in the list (half a minute at most)
# (`device` takes the place of the shell around it: it is only ever run in the background or in a pipe, so that the
# number noted for it is the program's own)
box_of() { grep -o '"box": *"[^"]*"' "$1/m/door/pin.json" | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/'; } # (the door's pin: no secret in it)
device() {
  exec "$DENO" run --quiet --allow-read="$1" --allow-write="$1" \
    --allow-net="$(echo "$RELAY" | sed -E 's#^[a-z]+://([^/]+).*#\1#; /:[0-9]+$/!s/$/:443/')" \
    --allow-env=HOME,HTTP_PROXY,HTTPS_PROXY,ALL_PROXY,http_proxy,https_proxy,all_proxy --allow-sys=hostname src/main.ts join \
    --relay "$RELAY" --box "$BOX" --home "$1" --name "$2"
}
note() {
  rm -f "$1.note" "$1.out"
  device "$1" "$2" > "$1.out" 2>&1 < /dev/null &
  local made=$!
  KIDS="$KIDS $made"
  wait_for "$1.out" "^io-let5\." 600
  kill "$made" 2> /dev/null
  wait "$made" 2> /dev/null
  (umask 077 && grep -m 1 "^io-let5\." "$1.out" > "$1.note")
  rm -f "$1.out"
}
joined() {
  device "$1" "$2" < /dev/null 2>&1 | sed '/^io-let5\./d' > "$1.join"
  grep -q "^Joined box" "$1.join"
}
join() {
  note "$1" "$2"
  "$3" "$1.note" || { echo "$2 was not let in"; exit 1; }
  rm -f "$1.note"
  joined "$1" "$2" || { echo "$2 did not join:"; cat "$1.join"; exit 1; }
}
at_computer() { demo/box.sh pair "$D" < "$1" > "$D/pair.log" 2>&1 || { cat "$D/pair.log"; return 1; }; }
by_chat() {
  local had
  had=$(grep -c "added the device" "$D/chat.log")
  echo "/pair $(cat "$1")" >&4
  for _ in $(seq 1 300); do
    [ "$(grep -c "added the device" "$D/chat.log")" -gt "$had" ] && return 0
    sleep 0.1
  done
  echo "the chat added no device:"
  tail -n 5 "$D/chat.log"
  return 1
}
