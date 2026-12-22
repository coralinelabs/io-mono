// New browser, live local relay, an active workspace and its signed-in owner console.
// The first browser stays offline. No other browser ever sees an approval prompt.
import { BoxServer } from "../src/box/box.ts";
import { Logs } from "../src/box/logs.ts";
import { linkRelay } from "../src/box/relaylink.ts";
import { hex, random, utf8 } from "../src/core/bytes.ts";
import { pipePair } from "../src/core/channel.ts";
import { Client } from "../src/core/client.ts";
import { openBrowserRequest } from "../src/core/connect.ts";
import { generate, publicBytes, sign } from "../src/core/keys.ts";
import { encodeLetNote } from "../src/core/note.ts";
import { claimOf, newRecovery, signBind } from "../src/core/setup.ts";
import { doorClient, serveDoor } from "../src/door/socket.ts";
import { clock, Door } from "../src/exec/door.ts";
import type { NameRec } from "../src/relay/names.ts";
import { Relay } from "../src/relay/relay.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { context, newBox, TEST_CONSOLE_KEY } from "./world.ts";

import type { Message } from "./fixtures/connect-browser.ts";

async function receive(worker: Worker, expected: Message["at"]): Promise<Message> {
  const wait = Promise.withResolvers<Message>();
  const timer = setTimeout(() => wait.reject(new Error(`Browser never reached ${expected}`)), 20_000);
  worker.onmessage = ({ data }) => {
    if (data.at === expected) wait.resolve(data);
    else wait.reject(new Error(`Unexpected browser state ${data.at}`));
  };
  worker.onerror = (e) => {
    e.preventDefault();
    wait.reject(new Error(e.message));
  };
  try {
    return await wait.promise;
  } finally {
    clearTimeout(timer);
  }
}

Deno.test("an owner can connect a new browser by name while the first browser is offline", async () => {
  const [{ root, daemon, pub, id }, first] = await Promise.all([newBox(), generate()]);
  const dir = await Deno.makeTempDir({ prefix: "io-owner-browser-" });
  const records = new Map<string, NameRec>();
  const relay = new Relay({
    local: true,
    names: (key) => ({
      get: () => Promise.resolve(records.get(key)),
      put: (value) => { records.set(key, value); return Promise.resolve(); },
    }),
  });
  const http = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req, info) => relay.handle(req, info));
  const origin = `http://127.0.0.1:${http.addr.port}`, name = "studio";
  const socket = `${dir}/door.sock`, stop = new AbortController();
  // Keep the integration test independent of /proc and the machine's boot identity.
  const before = { ...clock }, boot = crypto.randomUUID();
  clock.boot = () => Promise.resolve(boot);
  clock.up = () => 3_600_000 + Math.floor(performance.now());
  const logs = await Logs.create(dir, pub);
  const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: id, root: pub.root, key: root });
  const ready = Promise.withResolvers<void>(), serving = serveDoor(door, socket, {}, ready.resolve, stop.signal);
  const rpc = doorClient(socket);
  const box = new BoxServer(daemon, logs, rpc, { consoleKey: TEST_CONSOLE_KEY });
  let link: ReturnType<typeof linkRelay> | undefined, browser: Worker | undefined, owner: Client | undefined;
  try {
    await Promise.race([ready.promise, serving]);
    await box.start();
    const [a, b] = pipePair();
    void box.serve(b, { console: true });
    owner = await Client.open(a, { ...context(id, root), me: root, box: { id, key: daemon.pub }, name: "this computer", own: true });

    // Only the original setup knows the first key. A new device cannot use this route.
    const initial = encodeLetNote({
      target: hex(root.party.id), public: publicBytes(first.pub), requestId: random(32), token: random(32),
      expires: Date.now() + 300_000, label: "Firefox on Linux",
    });
    await rpc.bootstrap(initial, await sign(root, "bootstrap let", utf8.encode(initial)));
    await owner.addDevice(first.pub, "Firefox on Linux");

    // Publish a real signed binding so the new browser must discover and verify the host.
    const post = async (op: string, data: unknown) => {
      const res = await fetch(`${origin}/name/${name}/${op}`, {
        method: "POST", body: JSON.stringify(data), headers: { "content-type": "application/json" },
      });
      await res.body?.cancel();
      assert(res.ok, `${op} failed with status ${res.status}`);
    };
    const claim = await claimOf({ name, relay: origin, device: first.pub, deviceName: "Firefox on Linux", until: Date.now() + 300_000 });
    await post("claim", claim);
    const recovery = await newRecovery(origin, name);
    await post("bind", await signBind(first.party, {
      origin, name, n: 1, claimDigest: claim.claimDigest, box: pub, relay: origin, recovery: recovery.pub,
    }));
    link = linkRelay(origin, daemon, pub, id, (pipe, m1) => box.serve(pipe, { m1 }), undefined, (m1) => box.allowM1(m1));

    browser = new Worker(new URL("./fixtures/connect-browser.ts", import.meta.url), { type: "module" });
    const pending = receive(browser, "connecting");
    browser.postMessage({ origin, name });
    const shown = await pending;
    assert(shown.at === "connecting");
    const review = await openBrowserRequest(root, shown.request);
    assertEquals([review.name, review.relay, review.code], [name, origin, shown.code]);
    assertEquals([...logs.roster.devices.keys()], [first.id]);
    const bootstrap = await sign(root, "bootstrap let", utf8.encode(review.text));
    await assertRejects(() => rpc.bootstrap(review.text, bootstrap), "empty roster");

    const open = receive(browser, "open");
    const device = await owner.enrollBrowser(review.text, owner.roster.after, rpc);
    assertEquals(await open, { at: "open", box: id, device, members: 2, workspace: name, pending: false });
    const roster = (await door.reading()).roster;
    assertEquals(roster.devices.get(first.id)?.name, "Firefox on Linux");
    assertEquals(roster.devices.get(device)?.name, "Firefox on Linux 2");
    assertEquals(roster.devices.get(device)?.by, id);
    await assertRejects(() => owner!.enrollBrowser(review.text, owner!.roster.after, rpc), "already used");
    assertEquals(logs.roster.devices.size, 2);
  } finally {
    browser?.terminate();
    owner?.close();
    link?.stop();
    box.close();
    stop.abort();
    await serving;
    await http.shutdown();
    await door.shutdown();
    door.close();
    await logs.close();
    Object.assign(clock, before);
    await Deno.remove(dir, { recursive: true });
  }
});
