// The journal's promises: what was appended is there after reopening, a crash mid-append loses only that append,
// and damage anywhere else stops the box instead of silently dropping history.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { hash2 } from "../src/core/bytes.ts";
import { Follower, Journal, readJournal, RECORD_OVERHEAD } from "../src/box/journal.ts";

async function tmp() {
  return `${await Deno.makeTempDir()}/j.log`;
}

Deno.test("journal: records survive reopening, in order", async () => {
  const p = await tmp();
  const j = await Journal.open(p);
  for (const r of ["a", "β", JSON.stringify({ x: [1, 2] })]) await j.append(r);
  j.close();
  const again = await Journal.open(p);
  assertEquals(again.records, ["a", "β", '{"x":[1,2]}']);
  await again.append("d");
  again.close();
  assertEquals(await readJournal(p), ["a", "β", '{"x":[1,2]}', "d"]);
});

Deno.test("journal: a torn last append is cut away, the rest kept", async () => {
  const p = await tmp();
  const j = await Journal.open(p);
  await j.append("first");
  await j.append("second, which the crash will tear");
  j.close();
  const bytes = await Deno.readFile(p);
  await Deno.writeFile(p, bytes.subarray(0, bytes.length - 7));
  const again = await Journal.open(p);
  assertEquals(again.records, ["first"]);
  await again.append("third");
  again.close();
  assertEquals(await readJournal(p), ["first", "third"]);
});

Deno.test("journal: a whole record whose sync failed is not cut off again: whoever follows the file may have read it; half a record is; either way it takes no more until it is opened again", async () => {
  const p = await tmp();
  const j = await Journal.open(p);
  await j.append("first");
  const door = new Follower(p, { durable: true }); // someone who follows the same file, and makes durable what it reads (the door)
  assertEquals(await door.more(), ["first"]);
  // the writer's bytes are all in the file; then its own sync fails
  const sync = Deno.FsFile.prototype.syncData;
  let fail = true;
  Deno.FsFile.prototype.syncData = function () {
    if (!fail) return sync.call(this);
    fail = false; // (the writer's, which comes first: the follower's own goes through)
    return Promise.reject(new Error("input/output error"));
  };
  try {
    await assertRejects(() => j.append("second"), "a write failed");
    // the follower reads the record whole, syncs it, and from then on holds it
    assertEquals(await door.more(), ["second"]);
  } finally {
    Deno.FsFile.prototype.syncData = sync;
  }
  await assertRejects(() => j.append("third"), "a write failed"); // (what reached the disk is not this writer's to say any more)
  j.close();
  // opened again: the record is there, as the follower has it, and the journal goes on after it
  const again = await Journal.open(p);
  assertEquals(again.records, ["first", "second"]);
  await again.append("third");
  assertEquals(await door.more(), ["third"]);
  // half a record (the write itself breaks off): cut away at once, and nobody ever read it
  const write = Deno.FsFile.prototype.write;
  Deno.FsFile.prototype.write = function (bytes: Uint8Array) {
    Deno.FsFile.prototype.write = () => Promise.reject(new Error("no space left on device"));
    return write.call(this, bytes.subarray(0, 9));
  };
  try {
    await assertRejects(() => again.append("fourth, of which nine bytes arrive"), "a write failed");
  } finally {
    Deno.FsFile.prototype.write = write;
  }
  assertEquals(await door.more(), []);
  again.close();
  assertEquals(await readJournal(p), ["first", "second", "third"]);
});

Deno.test("journal: damage in the middle refuses to open", async () => {
  const p = await tmp();
  const j = await Journal.open(p);
  await j.append("first");
  await j.append("second");
  await j.append("third");
  j.close();
  const bytes = await Deno.readFile(p);
  bytes[13 + RECORD_OVERHEAD + 5 + RECORD_OVERHEAD + 2] ^= 1; // a byte inside "second" (after the 13-byte header)
  await Deno.writeFile(p, bytes);
  await assertRejects(() => Journal.open(p), "damaged");
  await assertRejects(() => readJournal(p), "damaged"); // the door refuses it too
});

Deno.test("journal: a damaged length in the middle is damage, not a torn tail to cut away", async () => {
  const p = await tmp();
  const j = await Journal.open(p);
  for (const r of ["first", "second", "third"]) await j.append(r);
  j.close();
  const bytes = await Deno.readFile(p);
  bytes[13 + RECORD_OVERHEAD + 5 + 1] ^= 0x10; // the length of "second" now claims more than the file holds
  await Deno.writeFile(p, bytes);
  await assertRejects(() => Journal.open(p), "damaged");
  assertEquals((await Deno.readFile(p)).length, bytes.length); // nothing was cut
});

