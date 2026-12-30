// Blue-team hardening of the box's logs (src/box/logs.ts), held as invariants.
//
// BLUE-12 (beside the red team's "CRYPTO-03"): what a failed unlock or migration of the conversation leaves behind.
// The conversation's journal is made encrypted by writing it anew beside itself and putting that in its place. Where
// that failed while a locked conversation was being unlocked, the logs kept a journal this unlock had opened: a
// closed one (the next entry was then "a write that failed", after which every log is refused until the daemon is
// started again), or one opened again without its key (so the logs counted as unlocked, though the caller was told
// the unlock had failed and so told nobody of it). And the journal opened again after a failed migration was opened
// without the rule the logs are under, that the conversation is encrypted.
//
// Held now: an unlock that failed leaves a locked conversation locked and the logs whole, it says why it failed, and
// it is done again later as if the first had not been tried; and where the conversation must be encrypted, no plain
// file that stands in the journal's place is opened in a failed migration's wake.
//
// Not changed, and held here so that it is not changed unseen: a conversation that is open and still plain (one from
// before conversations were encrypted, which the door has not yet marked as encrypted) stays as it was when its
// migration fails. Until that mark is set the daemon opens such a log at every start, so a migration that failed
// takes nothing back that was encrypted; it is tried again.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { random } from "../src/core/bytes.ts";
import { Journal } from "../src/box/journal.ts";
import { Logs } from "../src/box/logs.ts";
import { newBox } from "./world.ts";

const enc = new TextEncoder(), dec = new TextDecoder();
const SAY = (text: string) => ({ type: "say" as const, text });

/** One failure, of the migration's own file being made (`open`) or being put in the journal's place (`rename`). */
function failing(where: "open" | "rename", then: () => Promise<void> = () => Promise.resolve()): { failed: () => number; restore: () => void } {
  const realOpen = Deno.open, realRename = Deno.rename;
  let failed = 0;
  if (where === "open") {
    Deno.open = ((...a: Parameters<typeof Deno.open>) => {
      if (!String(a[0]).includes("chat.log.enc.")) return realOpen(...a);
      failed++;
      return Promise.reject(new Error("the disk is full (said for this test)"));
    }) as typeof Deno.open;
  } else {
    Deno.rename = (async (...a: Parameters<typeof Deno.rename>) => {
      if (!String(a[1]).endsWith("/chat.log")) return await realRename(...a);
      failed++;
      await then();
      throw new Error("the folder takes no new name (said for this test)");
    }) as typeof Deno.rename;
  }
  return { failed: () => failed, restore: () => (Deno.open = realOpen, Deno.rename = realRename) };
}

for (const where of ["open", "rename"] as const) {
  Deno.test(`logs: an unlock whose migration failed (${where}) leaves the conversation locked and the logs whole`, async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-blue-logs-" });
    const keys = await newBox();
    const logs = await Logs.create(dir, keys.pub);
    const fail = failing(where);
    try {
      await logs.write({ kind: "box" }, SAY("said before"));
      await logs.lockChat();
      assertEquals(logs.chatLocked, true);

      // (it says why it failed, and not that a file was closed twice)
      await assertRejects(() => logs.unlockChat(random(32), { migrateV5: true }), "said for this test");
      fail.restore();
      assertEquals(fail.failed(), 1, "the migration was not tried");
      assertEquals(logs.chatLocked, true, "a conversation whose unlock failed counts as unlocked");
      assertEquals(logs.chat.seq + 1, 0, "what was read of a conversation that stayed locked was kept");
      // (refused as locked, and not as a write that failed: after one of those every log is refused)
      await assertRejects(() => logs.write({ kind: "box" }, SAY("said while locked")), "the conversation is locked");
      await assertRejects(() => logs.write({ kind: "box" }, SAY("said while locked")), "the conversation is locked");
      assertEquals((await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).filter((n) => n.includes(".enc.")), [], "the migration's own file was left");

      // Done again, as if the first had not been tried: unlocked, encrypted, and nothing of it lost.
      const read = await logs.unlockChat(random(32), { migrateV5: true });
      assertEquals([logs.chatLocked, logs.chatEncrypted, read.length], [false, true, 1]);
      await logs.write({ kind: "box" }, SAY("said after"));
      assertEquals(logs.chat.seq + 1, 2);
      const raw = dec.decode(await Deno.readFile(`${dir}/chat.log`));
      assert(raw.startsWith("io journal 7\n") && !raw.includes("said before") && !raw.includes("said after"), "the conversation is not encrypted where it is kept");
    } finally {
      fail.restore();
      await logs.close().catch(() => {});
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  });
}

