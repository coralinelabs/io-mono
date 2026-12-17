// The vault opened by a device, end to end (SPEC §6.9, §7, §11): the real door behind its real socket with its vault,
// the daemon, and the person's laptop. After the door starts again its vault is locked, and says so beside each
// checkpoint; the laptop, once level with the door, opens it by itself, and the secrets are back. A daemon that puts
// a key of its own in the door's place gets nothing sealed for it, and the vault stays locked.
import { random } from "../src/core/bytes.ts";
import { answerVault } from "../src/core/vault.ts";
import { doorKey, provisionDoor } from "./doorworld.ts";
import { provision } from "./boxworld.ts";
import { context } from "./world.ts";
import { assert, assertEquals } from "./assert.ts";
import { b64 } from "../src/core/bytes.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Client } from "../src/core/client.ts";
import { generate, type Identity } from "../src/core/keys.ts";
import { statement } from "../src/core/log.ts";
import type { Grant } from "../src/core/vault.ts";
import { BoxServer } from "../src/box/box.ts";
import { Logs } from "../src/box/logs.ts";
import { doorClient, serveDoor } from "../src/door/socket.ts";
import { Door } from "../src/exec/door.ts";
import type { DoorLink } from "../src/exec/link.ts";
import { Keeper } from "../src/exec/secrets.ts";
import { Vault } from "../src/exec/vault.ts";
import { computer, newBox } from "./world.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 8000): Promise<boolean> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(10)) if (check()) return true;
  return check();
}

/** A box whose door keeps a vault with one secret in it; `restart()` starts the door anew (locked). */
async function start(lie?: (link: DoorLink) => DoorLink) {
  const dir = await Deno.makeTempDir(), keys = await newBox(), logs = await Logs.create(dir, keys.pub);
  const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub };
  const d = await generate();
  const s = await statement(keys.root, keys.id, { type: "device.add", key: d.pub, name: "laptop", after: logs.roster.after });
  await logs.append("box", computer, s.text, s.sig);
  const laptop: Identity = d;
  const vaultSecretV = random(32);
  await provision(dir, keys.id, laptop);
  await provisionDoor(`${dir}/door`, keys.root, laptop);
  const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
  const make = async () => {
    const vault = await Vault.open({ path: `${dir}/door/vault.json`, boxId: keys.id, root: keys.root, bootId: door.bootId });
    return { vault, keeper: await Keeper.open({ key: keys.root, boxId: keys.id, store: vault, reading: () => door.reading(), authority: door.authority }) };
  };
  let now = await make(), stop = new AbortController();
  const serve = () => new Promise<void>((up) => void serveDoor(door, `${dir}/door.sock`, {}, up, stop.signal, { keeper: now.keeper }));
  await serve();
  await now.keeper.review();
  const first = await now.keeper.vaultKey(laptop.id);
  const grant = await answerVault(laptop, keys.root.pub, doorKey(laptop), vaultSecretV, first);
  assert(grant);
  await now.keeper.unlock(laptop.id, grant);
  await now.vault.save({ kept: [{ name: "API_TOKEN", request: b64(crypto.getRandomValues(new Uint8Array(64))), device: laptop.id, at: 1, value: "the-api-token-0123456789" }], taken: [] });
  const link = doorClient(`${dir}/door.sock`), calls: string[] = [];
  const told = lie ? lie(link) : link;
  const box = new BoxServer(keys.daemon, logs, { ...told, unlock: (device: string, g: Grant) => (calls.push(device), told.unlock(device, g)) });
  box.start();
  let opened = 0;
  const [a, b] = pipePair();
  void box.serve(b, { console: false });
  const c = await Client.open(a, { ...context(addr.id, laptop), me: laptop, box: addr, doorKeyD: doorKey(laptop), vaultSecretV, name: "laptop" }, { vault: () => opened++ });
  return {
    laptop,
    c,
    calls,
    opened: () => opened,
    keeper: () => now.keeper,
    /** The door starts again: a new process, the same folder; its vault is locked. */
    restart: async () => {
      stop.abort();
      await sleep(50);
      stop = new AbortController();
      now = await make();
      await serve();
    },
    end: async () => {
      c.close();
      box.close();
      stop.abort();
      await logs.close();
      await door.shutdown();
      door.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    },
  };
}

Deno.test("unlock: after the door starts again, the laptop opens the vault by itself once it is level with the door, and the secrets are back", opts, async () => {
  const w = await start();
  try {
    await w.restart();
    assert(w.keeper().locked);
    // the laptop asks the door how far it has read (it does every half minute; here at once): the answer says the
    // vault is locked, and the laptop opens it, asking nobody
    await w.c.attest();
    assert(await until(() => !w.keeper().locked), "the vault is open");
    assertEquals(w.keeper().env(["API_TOKEN"]), { API_TOKEN: "the-api-token-0123456789" });
    assert(await until(() => w.opened() === 1));
    assertEquals(w.calls, [w.laptop.id]);
    const list = await w.c.secrets();
    assertEquals([list.secrets.map((k) => k.name), "by" in list.vault ? list.vault.by : undefined], [["API_TOKEN"], w.laptop.id]);
    // once open, nothing more is asked of anyone
    await w.c.attest();
    await sleep(100);
    assertEquals(w.calls.length, 1);
  } finally {
    await w.end();
  }
});

Deno.test("unlock: a daemon that puts a key of its own in the door's place gets nothing sealed, and the vault stays locked", opts, async () => {
  const w = await start((link) => ({
    ...link,
    vaultKey: async (device) => {
      const r = await link.vaultKey(device);
      return r === "open" ? r : { ...r, offer: { ...r.offer, mac: b64(random(64)) } };
    },
  }));
  try {
    await w.restart();
    await w.c.attest();
    await sleep(500);
    assert(w.keeper().locked, "still locked");
    assertEquals([w.calls, w.opened()], [[], 0]);
  } finally {
    await w.end();
  }
});
