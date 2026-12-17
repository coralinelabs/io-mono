// The computer's own socket (src/box/console.ts): a file only the person's account can open, over which the same
// channel runs as everywhere. Here: that it carries the channel whole, takes nothing that is not a message of it,
// and is the person's alone.
import { answering, context, newBox } from "./world.ts";
import { assert, assertEquals } from "./assert.ts";
import { consoleDial, consoleListen } from "../src/box/console.ts";
import { accept, connect, type Pipe } from "../src/core/channel.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test({
  name: "console: the channel runs over the computer's own socket as over any pipe, and the socket is the person's alone",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await Deno.makeTempDir(), path = `${dir}/console.sock`;
    await Deno.writeTextFile(path, "something left there"); // (a socket, or anything, left by a daemon that died)
    const { daemon: box, root: me, id } = await newBox();
    const pipes: Pipe[] = [];
    let far: Awaited<ReturnType<typeof accept>> | undefined;
    await consoleListen(path, async (pipe) => {
      pipes.push(pipe);
      far = await accept(pipe, { ...answering(id, me), key: box, peer: me.pub });
    });
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    const dev = await connect(await consoleDial(path), { ...context(id, me), me, box: { id, key: box.pub }, name: "this computer" });
    await dev.send({ small: 1 });
    const big = "x".repeat(300_000); // many frames, each its own message of the stream
    await dev.send({ big });
    assertEquals(await far!.channel.recv(), { small: 1 });
    assertEquals(((await far!.channel.recv()) as { big: string }).big.length, big.length);
    await far!.channel.send({ back: "y".repeat(100_000) });
    assertEquals(((await dev.recv()) as { back: string }).back.length, 100_000);
    // one side closes: the other reads the end, not a hang
    dev.close();
    assertEquals(await far!.channel.recv(), null);
    // what is not a message of the channel ends the connection: a length no frame has, and a stream cut in a message
    for (const bytes of [[0, 1, 0, 0, 1, 2, 3], [0, 0, 0, 9, 1, 2]]) {
      const raw = await Deno.connect({ transport: "unix", path });
      await raw.write(new Uint8Array(bytes));
      if (bytes[1] === 0) raw.closeWrite();
      // (closed by the box's side, with nothing answered: the end of the stream, or a reset when bytes were left unread)
      const got = await Promise.race([raw.read(new Uint8Array(8)).catch(() => null), sleep(6000).then(() => "left open")]);
      assertEquals(got, null);
      raw.close();
    }
    assert(pipes.length === 3);
  },
});
