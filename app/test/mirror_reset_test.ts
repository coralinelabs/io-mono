// Extension Mirror folding across root-signed `history.reset` (both live reset and cold open after reset).
import { assert, assertEquals } from "../../test/assert.ts";
import { computer, genesisOf, lead, newBox } from "../../test/world.ts";
import { generate } from "../../src/core/keys.ts";
import { Chat, makeEntry, origin, Roster, spell, statement } from "../../src/core/log.ts";
import { Mirror } from "../src/remote.ts";

Deno.test("Mirror: cleanly resets chat fold on both live history.reset and cold open after reset", async () => {
  const keys = await newBox(), dev = await generate();
  const roster = await Roster.create(keys.id);
  const g = await makeEntry(roster.head, 0, { kind: "box" }, spell(genesisOf(keys.pub)));
  await roster.apply(g);
  const add = await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "Laptop", after: roster.after });
  const addEntry = await makeEntry(roster.head, 1, computer, add.text, add.sig);
  await roster.apply(addEntry);

  const chat0 = await Chat.create(keys.id);
  const old0 = await makeEntry(chat0.head, 0, lead, spell({ type: "say", text: "old-0" }));
  await chat0.apply(old0, roster);
  const old1 = await makeEntry(chat0.head, 1, lead, spell({ type: "say", text: "old-1" }));
  await chat0.apply(old1, roster);

  const r6 = await statement(keys.root, keys.id, { type: "rules", v: 6 });
  const r6Entry = await makeEntry(roster.head, 2, computer, r6.text, r6.sig);
  await roster.apply(r6Entry);

  const resetStmt = await statement(keys.root, keys.id, { type: "history.reset", n: 1, after: roster.after, at: Date.now() });
  const resetEntry = await makeEntry(roster.head, 3, computer, resetStmt.text, resetStmt.sig);
  await roster.apply(resetEntry);

  const chat1 = await Chat.create(keys.id, resetEntry.hash);
  const new0 = await makeEntry(chat1.head, 0, lead, spell({ type: "say", text: "new-epoch-0" }));
  await chat1.apply(new0, roster);
  const new1 = await makeEntry(chat1.head, 1, lead, spell({ type: "say", text: "new-epoch-1" }));
  await chat1.apply(new1, roster);

  const noopAsk = () => Promise.resolve(undefined);
  const baseOpen = {
    t: "open" as const,
    me: { id: dev.id, pub: dev.pub },
    boxId: keys.id,
    agents: [],
    door: { confirmed: { box: 1, chat: 1 }, standing: "level" as const, ahead: 0 },
  };

  // 1. Live Mirror already holding epoch-0 entries receives live rules:6 + history.reset, then epoch-1 seq 0 & 1.
  const live = await Mirror.create(baseOpen, noopAsk);
  await live.add("box", g.raw);
  await live.add("box", addEntry.raw);
  await live.add("chat", old0.raw);
  await live.add("chat", old1.raw);
  assertEquals(live.entries.chat.length, 2);

  await live.add("box", r6Entry.raw);
  await live.add("box", resetEntry.raw);
  assertEquals(live.entries.chat.length, 0);
  assertEquals(live.chat.head, await origin(keys.id, "chat", resetEntry.hash));
  assertEquals(live.confirmed.chat, -1);

  const folded0 = await live.add("chat", new0.raw);
  const folded1 = await live.add("chat", new1.raw);
  assert(folded0 !== undefined && folded1 !== undefined, "epoch-1 seq 0 & 1 must fold cleanly after live reset");
  assertEquals(live.entries.chat.length, 2);
  assertEquals(live.entries.chat[0].body, { type: "say", text: "new-epoch-0" });
  assertEquals(live.entries.chat[1].body, { type: "say", text: "new-epoch-1" });

  // 2. Cold Mirror opening a view AFTER reset receives all box records then epoch-1 chat records.
  const cold = await Mirror.create(baseOpen, noopAsk);
  for (const b of [g, addEntry, r6Entry, resetEntry]) await cold.add("box", b.raw);
  for (const c of [new0, new1]) await cold.add("chat", c.raw);
  assertEquals(cold.entries.chat.length, 2);
  assertEquals(cold.entries.chat[0].body, { type: "say", text: "new-epoch-0" });
  assertEquals(cold.entries.chat[1].body, { type: "say", text: "new-epoch-1" });
});
