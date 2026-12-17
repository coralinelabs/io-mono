import { utf8 } from "../src/core/bytes.ts";
import { TransportCipher } from "../src/core/noise.ts";
import { SIZE } from "../src/core/suite.ts";
import { assertEquals, assertRejects } from "./assert.ts";

Deno.test("noise: the ordered transport wrapper authenticates associated data and advances its counter", async () => {
  const key = new Uint8Array(SIZE.hash).fill(21);
  const tx = new TransportCipher(key), rx = new TransportCipher(key);
  const msg = utf8.encode("message"), ad = utf8.encode("context");
  try {
    const first = await tx.seal(msg, ad);
    const next = await tx.seal(msg, ad);
    assertEquals(await rx.open(first, ad), msg);
    assertEquals(await rx.open(next, ad), msg);
    await assertRejects(() => rx.open(first, ad));
    const other = new TransportCipher(key);
    try {
      await assertRejects(() => other.open(first, utf8.encode("other context")));
    } finally {
      other.zero();
    }
  } finally {
    tx.zero();
    rx.zero();
  }
  await assertRejects(() => tx.seal(msg, ad));
});
