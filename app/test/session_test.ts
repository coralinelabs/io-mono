// A request to connect this browser, as it is gone on with after a reload: the check code it shows, and what it says
// once its time is over. (The workspace is never reached here: its address is none that can be dialed.)
import { assert, assertEquals } from "../../test/assert.ts";
import { newBox } from "../../test/world.ts";
import { random } from "../../src/core/bytes.ts";
import { fingerprint, generate } from "../../src/core/keys.ts";
import { pairLink } from "../../src/core/wire.ts";
import { provision } from "../src/link.ts";
import { type Kept, Session, type Stage } from "../src/session.ts";
import * as store from "../src/store.ts";

const opts = { sanitizeOps: false, sanitizeResources: false };
const RELAY = "nowhere://relay.example";

/** A browser that asked its workspace's owner to let it in, `left` ms before the request expires, and was then reloaded. */
async function reloaded(left: number, code: (own: string) => string, approvedLocked = false) {
  store.useMemory();
  const me = await generate({ wrapping: await store.wrapping() }), box = await newBox(), own = await fingerprint(me.pub);
  const token = random(32), requestId = random(32), link = { relay: RELAY, box: box.id, code: "c".repeat(42) + "A" };
  const saved = await provision(me, { relay: RELAY, box: box.pub, boxId: box.id }, token, requestId);
  const note = { requestId, expires: Date.now() + left, label: "Chrome on Test", token: await store.protect("let-token", me.id, token, box.id) };
  await store.update<Kept>("device", () => ({ v: 5, joining: { me, link, box: saved, note, approvedLocked, owner: { name: "mara", request: "io-connect1.kept", code: code(own) } } }));
  const stages: Stage[] = [], nothing = () => {};
  const s = new Session({ open: nothing, entry: nothing, delta: nothing, agents: nothing, screen: nothing, refused: nothing, door: nothing, changed: nothing, said: nothing, stage: (x) => void stages.push(x) }, "Chrome on Test");
  await s.load();
  const until = async (at: (x: Stage) => boolean) => {
    for (const t0 = Date.now(); !at(s.stage); await new Promise((r) => setTimeout(r, 10))) {
      if (Date.now() - t0 > 5000) throw new Error(`still ${JSON.stringify(s.stage)}`);
    }
  };
  return { s, stages, own, until, now: (): Stage => s.stage };
}

// another workspace's link, as a fresh invitation is
const fresh = pairLink({ relay: "https://r.example", box: "B".repeat(42) + "A", code: "d".repeat(42) + "A" });

Deno.test("session: a request gone on with after a reload shows its key's own check code, also where an Io before this one kept six digits; no link takes its place while it can be approved", opts, async () => {
  for (const code of [(own: string) => own, () => "123456", () => ""]) {
    const b = await reloaded(60_000, code);
    try {
      await b.until((x) => x.at === "connecting");
      const shown = b.now();
      assert(shown.at === "connecting" && /^([0-9A-HJKMNP-TV-Z]{5}-){3}[0-9A-HJKMNP-TV-Z]{5}$/.test(b.own));
      assertEquals([shown.code, shown.request, shown.name], [b.own, "io-connect1.kept", "mara"]);
      b.s.offer(fresh);
      assertEquals(b.now().at, "connecting");
    } finally {
      await b.s.back();
    }
    assertEquals([b.now().at, await store.get("device")], ["none", undefined]);
  }
});

Deno.test("session: a request that expired says so by its kind, is asked about once and shows its note no more; a fresh link is a question again", opts, async () => {
  const b = await reloaded(-1000, (own) => own);
  try {
    await b.until((x) => x.at === "failed" && x.expired === "ended");
    assertEquals(b.stages.map((x) => x.at === "failed" ? x.expired : x.at), ["checking", "ended"], "never `connecting`, and never a failure without its kind");
    b.s.offer(fresh);
    const asked = b.now();
    assert(asked.at === "asked" && asked.does === "join", "an expired request turns no fresh link away");
    b.s.stay();
    const back = b.now();
    assert(back.at === "failed" && back.expired === "ended");
  } finally {
    await b.s.back();
  }
  assertEquals([b.now().at, await store.get("device")], ["none", undefined]);
});

Deno.test("session: an approved browser waiting for unlock survives expiry, another link and a stale Back action", opts, async () => {
  const b = await reloaded(-1000, (own) => own, true);
  await b.until((s) => s.at === "approvedLocked");
  b.s.offer(fresh);
  await b.s.back();
  assertEquals(b.now(), { at: "approvedLocked", name: "mara" });
  assertEquals((await store.get<Kept>("device"))?.joining?.approvedLocked, true);
  assert(b.stages.every((s) => s.at !== "connecting" && s.at !== "failed"));
});
