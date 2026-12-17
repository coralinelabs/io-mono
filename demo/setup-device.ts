// A terminal device, as a browser does it: makes its key, claims a name with the setup note's two hashes, writes the
// note (its public key, nothing secret), takes the first computer's answer once there is one, opens it with its
// private key, connects (the first exchange: both ends sign), and only then binds the name with its own signature.
// It ends by saying the six numbers the computer's installer shows too.
//   setup-device.ts <relay> <name> <note file> [recovery code file] [--answers N] [--claim-only] [--give-up-when FILE]
//     --answers N: waits until N computers have answered, and takes the first (to see another answer lose)
//     --claim-only: claims, writes the note, and ends (a browser that is closed before any computer answers)
//     --give-up-when FILE: claims, writes the note, and when FILE is there gives the claim up with its own signature,
//       as the Io app does when its person starts over; it takes no answer
import { unb64 } from "../src/core/bytes.ts";
import { Held, openSocket, socketPipe } from "../src/core/channel.ts";
import { Client } from "../src/core/client.ts";
import { fpOf, generate, idOf } from "../src/core/keys.ts";
import { derivePairKeys } from "../src/core/note.ts";
import { signUnclaim } from "../src/core/names5.ts";
import { claimOf, CLAIM_HOURS, type Handoff, handoffLink, type NameHead, newRecovery, type Offer, openOffer, setupNumbers, signBind } from "../src/core/setup.ts";
import { random, SIZE } from "../src/core/suite.ts";

const flag = (name: string) => Deno.args.indexOf(name);
const answers = flag("--answers") >= 0 ? Number(Deno.args[flag("--answers") + 1]) : 1, claimOnly = flag("--claim-only") >= 0;
const giveUpWhen = flag("--give-up-when") >= 0 ? Deno.args[flag("--give-up-when") + 1] : undefined;
const [relay, name, noteFile, codeFile] = Deno.args.filter((a, i) => !a.startsWith("--") && Deno.args[i - 1] !== "--answers" && Deno.args[i - 1] !== "--give-up-when");
const label = "the terminal";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const at = `${relay}/names/${name}`;
const post = async (op: string, body: unknown) => {
  const r = await fetch(`${at}/${op}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`the names service did not take the ${op}: ${await r.text()}`);
};
const [me, recovery] = await Promise.all([generate(), newRecovery(relay, name)]);
const note: Handoff = { name, relay, device: me.pub, deviceName: label, until: Date.now() + CLAIM_HOURS * 3600_000 };
const claim = await claimOf(note);
await post("claim", claim);
await Deno.writeTextFile(noteFile, handoffLink(note) + "\n", { mode: 0o600 });
if (codeFile) await Deno.writeTextFile(codeFile, recovery.code + "\n", { mode: 0o600 });
console.log(`device: claimed ${name}; the setup note is written`);
if (claimOnly) Deno.exit(0);
if (giveUpWhen) {
  while (!await Deno.stat(giveUpWhen).then(() => true, () => false)) await sleep(200);
  await post("unclaim", await signUnclaim(me.party, relay, name, claim.claimDigest, claim.until));
  console.log(`device: gave the claim on ${name} up, by its own signature`);
  Deno.exit(0);
}

// the computers' answers, as the service keeps them for this claim: the first that opens whole is taken
const about = { origin: relay, name, claimDigest: claim.claimDigest };
let offer: Offer | undefined, head: NameHead | undefined;
for (let i = 0; i < 1200 && !offer; i++) {
  head = await (await fetch(at, { cache: "no-store" })).json() as NameHead;
  if (head.state !== "claimed" || head.claimDigest !== claim.claimDigest) throw new Error(`the claim on ${name} is gone (${head.state})`);
  if ((head.offers?.length ?? 0) >= answers) {
    for (const digest of head.offers!) {
      const r = await fetch(`${at}/offer/${digest}`);
      offer = r.ok ? await openOffer(me.party, about, unb64((await r.json()).sealed)) : undefined;
      if (offer) break;
    }
  }
  if (!offer) await sleep(500);
}
if (!offer || head?.state !== "claimed") throw new Error("no computer answered");
const id = await idOf(offer.box.root), rootFp = unb64(await fpOf(offer.box.root), SIZE.hash);
const keys = await derivePairKeys(offer.token, rootFp, me.party.fp, offer.requestId);
offer.token.fill(0);
console.log(`device: ${head.offers!.length} answer(s) to the note; took the first, from box ${id}`);

let why = "";
const vaultSecretV = random(SIZE.secret);
const pairing = new Held(keys.channel); // (this demonstration ends with its first connection: the key that moves on is kept nowhere)
for (let i = 0; i < 60; i++) {
  try {
    const reach = async () => socketPipe(await openSocket(`${offer.relay.replace(/^http/, "ws")}/c/${id}`));
    const c = await pairing.call(async (held) => Client.open(await reach(), {
      me, box: { id, key: offer.box.key }, name: label, deadline: 20_000,
      ...held, rootFp, slot: me.party.id, role: "device", doorKeyD: keys.door, vaultSecretV,
    }));
    console.log(`device: connected, let in as "${c.roster.devices.get(me.id)?.name}"`);
    await c.say("hello from the device that claimed the name");
    console.log("device: said hello; the box took it");
    c.close();
    // the name's first entry: this device's own signature that this box is its computer
    await post("bind", await signBind(me.party, { origin: relay, name, n: (head.was ?? 0) + 1, claimDigest: claim.claimDigest, box: offer.box, relay: offer.relay, recovery: recovery.pub }));
    console.log(`device: bound ${name} to box ${id}, signed by this device`);
    console.log(`device: six numbers: ${await setupNumbers(me.party.fp, rootFp)}`);
    Deno.exit(0);
  } catch (e) {
    why = (e as Error).message;
    await sleep(1000);
  }
}
throw new Error(`could not connect: ${why}`);
