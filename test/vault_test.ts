import { b64, random, unutf8, utf8 } from "../src/core/bytes.ts";
import { exportSecret, generate, type Identity } from "../src/core/keys.ts";
import { spell } from "../src/core/log.ts";
import { readList, seal, type SealKey } from "../src/core/seal.ts";
import { SIZE } from "../src/core/suite.ts";
import { answerVault, isGrant, isUnlockRequest } from "../src/core/vault.ts";
import { clock } from "../src/exec/door.ts";
import { Keeper, type Lockable } from "../src/exec/secrets.ts";
import { Vault } from "../src/exec/vault.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { doorKey, doorWorld } from "./doorworld.ts";
import { lead } from "./world.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
let parties: ReturnType<typeof makeParties> | undefined;
function makeParties() {
  return Promise.all([generate({ extractable: true }), generate({ extractable: true })]);
}
const vaultParties = () => parties ??= makeParties();

/** The disk is full for each rename `fails` names (counted from 1, from now) until `end()`: a file written then is not put in its place. */
function full(fails: (n: number) => boolean) {
  const deno = Deno as { rename: typeof Deno.rename }, rename = deno.rename;
  let n = 0;
  deno.rename = (from, to) => fails(++n) ? Promise.reject(new Error("No space left on device (os error 28)")) : rename(from, to);
  return { end: () => void (deno.rename = rename) };
}

/** The files in `dir` that are a file being replaced (its new copy, not yet in its place). */
async function replacing(dir: string) {
  const names = [];
  for await (const e of Deno.readDir(dir)) if (e.name.includes(".new.")) names.push(e.name);
  return names.sort();
}

/** A door's keeper over its vault (SPEC §6.8, §6.9), with the laptop and a phone in, each with a V of its own. */
async function keeperWorld() {
  const phone = await generate();
  const w = await doorWorld(undefined, [phone]);
  await w.state(w.laptop, { type: "device.add", key: phone.pub, name: "phone", after: w.roster.after });
  const V = new Map([[w.laptop.id, random(SIZE.secret)], [phone.id, random(SIZE.secret)]]);
  /** The door starts (again): its vault, locked once a device has a copy, and its keeper over it (`store`: the vault as the keeper is given it). */
  const start = async (store = (v: Vault): Lockable => v) => {
    const vault = await Vault.open({ path: `${w.dir}/door/vault.json`, boxId: w.box.id, root: w.box.root, bootId: w.door.bootId });
    return { vault, keeper: await Keeper.open({ key: w.box.root, boxId: w.box.id, store: store(vault), reading: () => w.door.reading(), authority: w.door.authority }) };
  };
  /** What a device does when it is told the vault is locked: it asks for its copy, and gives the door the key and its V. */
  const open = async (keeper: Keeper, by: Identity) => {
    const asked = await keeper.vaultKey(by.id);
    return asked === "open" ? "open" : await keeper.unlock(by.id, await answerVault(by, w.box.root.pub, doorKey(by), V.get(by.id)!, asked));
  };
  /** The agent asks for a secret, and the laptop seals it for the door. */
  const keep = async (keeper: Keeper, name: string, value: string) => {
    const request = (await w.put("chat", lead, spell({ type: "secret", name, purpose: "for a test" }))).hash;
    const key = await keeper.sealKey(w.laptop.id, request) as SealKey;
    await keeper.keep(w.laptop.id, await seal(w.laptop, key, value, { root: w.box.root.pub, doorKeyD: doorKey(w.laptop), purpose: "secret" }));
  };
  /** What the door's signed list says it keeps. */
  const names = async (keeper: Keeper) => (await readList(w.box.root.pub, w.box.id, "n-1", (await keeper.list("n-1")).ok))!.secrets.map((k) => k.name);
  return { w, phone, start, open, keep, names, end: () => (w.door.close(), w.close()) };
}

