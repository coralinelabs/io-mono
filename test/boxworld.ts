// A box in memory, for tests of what the daemon does and passes on: its keys, its logs in a temp folder, the daemon,
// and stand-ins for the door it talks to.
import { b64, random } from "../src/core/bytes.ts";
import { replaceFile } from "../src/exec/state.ts";
import type { Admission } from "../src/box/pairing.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Client, type ClientEvents } from "../src/core/client.ts";
import { generate, type Identity, sameKey } from "../src/core/keys.ts";
import { SIZE } from "../src/core/suite.ts";
import { signCheckpoint, statement } from "../src/core/log.ts";
import { BoxServer } from "../src/box/box.ts";
import { Logs } from "../src/box/logs.ts";
import type { Door } from "../src/exec/door.ts";
import type { DoorLink } from "../src/exec/link.ts";
import { computer, context, held, newBox, TEST_CONSOLE_KEY } from "./world.ts";

/** A door that keeps no secrets, as it says so: for the tests that are about something else. */
export const noSecrets: Pick<DoorLink, "sealKey" | "keep" | "secrets" | "withSecrets" | "agent" | "vaultKey" | "unlock" | "vaultForget" | "challenge" | "letKey" | "let" | "bootstrap" | "admission" | "authorize"> = {
  challenge: () => Promise.reject(new Error("no enrollment authority")),
  letKey: () => Promise.reject(new Error("no enrollment authority")),
  let: () => Promise.reject(new Error("no enrollment authority")),
  bootstrap: () => Promise.reject(new Error("no enrollment authority")),
  admission: () => Promise.reject(new Error("no enrollment authority")),
  authorize: () => Promise.resolve(),
  sealKey: () => Promise.reject(new Error("this door keeps no secrets")),
  keep: () => Promise.reject(new Error("this door keeps no secrets")),
  secrets: () => Promise.reject(new Error("this door keeps no secrets")),
  withSecrets: () => Promise.reject(new Error("this door keeps no secrets")),
  agent: () => Promise.reject(new Error("this box has no workspace to run an agent in")),
  vaultKey: () => Promise.reject(new Error("this door keeps no secrets")),
  unlock: () => Promise.reject(new Error("this door keeps no secrets")),
  vaultForget: () => Promise.reject(new Error("this door keeps no secrets")),
};

/**
 * A door with nothing to run. It says, signed with the computer's own key, how far it has read (which is how far the
 * box's own records go), so that devices are level with it and may sign; it runs and tells nothing.
 */
export function quietDoor(root: Identity, logs: Logs): DoorLink {
  const place = (f: { seq: number; head: string }) => ({ seq: f.seq, hash: f.head });
  return {
    ...noSecrets,
    run: () => Promise.reject(new Error("not approved")),
    stop: () => Promise.resolve(false),
    // (its running time: one start of a computer, which had been up an hour when this process began)
    checkpoint: (nonce = "") => signCheckpoint(root, logs.boxId, { box: place(logs.roster), chat: place(logs.chat), at: Date.now(), nonce }, "A".repeat(43), 3_600_000 + Math.round(performance.now())),
    follow: () => () => {},
    challenge: (_device, action) => Promise.resolve({ action, bootId: "A".repeat(43), challenge: b64(random(32)), expiresMs: Date.now() + 60_000 }),
  };
}

/**
 * The real door in this process, as the daemon has it over the door's socket: it answers at once, and whoever
 * follows it is told what it signs, and what the chat may lack of what it signed before (at once, and every `beat` ms).
 */
export function inProcess(door: Door, beat = 30_000): DoorLink {
  const authority = door.authority;
  return {
    ...noSecrets,
    ...(authority ? {
      challenge: async (device, action) => authority.issue((await door.reading()).roster, device, action),
      letKey: async (device, request) => authority.offer((await door.reading()).roster, device, request, "let-note"),
      let: async (device, { request, purpose, envelope, requestId, grant }) =>
        authority.let((await door.reading()).roster, device, requestId, { request, purpose, envelope }, grant),
      bootstrap: async (text, sig) => { await authority.bootstrap((await door.reading()).roster, text, sig); },
      admission: async (key, requestId) => authority.admission(key, requestId, (await door.reading()).roster),
      authorize: async (device, { text, sig, grant }) => authority.authorize((await door.reading()).roster, device, text, sig, grant),
    } satisfies Partial<DoorLink> : {}),

    run: (request) => door.run(request),
    stop: (request) => Promise.resolve(door.stop(request)),
    checkpoint: (nonce) => door.checkpoint(nonce),
    follow: (on) => {
      const lacking = () => door.backlog().then((b) => b.signed.forEach(on.signed), () => {});
      const off = door.follow(on.signed), again = setInterval(lacking, beat);
      void lacking();
      return () => (off(), clearInterval(again));
    },
  };
}

