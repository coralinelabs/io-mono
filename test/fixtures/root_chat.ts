// Unprivileged counterpart of io-sudo. The parent gives this process read access to box.log and
// the helper's own files only. The encrypted chat and all of Door's private state are out of bounds.
import { RootDoor } from "../../src/exec/root_door.ts";
import { unb64, unutf8 } from "../../src/core/bytes.ts";
import { assert, assertEquals } from "../assert.ts";
import "../doorworld.ts"; // same simulated uptime as the signing Door

try {
  const [dir, , request, , encoded] = Deno.args;
  assertEquals(Deno.args, [dir, "--request", request, "--permit", encoded, "--chat-stdin"]);
  const permit = JSON.parse(unutf8.decode(unb64(encoded)));
  assertEquals(Object.keys(permit).sort(), ["boot", "decision", "request", "sig", "until"]);
  const own = `${dir}/helper`;
  const { root, boxId, trusted } = JSON.parse(await Deno.readTextFile(`${own}/pin.json`));

  // The caller keeps stdin open to signal cancellation. Only the empty line ends the transcript.
  const stream = Deno.stdin.readable.pipeThrough(new TextDecoderStream("utf-8", { fatal: true })).getReader();
  let text = "";
  while (!text.includes("\n\n")) {
    const { done, value } = await stream.read();
    assert(!done, "missing end of chat");
    text += value;
  }
  assert(text.endsWith("\n\n"));
  const chatRecords = text.slice(0, -2).split("\n");
  const door = await RootDoor.open({ logs: dir, own, boxId, root, trusted, permit, chatRecords });
  try {
    await door.review(); // execute() reads again and must not apply the same rows twice
    console.log(JSON.stringify(await door.execute(request, () => console.log('{"started":true}'))));
  } finally {
    door.close();
  }
} catch (err) {
  console.log(JSON.stringify({ failed: String(err) }));
}
Deno.exit(0);
