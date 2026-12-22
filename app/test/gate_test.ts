import { assert, assertEquals, assertRejects } from "../../test/assert.ts";
import { pairLink } from "../../src/core/wire.ts";
import { pastedName } from "../src/gate.ts";
import { carried } from "../src/press.ts";
import { Session, type Stage } from "../src/session.ts";
import { recoveryNote } from "../src/setup.ts";
import * as store from "../src/store.ts";

Deno.test("Connect accepts the short name or a complete workspace address on this deployment", () => {
  const domain = "io.example", longest = "a".repeat(32);
  for (const text of ["mara", "MARA", "Mara.io.example", " https://MARA.IO.EXAMPLE/\n"]) {
    assertEquals(pastedName(text, domain), "mara");
  }
  assertEquals(pastedName(longest + "." + domain, domain), longest);
  assertEquals(pastedName("mara.io.example", ""), undefined);
});

Deno.test("the address field never turns an unrelated link or a truncated value into a workspace name", () => {
  for (const text of [
    "mara.io.example.test", "mara.other", "mara.io.example/#pair=private", "mara.io.example/app",
    "https://mara@other.io.example", "https://mara", "mara.example.io.example", "m a r a", "a".repeat(33),
    "Kelly.io.example", "http://mara.io.example/", "https://mara.io.example/?next=other", "io-claude://pair?x",
    "io-let5.secret", "io-connect1.request", "bad-.io.example", "https://mara.io.example:443",
  ]) assertEquals(pastedName(text, "io.example"), undefined, text);
});

Deno.test("a reloaded view gets the name with its question and cannot turn that offer into a recovery", { sanitizeResources: false }, async () => {
  store.useMemory();
  const noop = () => {}, stages: Stage[] = [];
  const session = new Session({
    stage: (s) => void stages.push(s), open: noop, entry: noop, delta: noop, agents: noop, screen: noop,
    refused: noop, door: noop, changed: noop, said: noop,
  });
  await session.load();
  const link = { box: "B".repeat(42) + "A", code: "A".repeat(43), relay: "https://relay.example" };
  session.offer(pairLink(link), "studio");
  const offer = structuredClone(session.stage);
  assert(offer.at === "asked" && offer.name === "studio" && offer.does === "join");
  await assertRejects(() => session.go(carried()));
  await assertRejects(() => session.go(carried(), "different"));
  assertEquals(session.stage, offer);
  assertEquals(await store.get("device"), undefined);
  session.stay();
  session.offer(pairLink(link));
  const recovery = stages.at(-1);
  assert(recovery?.at === "asked" && recovery.name === undefined);
});

Deno.test("the saved recovery instructions separate first-browser recovery from subsequent connections", () => {
  const note = recoveryNote({
    name: "studio", relay: "https://relay.example", claimDigest: "digest", until: 0, ahead: 0,
    recovery: { code: "KEY", saved: false },
  });
  const [recovery, additional] = note.split("For each additional browser");
  assert(recovery.includes("~/.io/bin/io pair") && recovery.includes("Recover a workspace") && recovery.includes("Review link"));
  assert(recovery.includes("enrollment note into that terminal"));
  assert(additional.includes("Connect this browser") && !additional.includes("pairing link"));
});