export async function memoryBox(o: { door?: (root: Identity, logs: Logs) => DoorLink; forgetSession?: () => void } = {}) {
  const keys = await newBox();
  const dir = await Deno.makeTempDir();
  const logs = await Logs.create(dir, keys.pub);
  const box = new BoxServer(keys.daemon, logs, (o.door ?? quietDoor)(keys.root, logs), { forgetSession: o.forgetSession, consoleKey: TEST_CONSOLE_KEY });
  const members: Identity[] = [];
  let started: Promise<void> | undefined;
  const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub };
  /** One of the person's devices, let in by the computer's own key (which only adds and removes devices). */
  const device = async (name = "laptop"): Promise<Identity> => {
    const d = await generate();
    const s = await statement(keys.root, keys.id, { type: "device.add", key: d.pub, name, after: logs.roster.after });
    await logs.append("box", computer, s.text, s.sig);
    members.push(d);
    return d;
  };
  /** A connection to the box: a device's or a guest box's; the computer's own key comes in at its own socket. */
  const open = async (me: Identity, o: { guest?: boolean } = {}, ev: ClientEvents = {}) => {
    await (started ??= provision(dir, keys.id, ...members).then(() => box.start()));
    if (o.guest) {
      const guest = [...logs.roster.guests.values()].find((g) => sameKey(g.key, me.pub));
      if (guest) {
        const ctx = context(keys.id, me, "guest");
        const cur = await Deno.readTextFile(`${dir}/guests.json`).then((t) => JSON.parse(t) as Record<string, { slot: string; channel: string }>, () => ({} as Record<string, { slot: string; channel: string }>));
        cur[guest.box] = { slot: b64(ctx.slot), channel: b64(ctx.channelKey) };
        await replaceFile(`${dir}/guests.json`, cur);
        await box.reloadGuests();
      }
    }
    const [a, b] = pipePair();
    void box.serve(b, { console: me.id === keys.id });
    return Client.open(a, { ...context(keys.id, me, o.guest ? "guest" : undefined), me, box: addr, doorKeyD: doorKey(me), name: "x", guest: o.guest, own: me.id === keys.id }, ev);
  };
  const done = async () => {
    box.close();
    await logs.close();
  };
  return { keys, logs, box, addr, device, open, done };
}

export function admission(boxId: string, me: Pick<Identity, "id" | "fp" | "pub">): Admission {
  return {
    requestId: b64(random(32)),
    deviceFp: me.fp,
    public: me.pub,
    expires: Date.now() + 600_000,
    // (the pairing as the device holds it now: a box started again over the same devices finds it where it stood)
    channel: b64(held(boxId, me).key),
    chain: held(boxId, me).mark && { ...held(boxId, me).mark! },
  };
}

export function provision(dir: string, boxId: string, ...members: Identity[]): Promise<void> {
  return replaceFile(`${dir}/admissions.json`, members.map((me) => ({ ...admission(boxId, me), committed: true })));
}


/** Channel credentials are installed before the daemon starts. Roster additions still gate their use. */
export async function namedDevices(dir: string, boxId: string, names: string[]): Promise<(name: string) => Identity> {
  const members = new Map(await Promise.all(names.map(async (name) => [name, await generate()] as const)));
  await provision(dir, boxId, ...members.values());
  return (name) => {
    const member = members.get(name);
    if (!member) throw new Error(`no test credential for ${name}`);
    return member;
  };
}

const doorCredentials = new Map<string, Uint8Array>();
export function doorKey(me: Pick<Identity, "id"> | string): Uint8Array {
  const id = typeof me === "string" ? me : me.id;
  let key = doorCredentials.get(id);
  if (!key) {
    key = random(SIZE.hash);
    doorCredentials.set(id, key);
  }
  return key;
}

export function setDoorKey(me: Pick<Identity, "id"> | string, key: Uint8Array): void {
  doorCredentials.set(typeof me === "string" ? me : me.id, key);
}
