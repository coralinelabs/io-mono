// The setup note that carries a public key and nothing secret (SPEC §10): what a reader of the note can do and
// cannot, what a stranger and the names service cannot, and that the name is bound by the device's signature alone.
import { assert, assertEquals } from "./assert.ts";
import { b64, unb64 } from "../src/core/bytes.ts";
import { generate, type Identity } from "../src/core/keys.ts";
import { certifyBox5, MemoryEventKV, NameService5, OFFER_MAX, OFFERS_MAX, publicOf, signBind, signUnclaim, verifyNameHistory } from "../src/core/names5.ts";
import { claimOf, type Handoff, handoffForm, handoffLink, knockOf, type Offer, openOffer, parseHandoffLink, sealOffer, setupNumbers, typedNumbers } from "../src/core/setup.ts";
import { random, SIZE } from "../src/core/suite.ts";

const ORIGIN = "https://names.example.test", T0 = 1_800_000_000_000;

async function boxOf(): Promise<{ root: Identity; pub: Offer["box"] }> {
  const [root, daemon] = await Promise.all([generate(), generate()]);
  return { root, pub: await certifyBox5(root.party, daemon.pub) };
}

Deno.test("setup note: a public key and nothing secret; the name is bound by the device's own signature, after an answer only it can read", async () => {
  const [device, other, real, impostor] = await Promise.all([generate(), generate(), boxOf(), boxOf()]);
  const note: Handoff = { name: "mara", relay: ORIGIN, device: device.pub, deviceName: "Chrome on Linux", until: T0 + 3600_000 };
  const link = handoffLink(note);

  // the note: the name, the service, the device's public key and name, until when. No private key, no grant, no secret.
  const said = JSON.parse(new TextDecoder().decode(unb64(link.slice("io-claude://setup?data=".length))));
  assertEquals(Object.keys(said), ["name", "relay", "device", "deviceName", "until"]);
  assertEquals(said.device, { sign: device.pub.sign, agree: device.pub.agree });
  assertEquals(handoffForm(link), undefined);
  assertEquals(parseHandoffLink(link, T0), note);
  let late = "";
  try {
    parseHandoffLink(link, note.until);
  } catch (e) {
    late = (e as Error).message;
  }
  assertEquals(late, "the setup note has run out");
  assert(handoffForm(link.slice(0, -4)) !== undefined);

  const kv = new MemoryEventKV(), svc = new NameService5(ORIGIN, kv);
  // the claim: two hashes and a time. The service is given no key.
  const claim = await claimOf(note);
  assertEquals(Object.keys(claim), ["claimDigest", "deviceFp", "knock", "until"]);
  assertEquals(claim.deviceFp, device.fp);
  assert((await svc.claim("mara", claim, T0)).ok);
  const held = JSON.stringify(await kv.getHead("mara"));
  assert(!held.includes(device.pub.sign.slice(0, 64)) && !held.includes(device.pub.agree.slice(0, 64)), "the claim keeps nothing of the device's key");
  // (a claim whose digest is not of what it says is refused)
  assertEquals((await new NameService5(ORIGIN, new MemoryEventKV()).claim("mara", { ...claim, until: claim.until + 1 }, T0)).ok, false);

  // the computer's answer, sealed to the device: the names service takes it for the note's knock, and cannot read it
  const about = { origin: ORIGIN, name: "mara", claimDigest: claim.claimDigest };
  const offer: Offer = { box: real.pub, relay: "https://relay.example.test/relay", requestId: random(SIZE.id), token: random(SIZE.secret) };
  const sealed = await sealOffer(note.device, about, offer);
  assert(sealed.length < OFFER_MAX && sealed.length > 20_000, `a sealed answer is ${sealed.length} bytes`);
  const knock = await knockOf(note);
  // a stranger, who never saw the note, leaves nothing: not with no knock, not with the knock's hash (which the claim shows)
  assertEquals((await svc.offer("mara", { claimDigest: claim.claimDigest, knock: b64(random(SIZE.secret)), sealed: b64(sealed) }, T0 + 1)).ok, false);
  assertEquals((await svc.offer("mara", { claimDigest: claim.claimDigest, knock: claim.knock, sealed: b64(sealed) }, T0 + 1)).ok, false);
  const left = await svc.offer("mara", { claimDigest: claim.claimDigest, knock: b64(knock), sealed: b64(sealed) }, T0 + 2);
  assert(left.ok && left.digest !== undefined);
  // (the same answer sent again is the same answer)
  const again = await svc.offer("mara", { claimDigest: claim.claimDigest, knock: b64(knock), sealed: b64(sealed) }, T0 + 3);
  assert(again.ok && again.digest === left.digest);
  const head = await kv.getHead("mara");
  assert(head?.state === "claimed" && head.offers?.length === 1 && head.offers[0] === left.digest);
  const kept = await svc.readOffer("mara", left.digest!, T0 + 4);
  assertEquals(kept?.sealed, b64(sealed));
  assertEquals(await svc.readOffer("mara", claim.claimDigest, T0 + 4), undefined);

  // only the device opens it: its private key, this claim, the answer whole
  const opened = await openOffer(device.party, about, unb64(kept!.sealed));
  assert(opened !== undefined);
  assertEquals(opened.box, offer.box);
  assertEquals(opened.relay, offer.relay);
  assertEquals(b64(opened.token), b64(offer.token));
  assertEquals(b64(opened.requestId), b64(offer.requestId));
  assertEquals(await openOffer(other.party, about, sealed), undefined, "another device's key opens nothing");
  assertEquals(await openOffer(device.party, { ...about, name: "mira" }, sealed), undefined, "an answer to another claim opens nothing");
  assertEquals(await openOffer(device.party, { ...about, claimDigest: b64(random(SIZE.hash)) }, sealed), undefined);
  for (const at of [0, 100, 700, 2000, 2177, 2300, sealed.length - 1]) {
    const changed = sealed.slice();
    changed[at] ^= 1;
    assertEquals(await openOffer(device.party, about, changed), undefined, `an answer changed at byte ${at} opens nothing`);
  }
  assertEquals(await openOffer(device.party, about, sealed.subarray(0, sealed.length - 1)), undefined);

  // a reader of the note can answer too (it is all a reader can do): the claim keeps both, in the order they came,
  // and no more than a few
  const second = await sealOffer(note.device, about, { box: impostor.pub, relay: offer.relay, requestId: random(SIZE.id), token: random(SIZE.secret) });
  assert((await svc.offer("mara", { claimDigest: claim.claimDigest, knock: b64(knock), sealed: b64(second) }, T0 + 5)).ok);
  for (let i = 2; i < OFFERS_MAX; i++) assert((await svc.offer("mara", { claimDigest: claim.claimDigest, knock: b64(knock), sealed: b64(random(40)) }, T0 + 6)).ok);
  assertEquals((await svc.offer("mara", { claimDigest: claim.claimDigest, knock: b64(knock), sealed: b64(random(41)) }, T0 + 7)).ok, false);
  const both = await kv.getHead("mara");
  assert(both?.state === "claimed" && both.offers?.length === OFFERS_MAX && both.offers[0] === left.digest);
  assertEquals((await svc.readOffer("mara", both.offers[1], T0 + 8))?.sealed, b64(second));
  assertEquals(await openOffer(device.party, about, random(40)), undefined);
  assertEquals((await svc.offer("mara", { claimDigest: claim.claimDigest, knock: b64(knock), sealed: b64(random(OFFER_MAX + 1)) }, T0 + 8)).ok, false);

  // the six numbers: the same at both ends for the same two keys, others for another computer
  const numbers = await setupNumbers(unb64(device.fp, SIZE.hash), unb64(real.root.fp, SIZE.hash));
  assert(/^[0-9]{3} [0-9]{3}$/.test(numbers));
  assert(numbers !== await setupNumbers(unb64(device.fp, SIZE.hash), unb64(impostor.root.fp, SIZE.hash)));
  assertEquals(typedNumbers(numbers.replace(" ", "")), numbers);
  assertEquals(typedNumbers(` ${numbers.replace(" ", "-")}\n`), numbers);
  assertEquals(typedNumbers("12345"), "");
  assertEquals(typedNumbers("12345a"), "");

  // the bind: the device's signature, with its key. Nobody else binds the name: not the note's reader (no private
  // key), not a computer (its own key is not the claim's), not the service.
  const bind = { origin: ORIGIN, name: "mara", n: 1, claimDigest: claim.claimDigest, box: real.pub, relay: offer.relay, recovery: b64(random(SIZE.slhPublic)) };
  const forged = await signBind(other.party, bind);
  assertEquals((await svc.bind("mara", forged, T0 + 9)).ok, false, "another key's bind");
  assertEquals((await svc.bind("mara", { ...forged, deviceFp: device.fp }, T0 + 9)).ok, false, "another key's bind under the device's fingerprint");
  assertEquals((await svc.bind("mara", { ...forged, deviceFp: device.fp, device: device.pub }, T0 + 9)).ok, false, "another key's signature under the device's key");
  assertEquals((await svc.bind("mara", await signBind(impostor.root.party, bind), T0 + 9)).ok, false, "a computer's own bind");
  const mine = await signBind(device.party, bind);
  assertEquals((await svc.bind("mara", { ...mine, box: impostor.pub }, T0 + 9)).ok, false, "the device's signature moved to another computer");
  const bound = await svc.bind("mara", mine, T0 + 10);
  assert(bound.ok && bound.head.state === "bound");
  // bound: no answer is taken any more, and none is given out
  assertEquals((await svc.offer("mara", { claimDigest: claim.claimDigest, knock: b64(knock), sealed: b64(sealed) }, T0 + 11)).ok, false);
  assertEquals(await svc.readOffer("mara", left.digest!, T0 + 11), undefined);

  // the history: whoever pins the device's key knows whose first entry it is
  const load = (d: string) => kv.getEvent("mara", d);
  const seen = await verifyNameHistory(ORIGIN, "mara", bound.head, load, { devicePub: device.pub, firstRecovery: bind.recovery });
  assert(seen !== undefined && seen.box.root.sign === real.pub.root.sign);
  assertEquals(await verifyNameHistory(ORIGIN, "mara", bound.head, load, { devicePub: other.pub }), undefined);
  assert(await verifyNameHistory(ORIGIN, "mara", bound.head, load) !== undefined);
  assertEquals(publicOf(device.party), device.pub);

  // a claim is given up by the claiming device's signature, with its key; by nobody else's
  const svc2 = new NameService5(ORIGIN, new MemoryEventKV());
  assert((await svc2.claim("mara", claim, T0)).ok);
  assertEquals((await svc2.unclaim("mara", await signUnclaim(other.party, ORIGIN, "mara", claim.claimDigest, claim.until), T0 + 1)).ok, false);
  assertEquals((await svc2.unclaim("mara", { ...await signUnclaim(other.party, ORIGIN, "mara", claim.claimDigest, claim.until), device: device.pub }, T0 + 1)).ok, false);
  assert((await svc2.unclaim("mara", await signUnclaim(device.party, ORIGIN, "mara", claim.claimDigest, claim.until), T0 + 2)).ok);
  assertEquals((await svc2.claim("mara", claim, T0 + 3)).ok, false, "a claim that was given up is not made again");
});

