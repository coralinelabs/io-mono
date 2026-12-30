// Blue-team hardening of the door (src/exec) and of what it reads (src/box/journal.ts), held as invariants.
//
// BLUE-14 (the red team's "DOOR-01"): the door's keyring marks that this computer keeps its conversation encrypted
// (door/journal.json, `chatEncrypted`), so that a plain chat.log is refused from then on. Only the box's daemon held
// its own journal to that mark, and the daemon is the one who writes chat.log: the door, which "trusts nothing the
// daemon says", read whatever journal stood there. A plain file in the conversation's place was read as the
// conversation, also while the vault was locked and the door had no key: the door then counted the conversation as
// open, and ran what an open window of the person's covered in it.
//
// Held now: while the keyring says the conversation is encrypted, the door reads no plain chat.log, where its reading
// starts and after it, in its follower and in its two whole readings (for the helper, and for connect tokens). A
// plain file there is a locked conversation to it: nothing in it is read or run, and the box's own log is read on.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { random } from "../src/core/bytes.ts";
import { Follower, Journal, JournalLocked, JournalPlain, readJournal } from "../src/box/journal.ts";
import { chatEncryptedSaid, JournalKeyring } from "../src/exec/journal_keyring.ts";
import { doorWorld } from "./doorworld.ts";
import { newBox } from "./world.ts";

/** A journal at `path` with these entries, plain or (with a key) encrypted, written anew. */
async function journal(path: string, entries: string[], key?: Uint8Array): Promise<void> {
  await Deno.remove(path).catch(() => {});
  const j = await Journal.open(path, key ? { key } : {});
  for (const e of entries) await j.append(e);
  j.close();
}

async function plainRefused(f: Follower): Promise<void> {
  let thrown: unknown;
  try {
    await f.more();
  } catch (e) {
    thrown = e;
  }
  assert(thrown instanceof JournalPlain && thrown instanceof JournalLocked, `a plain journal was read where an encrypted one is kept: ${thrown}`);
  assert(!f.broken, "a plain journal in the place of an encrypted one is refused for as long as it is there, and no longer");
}

Deno.test("journal: a follower that must find its journal encrypted reads nothing of a plain one at its start", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-blue-door-" });
  try {
    const path = `${dir}/chat.log`, key = random(32);
    let must = false;
    // Not asked for (a computer whose conversation was never seen encrypted): read as it always was.
    await journal(path, ["one", "two"]);
    const before = new Follower(path, { key, mustEncrypt: () => must });
    assertEquals(await before.more(), ["one", "two"]);
    // ... and from when it is asked for, no further: what the same reader is given next is refused.
    must = true;
    await journal(path, ["one", "two", "three"]);
    await plainRefused(before);

    const f = new Follower(path, { key, mustEncrypt: () => must });
    await plainRefused(f);
    await plainRefused(f);
    // (one with its heading and no entry says nothing yet)
    await journal(path, []);
    assertEquals(await f.more(), []);
    // The encrypted journal, when it is there, is read from its start.
    await journal(path, ["a", "b"], key);
    assertEquals(await f.more(), ["a", "b"]);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("journal: a follower that has read an encrypted journal reads nothing of a plain one put in its place", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-blue-door-" });
  try {
    const path = `${dir}/chat.log`, key = random(32);
    await journal(path, ["one", "two"], key);
    const f = new Follower(path, { key, mustEncrypt: () => true });
    assertEquals(await f.more(), ["one", "two"]);
    const stood = (await Deno.stat(path)).size;
    // The vault is locked (the reader's key is taken away), and the file is replaced by a plain journal that has
    // an entry exactly where the reader stood: what was read from there on was read as plain entries.
    f.setKey(undefined);
    await journal(path, ["x"]);
    const one = (await Deno.stat(path)).size;
    await journal(path, []);
    const heading = (await Deno.stat(path)).size, filler = stood - heading - (one - heading - 1);
    assert(filler > 0, "this test's journal is too short to be stood in for");
    await journal(path, ["f".repeat(filler), "put there by the daemon"]);
    assertEquals((await Deno.stat(path)).size > stood, true);
    await plainRefused(f);
    // The reader's own journal back in its place, and its key: read on from where it stood.
    await journal(path, ["one", "two", "three"], key);
    f.setKey(key);
    assertEquals(await f.more(), ["three"]);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("journal: a whole reading that must find the journal encrypted refuses a plain one that has entries", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-blue-door-" });
  try {
    const path = `${dir}/chat.log`, key = random(32);
    assertEquals(await readJournal(path, { key, mustEncrypt: true }), [], "a journal that is not there");
    await journal(path, ["one"]);
    assertEquals(await readJournal(path, { key }), ["one"]);
    let thrown: unknown;
    await readJournal(path, { key, mustEncrypt: true }).catch((e) => thrown = e);
    assert(thrown instanceof JournalPlain, `a plain journal was read: ${thrown}`);
    await journal(path, []);
    assertEquals(await readJournal(path, { key, mustEncrypt: true }), []);
    await journal(path, ["a"], key);
    assertEquals(await readJournal(path, { key, mustEncrypt: true }), ["a"]);
    await assertRejects(() => readJournal(path, { mustEncrypt: true }), "locked");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("keyring: whether the conversation is kept encrypted is read from the door's keyring without its keys", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-blue-door-" });
  try {
    const path = `${dir}/journal.json`, box = await newBox();
    assertEquals(await chatEncryptedSaid(path), false, "no keyring");
    const keyring = await JournalKeyring.open(path, box.id, box.root);
    await keyring.markChatEncrypted();
    assertEquals(await chatEncryptedSaid(path), true);
    // (what is no keyring is not "it is not encrypted")
    await Deno.writeTextFile(path, JSON.stringify({ v: 1, chatEncrypted: false }));
    await assertRejects(() => chatEncryptedSaid(path));
    await Deno.writeTextFile(path, "{");
    await assertRejects(() => chatEncryptedSaid(path));
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("door: where the conversation is kept encrypted, a plain chat.log is a locked conversation to the door", async () => {
  const w = await doorWorld();
  let must = true;
  const door = await w.open("door2", { chatEncrypted: () => must });
  try {
    // What the daemon can put in the conversation's place: a plain journal (this world's chat.log is one), with a
    // request in it that a yes of the person's covers.
    const asked = await w.ask("echo ran");
    await w.decide(asked.hash, true);
    await door.review(); // (the door is not stopped by it: the box's log is read on, and what it says is acted on)
    const read = await door.reading();
    assertEquals(read.chat.seq, -1, "the door read a plain conversation where an encrypted one is kept");
    assertEquals(read.roster.seq, w.roster.seq, "the box's log was not read on");
    await assertRejects(() => door.run(asked.hash), "locked");

    // A computer whose conversation was never seen encrypted: the same journal is read, and the request runs.
    must = false;
    assertEquals((await door.reading()).chat.seq, w.chat.seq);
    const ran = await w.run(asked.hash, door);
    assertEquals([JSON.parse(ran.result.text).outcome, JSON.parse(ran.result.text).exit], ["ran", 0]);
  } finally {
    door.close();
    w.door.close();
    w.close();
    await Deno.remove(w.dir, { recursive: true }).catch(() => {});
  }
});