Deno.test("vault: a device registers its wrap and unlocks after restart with its original V", async () => {
  const [root, device] = await vaultParties();
  const doorKeyD = random(SIZE.hash), vaultSecretV = random(SIZE.secret);
  const dir = await Deno.makeTempDir(), path = dir + "/vault.json";
  const opts = () => ({ path, root, boxId: root.id, bootId: random(SIZE.id) });
  try {
    let vault = await Vault.open(opts());
    await vault.review(new Map([[device.id, device.pub]]));
    const first = await vault.request(device.id, device.party.fp, doorKeyD);
    assert(isUnlockRequest(first));
    assertEquals(await answerVault(root, root.pub, doorKeyD, vaultSecretV, first), undefined);
    const register = await answerVault(device, root.pub, doorKeyD, vaultSecretV, first);
    assert(isGrant(register));
    assertEquals(await vault.unlock(device.id, device.pub, register, doorKeyD), false);
    await vault.setModel({ url: "https://model.example/v1", as: "public", key: true }, "example-model-key");

    vault = await Vault.open(opts());
    assert(vault.locked);
    await vault.review(new Map([[device.id, device.pub]]));
    const next = await vault.request(device.id, device.party.fp, doorKeyD);
    assert(isUnlockRequest(next));
    await assertRejects(() => answerVault(device, root.pub, doorKeyD, random(SIZE.secret), next));
    const grant = await answerVault(device, root.pub, doorKeyD, vaultSecretV, next);
    assert(isGrant(grant));
    assertEquals(await vault.unlock(device.id, device.pub, grant, doorKeyD), true);
    assertEquals(vault.modelKey("https://model.example/v1"), "example-model-key");
    await assertRejects(() => vault.unlock(device.id, device.pub, grant, doorKeyD));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "vault: interruption around the data rename retains a complete model choice and key",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const [root, device] = await vaultParties();
    const doorKeyD = random(SIZE.hash), vaultSecretV = random(SIZE.secret), bootId = random(SIZE.id);
    const dir = await Deno.makeTempDir(), path = dir + "/vault.json";
    const opts = { path, root, boxId: root.id, bootId };
    const old = { url: "https://old.example/v1", key: true as const };
    const next = { url: "https://next.example/v1", key: true as const };
    const unlock = async (vault: Vault) => {
      await vault.review(new Map([[device.id, device.pub]]));
      const request = await vault.request(device.id, device.party.fp, doorKeyD);
      const grant = await answerVault(device, root.pub, doorKeyD, vaultSecretV, request);
      assert(isGrant(grant));
      await vault.unlock(device.id, device.pub, grant, doorKeyD);
    };
    try {
      const first = await Vault.open(opts);
      await unlock(first);
      await first.setModel(old, "old-key");
      for (const cut of ["before", "after"]) {
        const child = new Deno.Command(Deno.execPath(), {
          args: ["run", "--quiet", "--cached-only", "-A", new URL("./fixtures/model_interrupted.ts", import.meta.url).pathname, dir, cut],
          stdin: "piped", stdout: "null", stderr: "piped",
        }).spawn();
        const writer = child.stdin.getWriter();
        await writer.write(utf8.encode(JSON.stringify({
          root: exportSecret(root), device: exportSecret(device), bootId: b64(bootId),
          doorKeyD: b64(doorKeyD), vaultSecretV: b64(vaultSecretV), choice: next, key: "new-key",
        })));
        await writer.close();
        const status = await child.output();
        assertEquals(status.signal, "SIGKILL", unutf8.decode(status.stderr));
        const restored = await Vault.open(opts);
        assertEquals(await replacing(dir), [], "what the save that was cut off left beside the files is removed at the start");
        await unlock(restored);
        const expected = cut === "before" ? old : next;
        assertEquals(restored.choice, expected);
        assertEquals(restored.modelKey(expected.url), cut === "before" ? "old-key" : "new-key");
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("vault: an opening whose new key cannot be written leaves the vault open and its keeper with all it holds: a secret kept next goes beside the others, and the key is made once the disk takes it", opts, async () => {
  const k = await keeperWorld(), { w, phone } = k;
  try {
    let { vault, keeper } = await k.start();
    assertEquals([await k.open(keeper, w.laptop), await k.open(keeper, phone)], [false, false]);
    await k.keep(keeper, "API_TOKEN", "the-api-token-0123456789");
    // the door starts again (locked), and the phone is taken out: its copy goes at once, and a new key is owed
    ({ vault, keeper } = await k.start());
    await w.state(w.laptop, { type: "device.remove", id: phone.id });
    await keeper.review();
    const owed = vault.id;
    // the laptop opens it as the disk fills up: its own copy is written, the new key is not
    const disk = full((n) => n >= 3);
    try {
      assertEquals(await k.open(keeper, w.laptop), true);
    } finally {
      disk.end();
    }
    assertEquals([vault.id, keeper.locked], [owed, false]);
    assertEquals([await k.names(keeper), keeper.env(["API_TOKEN"])], [["API_TOKEN"], { API_TOKEN: "the-api-token-0123456789" }]);
    // with room on the disk again, a secret kept next is kept beside the one before, and under a new key
    await k.keep(keeper, "LOGIN_CODE", "424242");
    assertEquals(await k.names(keeper), ["API_TOKEN", "LOGIN_CODE"]);
    assert(vault.id !== owed, "the new key is made");
    // a store that opens and then fails, for whatever reason, leaves its keeper with what it holds all the same
    const failing = (v: Vault): Lockable => ({
      get locked() {
        return v.locked;
      },
      get id() {
        return v.id;
      },
      state: () => v.state(),
      request: (...a) => v.request(...a),
      unlock: async (...a) => {
        await v.unlock(...a);
        throw new Error("No space left on device (os error 28)");
      },
      review: (d) => v.review(d),
      forget: (s) => v.forget(s),
      model: () => v.model(),
      load: () => v.load(),
      save: (h) => v.save(h),
    });
    ({ vault, keeper } = await k.start(failing));
    await assertRejects(() => k.open(keeper, w.laptop), "No space left");
    assertEquals([keeper.locked, await k.names(keeper)], [false, ["API_TOKEN", "LOGIN_CODE"]]);
  } finally {
    k.end();
  }
});

Deno.test("vault: an opening that cannot write anything leaves the vault open all the same, and a device's copy it could not write is written at the next review that can", async () => {
  const [root, laptop] = await vaultParties(), phone = await generate({ extractable: true });
  const D = new Map([[laptop.id, random(SIZE.hash)], [phone.id, random(SIZE.hash)]]), V = new Map([[laptop.id, random(SIZE.secret)], [phone.id, random(SIZE.secret)]]);
  const dir = await Deno.makeTempDir(), path = dir + "/vault.json";
  const start = () => Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
  const give = async (vault: Vault, by: Identity) => {
    const asked = await vault.request(by.id, by.party.fp, D.get(by.id)!);
    return asked === "open" ? "open" : await vault.unlock(by.id, by.pub, (await answerVault(by, root.pub, D.get(by.id)!, V.get(by.id)!, asked))!, D.get(by.id)!);
  };
  try {
    let vault = await start();
    assertEquals(await give(vault, laptop), false);
    await vault.save({ kept: [{ name: "API_TOKEN", request: b64(random(64)), device: laptop.id, at: 1, value: "the-api-token-0123456789" }], taken: [] });
    // the door starts again with a full disk: the laptop opens the vault, and nothing is written
    vault = await start();
    const was = await Deno.readTextFile(path), epoch = vault.id;
    const disk = full(() => true);
    try {
      assertEquals(await give(vault, laptop), true);
      assertEquals([vault.locked, vault.id, (await vault.load()).kept.map((k) => k.value)], [false, epoch, ["the-api-token-0123456789"]]);
      assertEquals(await give(vault, laptop), "open");
      // a device that gives its V meanwhile is told the vault is open, and the door holds its V; the file has no copy for it
      assertEquals([await give(vault, phone), await give(vault, phone)], [false, "open"]);
    } finally {
      disk.end();
    }
    assertEquals(await Deno.readTextFile(path), was);
    // the next review that can writes that copy, and after the next start the phone opens the vault with it
    await vault.review(new Map([[laptop.id, laptop.pub], [phone.id, phone.pub]]));
    assertEquals(JSON.parse(await Deno.readTextFile(path)).wraps.length, 2);
    vault = await start();
    assertEquals(await give(vault, phone), true);
    assertEquals((await vault.load()).kept.map((k) => k.name), ["API_TOKEN"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("vault: its files are written, and cleared up at a start, under their own lock; a start removes what a save of its own that was cut off left, and nothing else", async () => {
  const [root, laptop] = await vaultParties();
  const D = random(SIZE.hash), V = random(SIZE.secret);
  const dir = await Deno.makeTempDir(), path = dir + "/vault.json";
  const start = () => Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
  /** Another program takes the files' lock, and lets go of it when it is told to. */
  const held = async () => {
    const lock = await Deno.open(path + ".lock", { create: true, write: true });
    await lock.lock(true);
    return () => lock.close();
  };
  const settled = <T>(p: Promise<T>) => {
    const s = { done: false } as { done: boolean; value: Promise<T> };
    s.value = p.then((v) => (s.done = true, v));
    return s;
  };
  const moment = () => new Promise((r) => setTimeout(r, 500));
  try {
    let vault = await start();
    const was = await Deno.readTextFile(path);
    let release = await held();
    const asked = await vault.request(laptop.id, laptop.party.fp, D);
    assert(asked !== "open");
    const opening = settled(vault.unlock(laptop.id, laptop.pub, (await answerVault(laptop, root.pub, D, V, asked))!, D));
    await moment();
    assertEquals([opening.done, await Deno.readTextFile(path)], [false, was], "the device's copy waits for the lock");
    release();
    assertEquals(await opening.value, false);
    assertEquals(JSON.parse(await Deno.readTextFile(path)).wraps.length, 1);
    // a save of the vault's that was cut off left a new copy of each file; other files' are not the vault's
    const ours = [`vault.json.new.${crypto.randomUUID()}`, `vault.json.meta.new.${crypto.randomUUID()}`];
    const others = [`secrets.json.new.${crypto.randomUUID()}`, "vault.json.new.deadbeef", `vault.jsonl.new.${crypto.randomUUID()}`];
    for (const name of [...ours, ...others]) await Deno.writeTextFile(`${dir}/${name}`, "{}");
    release = await held();
    const starting = settled(start());
    await moment();
    assertEquals([starting.done, await replacing(dir)], [false, [...ours, ...others].sort()], "a start waits for a save in another program");
    release();
    vault = await starting.value;
    assertEquals(await replacing(dir), others.sort());
    const again = await vault.request(laptop.id, laptop.party.fp, D);
    assert(again !== "open");
    assertEquals(await vault.unlock(laptop.id, laptop.pub, (await answerVault(laptop, root.pub, D, V, again))!, D), true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("vault: an offer is good for a minute of the computer's running time, also when the time of day is set back, and one whose time is up is let go of when a device next asks", async () => {
  const [root, laptop] = await vaultParties();
  const D = random(SIZE.hash), V = random(SIZE.secret), now = Date.now, up = clock.up;
  const dir = await Deno.makeTempDir(), path = dir + "/vault.json";
  try {
    const vault = await Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
    const first = await vault.request(laptop.id, laptop.party.fp, D);
    assert(first !== "open");
    // the computer ran its minute while its time of day was set back an hour: the offer's time is up all the same
    clock.up = () => up() + 60_000;
    Date.now = () => now() - 3_600_000;
    const late = (await answerVault(laptop, root.pub, D, V, first))!;
    await assertRejects(() => vault.unlock(laptop.id, laptop.pub, late, D), "vault offer expired");
    // offers to 64 devices, then their minute is up: they are let go of when the next device asks, which gets one
    for (let i = 0; i < 64; i++) assert(await vault.request(`device-${i}`, random(SIZE.hash), D) !== "open");
    await assertRejects(() => vault.request(laptop.id, laptop.party.fp, D), "too many vault offers");
    clock.up = () => up() + 120_000;
    const next = await vault.request(laptop.id, laptop.party.fp, D);
    assert(next !== "open" && next.offer !== first.offer);
    assertEquals(await vault.unlock(laptop.id, laptop.pub, (await answerVault(laptop, root.pub, D, V, next))!, D), false);
    assertEquals(JSON.parse(await Deno.readTextFile(path)).wraps.length, 1);
  } finally {
    Date.now = now;
    clock.up = up;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("vault: an offer whose minute of running time is up is let go of at the next review, whether a device asks or not: its timer counts the time awake only, so after a sleep the review is what lets go of it", async () => {
  const [root, laptop] = await vaultParties();
  const D = random(SIZE.hash), up = clock.up, draw = crypto.getRandomValues, seeds: Uint8Array[] = [];
  const dir = await Deno.makeTempDir(), path = dir + "/vault.json", devices = new Map([[laptop.id, laptop.pub]]);
  try {
    const vault = await Vault.open({ path, root, boxId: root.id, bootId: random(SIZE.id) });
    // (the offer's private keys as they are drawn: its ML-KEM key is held as its seed, of 64 bytes)
    crypto.getRandomValues = ((a: ArrayBufferView) => (a instanceof Uint8Array && a.length === 64 && seeds.push(a), draw.call(crypto, a))) as typeof draw;
    assert(await vault.request(laptop.id, laptop.party.fp, D) !== "open");
    crypto.getRandomValues = draw;
    assertEquals(seeds.length, 1);
    await vault.review(devices);
    assert(seeds[0].some((b) => b !== 0), "an offer whose time is not up is held");
    // the computer was asleep past the offer's minute, and nothing was asked since: the review lets go of it
    clock.up = () => up() + 60_000;
    await vault.review(devices);
    assert(seeds[0].every((b) => b === 0), "an offer whose time is up is let go of at the review");
  } finally {
    crypto.getRandomValues = draw;
    clock.up = up;
    await Deno.remove(dir, { recursive: true });
  }
});
