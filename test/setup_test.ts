import { b64, utf8 } from "../src/core/bytes.ts";
import { generate } from "../src/core/keys.ts";
import { type Handoff, handoffForm, handoffLink, LINK_MOST, parseHandoffLink, recoveryHere, relayOk, sameService, takes } from "../src/core/setup.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";

Deno.test("setup: a setup note carries the device's public key and nothing else of it, and reads back as it was made until its time runs out", async () => {
  const relay = "https://io.example/relay", name = "river", now = Date.now();
  const device = await generate();
  const note: Handoff = { name, relay, device: device.pub, deviceName: "Laptop", until: now + 60_000 };
  const link = handoffLink(note);
  assert(link.length < LINK_MOST);
  assertEquals(handoffForm(link), undefined);
  assertEquals(parseHandoffLink(link, now), note);
  assert(handoffLink(parseHandoffLink(link, now)) === link, "the read note writes the same link");
  await assertRejects(() => Promise.resolve().then(() => parseHandoffLink(link, note.until)), "the setup note has run out");
  // a note that says more (a private key, say), a name not taken, a device that is no key: no note
  const written = (v: unknown) => "io-claude://setup?data=" + b64(utf8.encode(JSON.stringify(v)));
  assertEquals(written(note), link);
  for (const bad of [{ ...note, secret: "A".repeat(43) }, { ...note, name: "admin" }, { ...note, device: { ...device.pub, sign: "A" } }, { ...note, until: "soon" }]) {
    assert(handoffForm(written(bad)) !== undefined, JSON.stringify(bad).slice(0, 80));
  }
  assert(handoffForm(link + "#fragment"));
  assert(handoffForm("x".repeat(LINK_MOST + 1)));
});

Deno.test("setup: names and local recovery are scoped to the intended service", () => {
  assert(takes("river-side") && !takes("admin") && !takes("River"));
  assert(relayOk("http://127.0.0.1:7890/relay") && !relayOk("http://example.org/relay"));
  assert(sameService("HTTPS://IO.EXAMPLE/relay/", "https://io.example/relay"));
  assert(!sameService("https://io.example/Relay", "https://io.example/relay"));
  const names = "https://io.example", note = { name: "river", names };
  assertEquals(recoveryHere(note, names, "river", names, "/tmp/io"), { relay: names });
  assert("no" in recoveryHere(note, names, "river", "https://other.example", "/tmp/io"));
});