Deno.test("journal: zeros left at the end by a crash are an interrupted append", async () => {
  const p = await tmp();
  const j = await Journal.open(p);
  await j.append("first");
  j.close();
  const bytes = await Deno.readFile(p);
  await Deno.writeFile(p, new Uint8Array([...bytes, ...new Uint8Array(100)]));
  const again = await Journal.open(p);
  assertEquals(again.records, ["first"]);
  again.close();
  assertEquals((await Deno.readFile(p)).length, bytes.length);
});

Deno.test("journal: a file of nothing but zeros (a crash while it was being made) never held a record, and is begun again", async () => {
  for (const zeros of [5, 13, 4096]) {
    const p = await tmp();
    await Deno.writeFile(p, new Uint8Array(zeros));
    const j = await Journal.open(p);
    assertEquals(j.records, []);
    await j.append("the first record");
    j.close();
    assertEquals(await readJournal(p), ["the first record"]);
  }
  // ...but zeros where a journal's first bytes were, with records after them, are damage as ever
  const p = await tmp();
  const j = await Journal.open(p);
  await j.append("kept");
  j.close();
  const bytes = await Deno.readFile(p);
  bytes.fill(0, 0, 13);
  await Deno.writeFile(p, bytes);
  await assertRejects(() => Journal.open(p));
});

Deno.test("journal: a file another version of Io wrote is refused, never read as damage or cut", async () => {
  const p = await tmp();
  await Deno.writeFile(p, new TextEncoder().encode("io journal 4\n"));
  const before = await Deno.readFile(p);
  await assertRejects(() => Journal.open(p), "not a journal of this version of Io");
  await assertRejects(() => readJournal(p), "not a journal of this version of Io");
  assertEquals(await Deno.readFile(p), before);
});

Deno.test("journal: a record is read back as the very text that was written: a byte-order mark stays, and bytes that are not text are damage", async () => {
  const path = `${await Deno.makeTempDir()}/j`;
  const j = await Journal.open(path);
  await j.append("﻿sample");
  await j.append("plain");
  j.close();
  const again = await Journal.open(path);
  assertEquals(again.records, ["﻿sample", "plain"]);
  again.close();
  // a whole record with a sound checksum whose bytes are not UTF-8: nothing Io wrote, and not read as something else
  const bytes = await Deno.readFile(path), bad = new Uint8Array([0xff, 0xfe, 0x41]);
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, bad.length);
  new DataView(head.buffer).setUint32(4, ~bad.length >>> 0);
  const sum = await hash2(bad);
  await Deno.writeFile(path, new Uint8Array([...bytes, ...head, ...sum, ...bad, ...head, ...sum, ...bad]));
  await assertRejects(() => Journal.open(path), "damaged");
});

Deno.test("journal: a reader of someone else's file believes no length before it is checked, and holds no more than a record at a time", async () => {
  const dir = await Deno.makeTempDir(), path = `${dir}/j`;
  const j = await Journal.open(path);
  for (let i = 0; i < 5000; i++) await j.append(`record ${i} ${"x".repeat(i % 700)}`);
  const f = new Follower(path, { durable: true });
  assertEquals((await f.more()).length, 5000); // more than one piece of the file, read in pieces
  await j.append("one more");
  assertEquals(await f.more(), ["one more"]);
  j.close();
  // a file made enormous without holding anything (a hole of some gigabytes): refused at once, nothing allocated for it
  const sparse = await Deno.open(path, { write: true });
  await sparse.truncate(8 * 2 ** 30);
  sparse.close();
  const t0 = Date.now();
  await assertRejects(() => f.more(), "damaged");
  assert(Date.now() - t0 < 2000 && f.broken);
  await assertRejects(() => f.more(), "damaged"); // and it stays refused
  // a reader with more rights than the writer opens nothing but the writer's own plain file
  const real = `${dir}/real`, link = `${dir}/link`;
  (await Journal.open(real)).close();
  await Deno.symlink(real, link);
  const me = (await Deno.stat(real)).uid!;
  assertEquals(await new Follower(real, { owner: me }).more(), []);
  await assertRejects(() => new Follower(link, { owner: me }).more(), "not a plain file");
  await assertRejects(() => new Follower(real, { owner: me + 1 }).more(), "not a plain file");
});