// What `io setup --check` says of a workspace that is here already to a setup note it was not made for (SPEC §10):
// Io's own program, run as the installer runs it, over a real box's folder and against a names service that answers
// as Io's does. Only the workspace's records are written by hand: which rows the daemon kept, and for whom.
Deno.test("setup note: a workspace a setup left behind makes way for another note (status 4) only where nobody ever connected to it and nobody that was let in still can, or its note was given up; anything else is kept", async () => {
  const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  const dir = await Deno.makeTempDir({ prefix: "io-left-" }), D = `${dir}/io/m`;
  const kv = new MemoryEventKV(), at: { svc?: NameService5 } = {};
  // (the names service, as much of it as a setup's check asks: whose a name is)
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, async (req) => {
    const m = /^\/names\/([a-z0-9-]+)$/.exec(new URL(req.url).pathname);
    if (req.method !== "GET" || !m || !at.svc) return new Response("{}", { status: 404 });
    const seen = await at.svc.resolve(m[1]);
    return Response.json(seen ? { ...seen.head } : { state: "free" });
  });
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const svc = at.svc = new NameService5(origin, kv);
  const io = async (words: string[], link?: string) => {
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", "--cached-only", "--allow-all", `${repo}/src/main.ts`, ...words],
      env: { HOME: dir, PATH: "/usr/bin:/bin", DENO_DIR: Deno.env.get("DENO_DIR") ?? "", DENO_NO_UPDATE_CHECK: "1", ...(link ? { IO_LINK: link } : {}) },
      clearEnv: true,
      stdout: "piped",
      stderr: "piped",
    }).output();
    return { code: out.code, said: new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr) };
  };
  const check = (link: string) => io(["setup", "--check", "--dir", D, "--app-dir", repo, "--harness", "echo"], link);
  const put = (file: string, value: unknown) => Deno.writeTextFile(`${D}/${file}`, JSON.stringify(value, null, 1), { mode: 0o600 });
  const drop = (file: string) => Deno.remove(`${D}/${file}`, { recursive: true }).catch(() => {});
  try {
    const now = Date.now();
    const [first, second, stray] = await Promise.all([generate(), generate(), generate()]);
    const was: Handoff = { name: "mara", relay: origin, device: first.pub, deviceName: "Chrome on Linux", until: now + 3 * 3600_000 };
    const note: Handoff = { name: "mira", relay: origin, device: second.pub, deviceName: "Chrome on Linux", until: now + 3 * 3600_000 };
    const [claimWas, claim] = await Promise.all([claimOf(was), claimOf(note)]);
    assert((await svc.claim("mira", claim, now)).ok);
    const link = handoffLink(note);

    // a computer with no workspace: the note may set it up
    await Deno.mkdir(`${dir}/io`);
    assertEquals(await check(link), { code: 0, said: "this setup note may set this computer up\n" });

    // a workspace as a setup made it (a real box; what the setup kept of its note is written here)
    const made = await io(["init", "--dir", D, "--relay", origin]);
    assertEquals(made.code, 0, made.said);
    const setup = { name: was.name, names: origin, device: was.device, claimDigest: claimWas.claimDigest };
    const row = { requestId: b64(random(SIZE.id)), deviceFp: first.fp, public: first.pub, expires: now - 60_000, channel: b64(random(SIZE.hash)) };
    const general = "and this setup note is not the one it was set up with; nothing was changed";

    // made by hand (it keeps no note): kept, whatever its record says
    await put("box/admissions.json", [row]);
    let r = await check(link);
    assert(r.code === 1 && r.said.includes(general) && r.said.includes("bin/io uninstall says how to remove it"), r.said);

    // made for a setup note; the one device let in never connected, and its enrollment ran out: it makes way
    await put("setup.json", setup);
    r = await check(link);
    assertEquals(r, { code: 4, said: "this setup note may set this computer up, once the workspace that is here, which nobody ever connected to, is taken away\n" });
    // (the same with no record at all: the setup died before anyone was let in; and with a second enrollment that ran out)
    await drop("box/admissions.json");
    assertEquals((await check(link)).code, 4);
    await put("box/admissions.json", [row, { ...row, requestId: b64(random(SIZE.id)), deviceFp: stray.fp, public: stray.pub, expires: now - 1 }]);
    assertEquals((await check(link)).code, 4);
    // Io's program itself takes nothing away: run without --check it says who does, and the workspace is as it was
    const before = await Deno.readTextFile(`${D}/box.pub`);
    r = await io(["setup", "--dir", D, "--app-dir", repo, "--harness", "echo"], link);
    assert(r.code === 1 && r.said.includes("The installer takes such a workspace away and makes a new one") && r.said.includes("Nothing was changed"), r.said);
    assertEquals(await Deno.readTextFile(`${D}/box.pub`), before);

    // the enrollment can still be used, and the note it was made for still stands at the names service: kept, and how long is said
    const open = { ...row, expires: now + 2 * 3600_000 };
    await put("box/admissions.json", [open]);
    assert((await svc.claim("mara", claimWas, now)).ok);
    r = await check(link);
    assert(r.code === 1 && r.said.includes("made for another setup note that is still under way") && /for another 1[12][0-9] minutes; nothing was changed/.test(r.said), r.said);
    assert(r.said.includes("start over in the Io app where that setup was begun"), r.said);
    // ...the person starts over in the Io app (the claim is given up, by the device's signature): it makes way at once
    assert((await svc.unclaim("mara", await signUnclaim(first.party, origin, "mara", claimWas.claimDigest, claimWas.until))).ok);
    assertEquals((await check(link)).code, 4);
    // (what the names service says of another claim, or cannot be asked, makes nothing over)
    await put("setup.json", { ...setup, claimDigest: claim.claimDigest, name: "mira" });
    assertEquals((await check(link)).code, 1);
    await put("setup.json", { ...setup, names: "http://127.0.0.1:9" });
    r = await check(link);
    assert(r.code === 1 && r.said.includes("still under way"), r.said);
    await put("setup.json", setup);

    // somebody connected, once: kept for good, also when that device's enrollment is long over, and beside others that ran out
    for (const rows of [[{ ...row, committed: true }], [{ ...open, committed: true, chain: { n: 1, full: now } }], [row, { ...open, requestId: b64(random(SIZE.id)), committed: true }]]) {
      await put("box/admissions.json", rows);
      r = await check(link);
      assert(r.code === 1 && r.said.includes(general), `${JSON.stringify(rows).slice(0, 60)}: ${r.said}`);
    }
    // a record that cannot be read, or is not the daemon's: kept
    for (const text of ["{", "{}", JSON.stringify([{ ...row, expires: "soon" }]), JSON.stringify([{ ...row, more: 1, committed: "yes" }])]) {
      await Deno.writeTextFile(`${D}/box/admissions.json`, text);
      r = await check(link);
      assert(r.code === 1 && r.said.includes(general), `${text.slice(0, 40)}: ${r.said}`);
    }
    await put("box/admissions.json", [row]);
    assertEquals((await check(link)).code, 4);
    // a guest was given a way in, or this box one into another; the workspace is a recovered name's; it is reached by a link: kept
    await put("box/guests.json", { [b64(random(SIZE.id))]: { slot: b64(random(SIZE.id)), channel: b64(random(SIZE.hash)) } });
    assertEquals((await check(link)).code, 1);
    await put("box/guests.json", {});
    assertEquals((await check(link)).code, 4);
    await Deno.mkdir(`${D}/box/visits`);
    assertEquals((await check(link)).code, 1);
    await drop("box/visits");
    await put("setup.json", { ...setup, recovered: { n: 2, digest: claim.claimDigest } });
    assertEquals((await check(link)).code, 1);
    await put("setup.json", setup);
    await drop("box/config.json");
    assertEquals((await check(link)).code, 1);
    await Deno.rename(D, `${dir}/elsewhere`);
    await Deno.symlink(`${dir}/elsewhere`, D);
    r = await check(link);
    assert(r.code === 1 && r.said.includes(general), r.said);
  } finally {
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});