Deno.test("logs: where the conversation must be encrypted, a failed migration opens no plain file in the journal's place", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-blue-logs-" });
  const keys = await newBox(), key = random(32);
  // A conversation in the encryption before this one (io journal 6): its heading and salt, which the journal reads
  // and goes on from in that version. It is what a migration to the present one starts from under this rule.
  await Deno.writeFile(`${dir}/chat.log`, new Uint8Array([...enc.encode("io journal 6\n"), ...random(32)]), { mode: 0o600 });
  await (await Logs.create(dir, keys.pub, { chatKey: key })).close();
  const logs = await Logs.open(dir, keys.id, undefined, { chatKey: key, mustEncryptChat: true });
  // What someone who can write to the box's folder puts in the journal's place: a plain journal with an entry in it.
  const planted = `${dir}/planted.log`;
  const plain = await Journal.open(planted);
  await plain.append("planted");
  plain.close();
  const fail = failing("rename", () => Deno.copyFile(planted, `${dir}/chat.log`));
  try {
    // (opened, and read only: a journal in the older encryption takes no entry until it is migrated)
    assertEquals([logs.chatLocked, logs.chatEncrypted], [false, false], "the conversation was not opened in the older encryption");
    await assertRejects(() => logs.unlockChat({ key }, { migrateV5: true }), "said for this test");
    fail.restore();
    assertEquals(fail.failed(), 1, "the migration was not tried");
    assertEquals(logs.chatLocked, true, "a plain file in the journal's place was opened as the conversation");
    await assertRejects(() => logs.write({ kind: "box" }, SAY("said in the plain")), "the conversation is locked");
    assert(!dec.decode(await Deno.readFile(`${dir}/chat.log`)).includes("said in the plain"), "an entry was written in the plain");
  } finally {
    fail.restore();
    await logs.close().catch(() => {});
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("logs: an open conversation that is still plain stays as it was when its migration fails, and is migrated at the next try", async () => {
  for (const where of ["open", "rename"] as const) {
    const dir = await Deno.makeTempDir({ prefix: "io-blue-logs-" });
    const keys = await newBox();
    const logs = await Logs.create(dir, keys.pub);
    const fail = failing(where);
    try {
      await logs.write({ kind: "box" }, SAY("said before"));
      await assertRejects(() => logs.unlockChat(random(32), { migrateV5: true }), "said for this test");
      fail.restore();
      // As it was: open, plain, and written to (the door has not marked this conversation as encrypted).
      assertEquals([logs.chatLocked, logs.chatEncrypted, logs.chat.seq + 1], [false, false, 1], where);
      await logs.write({ kind: "box" }, SAY("said between"));
      assertEquals(await logs.unlockChat(random(32), { migrateV5: true }), [], where);
      assertEquals([logs.chatLocked, logs.chatEncrypted, logs.chat.seq + 1], [false, true, 2], where);
      const raw = dec.decode(await Deno.readFile(`${dir}/chat.log`));
      assert(raw.startsWith("io journal 7\n") && !raw.includes("said before") && !raw.includes("said between"), `${where}: the conversation is not encrypted where it is kept`);
    } finally {
      fail.restore();
      await logs.close().catch(() => {});
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  }
});
