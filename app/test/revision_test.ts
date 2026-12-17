// Revision 6 is the only channel revision accepted by the app's client and its box.
import { assert, assertEquals, assertRejects } from "../../test/assert.ts";
import { accept, type ChainKeeper, connect, Held, pipePair, RelayError, REVISION, RevisionError, WRONG_REVISION } from "../../src/core/channel.ts";
import { Client } from "../../src/core/client.ts";
import { random } from "../../src/core/bytes.ts";
import { generate } from "../../src/core/keys.ts";
import { SIZE } from "../../src/core/suite.ts";
import { newBox } from "../../test/world.ts";

async function peers() {
  const [box, me] = await Promise.all([newBox(), generate()]);
  const context = { rootFp: box.root.party.fp, slot: me.party.id, role: "device" as const };
  // (one program plays both ends: the answering end reads the key the calling end holds, and keeps nothing itself)
  const pairing = new Held(random(SIZE.hash)), chain: ChainKeeper = { resume: true, candidate: () => Promise.resolve(), stepped: () => Promise.resolve() };
  return {
    caller: () => ({ ...context, ...pairing.dial(), me, box: { id: box.id, key: box.daemon.pub }, name: "Laptop" }),
    responder: () => ({ ...context, channelKey: pairing.key, chain, key: box.daemon, peer: me.pub }),
  };
}

Deno.test("revision: the box rejects every non-6 first byte with 4426 before sending a handshake", async () => {
  assertEquals([REVISION, WRONG_REVISION], [6, 4426]);
  const { responder } = await peers();
  for (let revision = 0; revision < 256; revision++) {
    if (revision === REVISION) continue;
    const [near, far] = pipePair();
    near.send(Uint8Array.of(revision));
    assertEquals(await accept(far, responder()), null);
    assertEquals(await near.next(), null);
    assertEquals(near.ended?.(), { code: WRONG_REVISION, reason: "io channel 6" });
  }
});

Deno.test("revision: a refused dial throws RevisionError after one Revision 6 attempt", async () => {
  const { caller } = await peers();
  const firsts: number[] = [];
  let dials = 0;
  const err = await assertRejects(() =>
    Client.dial(() => {
      dials++;
      const [near, far] = pipePair();
      const send = near.send;
      near.send = (frame) => {
        firsts.push(frame[0]);
        send(frame);
        far.close(WRONG_REVISION, "io channel 4: untrusted reason");
      };
      return Promise.resolve(near);
    }, caller())
  );
  assert(err instanceof RevisionError);
  assert(!err.message.includes("untrusted reason"));
  assertEquals([dials, firsts], [1, [6]]);
});

Deno.test("revision: relay size refusal stays a RelayError and the next dial still speaks Revision 6", async () => {
  const { caller, responder } = await peers();
  const [near, far] = pipePair();
  const firsts: number[] = [];
  let dials = 0;
  const err = await assertRejects(() =>
    Client.dial(() => {
      dials++;
      const [client, relay] = pipePair();
      const send = client.send;
      client.send = (frame) => {
        firsts.push(frame[0]);
        send(frame);
        relay.close(4413, "untrusted reason");
      };
      return Promise.resolve(client);
    }, caller())
  );
  assert(err instanceof RelayError);
  assert(!err.message.includes("untrusted reason"));
  assertEquals([dials, firsts], [1, [6]]);

  const [box, client] = await Promise.all([accept(far, responder()), connect(near, caller())]);
  assert(box);
  assertEquals([box.channel.revision, client.revision], [6, 6]);
  client.close();
});
