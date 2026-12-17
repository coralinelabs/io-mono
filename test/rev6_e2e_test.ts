import { boxKeys, letTarget, provision, type Saved } from "../app/src/link.ts";
import * as store from "../app/src/store.ts";
import { claimOf, type Handoff, knockOf, openOffer, sealOffer } from "../src/core/setup.ts";
import { BoxServer } from "../src/box/box.ts";
import { Logs } from "../src/box/logs.ts";
import { type Admission, Pairing } from "../src/box/pairing.ts";
import { linkRelay, wsUrl } from "../src/box/relaylink.ts";
import { b64, equal, random, unb64, utf8 } from "../src/core/bytes.ts";
import { connect, Held, openSocket, type Pipe, REVISION, socketPipe } from "../src/core/channel.ts";
import { DenoSocket } from "../src/core/ws.ts";
import { Client, type ClientOptions } from "../src/core/client.ts";
import { type GrantAction, IntentJournal, signGrant } from "../src/core/door_auth.ts";
import { FLIGHT_M4, FLIGHT_R1, InitiatorHandshake, LAST_BYTES, R1_BYTES, R2_BYTES, R3_BYTES } from "../src/core/handshake.ts";
import { type BoxPublic, certify, generate, type Identity, publicBytes, sign } from "../src/core/keys.ts";
import { type Body, parseStatement, statement } from "../src/core/log.ts";
import {
  type BoundHead,
  NAME_POST_MAX,
  type NameEvent,
  newRecovery5,
  recoveryKeypair5,
  signBind,
  signRecover,
  verifyNameHistory,
} from "../src/core/names5.ts";
import { encodeLetNote } from "../src/core/note.ts";
import { isSealed } from "../src/core/seal.ts";
import { hash2, kdf2, SIZE } from "../src/core/suite.ts";
import { unwrapDek, validateVaultRecord } from "../src/core/vault5.ts";
import { decodeSignedGrant, encodeSignedGrant, grantArgs, type SignedGrantWire, stopText } from "../src/core/wire.ts";
import { doorClient, serveDoor } from "../src/door/socket.ts";
import { clock, Door } from "../src/exec/door.ts";
import { Keeper } from "../src/exec/secrets.ts";
import { readState, replaceFile } from "../src/exec/state.ts";
import { Vault } from "../src/exec/vault.ts";
import { WAITS } from "../src/relay/exchange.ts";
import type { NameRec } from "../src/relay/names.ts";
import { Relay } from "../src/relay/relay.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";

// Type declarations for the browser-only branch of store.ts. This test uses its memory branch.
declare global {
  interface IDBDatabase {
    objectStoreNames: Iterable<string>;
    deleteObjectStore(name: string): void;
    createObjectStore(name: string): unknown;
    close(): void;
    onclose: (() => void) | null;
    onversionchange: (() => void) | null;
    transaction(name: string, mode: "readonly" | "readwrite"): {
      objectStore(name: string): {
        get(key: string): { result: unknown; onsuccess: (() => void) | null };
        put(value: unknown, key: string): unknown;
        delete(key: string | object): unknown;
      };
      error: Error | null;
      oncomplete: (() => void) | null;
      onerror: (() => void) | null;
      onabort: (() => void) | null;
      abort(): void;
    };
  }
  const indexedDB: {
    open(name: string, version: number): {
      result: IDBDatabase;
      error: Error | null;
      onupgradeneeded: (() => void) | null;
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      onblocked: (() => void) | null;
    };
  };
  const IDBKeyRange: { bound(lower: string, upper: string): object };
  interface Navigator {
    storage?: { persist?: () => Promise<boolean> };
  }
}

const flip = (data: Uint8Array) => {
  const changed = data.slice();
  changed[changed.length - 1] ^= 1;
  return changed;
};

async function within<T>(work: Promise<T>, label: string, ms = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms)),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function until(read: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = performance.now() + 6_000;
  while (!await read()) {
    assert(performance.now() < deadline, `timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const rowOf = async (path: string, id: Uint8Array) =>
  (await readState<(Admission & { committed?: true })[]>(path))?.find((row) => row.requestId === b64(id));

async function credentials(me: Identity, saved: Saved) {
  return {
    channelKey: await store.reveal("channel", me.id, saved.channel, saved.boxId),
    doorKeyD: await store.reveal("door", me.id, saved.door, saved.boxId),
    vaultSecretV: await store.reveal("vault", me.id, saved.vault, saved.boxId),
  };
}

async function makeNote(me: Identity, at: Pick<Saved, "box" | "boxId" | "relay">, label: string) {
  const token = random(32), requestId = random(32), target = letTarget(at.boxId);
  const text = encodeLetNote({
    target,
    requestId,
    expires: Date.now() + 300_000,
    label,
    public: publicBytes(me.pub),
    token,
  });
  const saved = await provision(me, at, token, requestId);
  const tokenText = b64(token);
  token.fill(0);
  return { text, target, requestId, tokenText, saved, keys: await credentials(me, saved) };
}

async function json<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(
    url,
    body === undefined ? undefined : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const text = await response.text();
  assert(response.ok, `${new URL(url).pathname}: ${response.status} ${text}`);
  return JSON.parse(text);
}

Deno.test("Revision 6 over loopback HTTP, WebSockets, and the Door socket", async (t) => {
  assertEquals(REVISION, 6);
  store.useMemory();
  const [root, daemon, first, newcomer, spare] = await Promise.all(Array.from({ length: 5 }, () => generate()));
  const box: BoxPublic = { root: root.pub, key: daemon.pub, cert: await certify(root, daemon.pub) };
  using scratch = {
    dir: await Deno.makeTempDir({ prefix: "io-rev5-" }),
    [Symbol.dispose]() {
      Deno.removeSync(this.dir, { recursive: true });
    },
  };
  const { dir } = scratch;
  const boxDir = `${dir}/box`, doorDir = `${dir}/door`, socketPath = `${dir}/door.sock`;
  const vaultPath = `${doorDir}/vault.json`, intentsPath = `${doorDir}/intents.json`;
  const admissionsPath = `${boxDir}/admissions.json`;
  const pkg = utf8.encode("revision 6 fixture package");
  const relay = new Relay({
    local: true,
    pkg,
    names: (key) => ({
      get: () => readState<NameRec>(`${dir}/${key}.json`),
      put: (value) => replaceFile(`${dir}/${key}.json`, value),
    }),
  });
  const acceptRequests: number[] = [];
  const http = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req, info) => {
    const response = await relay.handle(req, info);
    if (new URL(req.url).pathname.startsWith("/a/")) acceptRequests.push(response.status);
    return response;
  });
  const origin = `http://127.0.0.1:${http.addr.port}`, address = { relay: origin, box, boxId: root.id };
  const clients: Client[] = [], pipes: Pipe[] = [], sessions: Promise<void>[] = [];
  let denied = 0, signedByDaemon = 0;
  const proofs: string[] = [];
  const originalSign = crypto.subtle.sign, originalSend = DenoSocket.prototype.send;
  const originalUptime = clock.up, originalWait = WAITS.accept;
  const originalBoot = clock.boot;
  const started = performance.now();
  // Supply the host inputs without --allow-run or --allow-sys. The Door still derives and signs its boot marker.
  const hostBoot = crypto.randomUUID();
  clock.boot = () => Promise.resolve(hostBoot);
  clock.up = () => 3_600_000 + Math.floor(performance.now() - started);
  crypto.subtle.sign = function (algorithm, key, data) {
    if (key === daemon.party.sign.rsa) signedByDaemon++;
    return originalSign.call(this, algorithm, key, data);
  };
  // (the box's sockets are Io's own client's, src/core/ws.ts)
  DenoSocket.prototype.send = function (data: Parameters<DenoSocket["send"]>[0]) {
    if (this.url === `${wsUrl(origin)}/box/${root.id}` && typeof data === "string" && data.startsWith('{"box":')) {
      proofs.push(data);
    }
    return originalSend.call(this, data);
  };

  let logs: Logs | undefined, door: Door | undefined, server: BoxServer | undefined;
  let link: ReturnType<typeof linkRelay> | undefined;
  let doorListener: { stop: AbortController; done: Promise<void> } | undefined;
  const stopDoorListener = async () => {
    doorListener?.stop.abort();
    await doorListener?.done;
    doorListener = undefined;
  };
  try {
    await Deno.mkdir(boxDir);
    logs = await Logs.create(boxDir, box);
    const records = logs;
    door = await Door.open({ logs: boxDir, own: doorDir, boxId: root.id, root: root.pub, key: root });
    const execDoor = door;
    const authority = door.authority;
    assert(authority);
    const rpc = doorClient(socketPath);
    const modelRpc = rpc.model;
    assert(modelRpc);
    const openVault = () => Vault.open({ path: vaultPath, boxId: root.id, root, bootId: execDoor.bootId });
    let vault = await openVault();
    let stoppedLead = 0, modelSets = 0;
    let model: { to: string; n: number; by: string; at: number } | undefined;
    const startDoorListener = async () => {
      const keeper = await Keeper.open({
        key: root,
        boxId: root.id,
        store: vault,
        reading: () => execDoor.reading(),
        authority,
      });
      execDoor.onDeviceRemoval = (roster) =>
        vault.review(new Map([...roster.devices].map(([id, member]) => [id, member.key])));
      const stop = new AbortController();
      const ready = Promise.withResolvers<void>();
      const done = serveDoor(execDoor, socketPath, {}, ready.resolve, stop.signal, {
        keeper,
        end: () => Promise.resolve(++stoppedLead),
        // This fixture supplies a local model sink. The real socket, Door and Authority judge its grant first.
        model: async (req) => {
          if (typeof req.set === "string") {
            const stated = await execDoor.modelStated(req.set);
            assert(stated?.fresh && stated.in && stated.current);
            const { s } = stated;
            assertEquals(s.to, "trial");
            modelSets++;
            model = { to: s.to, n: s.n, by: s.by, at: s.at };
          }
          return model ? { ok: model } : {};
        },
      });
      doorListener = { stop, done };
      await within(Promise.race([ready.promise, done]), "Door listener");
    };
    await startDoorListener();

    // Fixture setup is the computer's initial enrollment path.
    const owner = await makeNote(first, address, "First browser");
    await rpc.bootstrap(owner.text, await sign(root, "bootstrap let", utf8.encode(owner.text)));
    const pairing = new Pairing(boxDir);
    await pairing.stage(await rpc.admission(first.pub, b64(owner.requestId)));
    const initial = await statement(root, root.id, {
      type: "device.add",
      key: first.pub,
      name: "First browser",
      after: records.roster.after,
      requestId: b64(owner.requestId),
    });
    await records.append("box", { kind: "computer" }, initial.text, initial.sig);

    const acceptedGrants: GrantAction[] = [];
    const retry = async (grant: SignedGrantWire, args = unb64(grant.argsDigest)) =>
      encodeSignedGrant(
        await signGrant(first.party, owner.keys.doorKeyD, {
          ...decodeSignedGrant(grant, grant.action),
          expiresMs: grant.expiresMs - 1,
          argsDigest: args,
        }),
      );
    const noMac = (grant: SignedGrantWire) => ({ ...grant, mac: b64(new Uint8Array(SIZE.hash)) });
    const wrongSig = (grant: SignedGrantWire) => ({ ...grant, sig: b64(flip(unb64(grant.sig))) });
    let forwarded: { envelope: string; admission: Admission } | undefined, newcomerM4: (() => void) | undefined;
    const boxServer = server = new BoxServer(daemon, records, {
      ...rpc,
      async authorize(device, frame) {
        const grant = frame.grant;
        assert(grant);
        await assertRejects(() => rpc.authorize(device, { ...frame, grant: noMac(grant) }), "invalid grant MAC");
        await assertRejects(
          () => rpc.authorize(device, { ...frame, grant: wrongSig(grant) }),
          "invalid grant signature",
        );
        await rpc.authorize(device, frame);
        const body = parseStatement(frame.text);
        assert(body?.type === "decide" || body?.type === "device.add");
        const next: Body = body.type === "decide" ? { ...body, at: body.at + 1 } : { ...body, name: "Another label" };
        const changed = await statement(first, root.id, next);
        const replay = await retry(grant, await grantArgs(grant.action, utf8.encode(changed.text)));
        await assertRejects(
          () => rpc.authorize(device, { ...frame, ...changed, grant: replay }),
          "unavailable challenge",
        );
        acceptedGrants.push(grant.action);
      },
      async model(q) {
        if (typeof q.set !== "string") return await modelRpc(q);
        const grant = q.grant as SignedGrantWire;
        assert(grant);
        assertEquals((await modelRpc({ ...q, grant: noMac(grant) })).refused, "invalid grant MAC");
        assertEquals((await modelRpc({ ...q, grant: wrongSig(grant) })).refused, "invalid grant signature");
        const answer = await modelRpc(q);
        assert(answer.ok, JSON.stringify(answer));
        assertEquals((await modelRpc({ ...q, grant: await retry(grant) })).refused, "unavailable challenge");
        assertEquals((await modelRpc(q)).refused, "model intent already accepted");
        acceptedGrants.push("model");
        return answer;
      },
      async let(device, frame) {
        const { request, purpose, envelope, grant } = frame;
        assert(isSealed({ request, purpose, envelope }, "let-note"));
        await assertRejects(() => rpc.let(device, { ...frame, grant: noMac(grant) }), "invalid grant MAC");
        await assertRejects(() => rpc.let(device, { ...frame, grant: wrongSig(grant) }), "invalid grant signature");
        const row = await rpc.let(device, frame);
        const replay = await retry(grant);
        await assertRejects(() => rpc.let(device, { ...frame, grant: replay }), "unavailable challenge");
        assertEquals(await rpc.let(device, frame), row); // Lost-reply retry returns the same durable receipt.
        acceptedGrants.push("let");
        forwarded = { envelope: JSON.stringify(frame), admission: row };
        return row;
      },
    }, { workspace: true });
    await boxServer.start();

    let spliceMismatch = false;
    const routed: boolean[] = [];
    link = linkRelay(
      origin,
      daemon,
      box,
      root.id,
      (pipe, m1) => {
        let firstFrame = true;
        const task = boxServer.serve({
          ...pipe,
          async next() {
            const frame = await pipe.next();
            if (!firstFrame || !frame) return frame;
            firstFrame = false;
            routed.push(equal(frame, m1));
            return spliceMismatch ? flip(frame) : frame;
          },
          send(frame) {
            if (frame[0] === REVISION && frame[1] === FLIGHT_M4 && frame.length === LAST_BYTES) newcomerM4?.();
            pipe.send(frame);
          },
        }, { m1 });
        sessions.push(task);
        return task;
      },
      undefined,
      async (m1) => {
        const ok = await boxServer.allowM1(m1);
        if (!ok) denied++;
        return ok;
      },
    );

    const dialPipe = async (route = "d") => {
      const pipe = socketPipe(await openSocket(`${wsUrl(origin)}/${route}/${root.id}`, 3_000));
      pipes.push(pipe);
      return pipe;
    };
    // A device's pairing as it stands: its key moves on at every connection, so each dial asks for it anew.
    const options = (me: Identity, keys: Awaited<ReturnType<typeof credentials>>, pairing: Held): ClientOptions => ({
      me,
      box: { id: root.id, key: daemon.pub },
      name: me === first ? "First browser" : "New browser",
      rootFp: root.party.fp,
      role: "device",
      slot: me.party.id,
      letTarget: letTarget(root.id),
      ...keys,
      ...pairing.dial(),
    });
    const browser = async (opts: ClientOptions, trace?: { out: Uint8Array[]; in: Uint8Array[] }) => {
      const pipe = await dialPipe("c");
      const client = await Client.open(
        trace
          ? {
            ...pipe,
            send(frame) {
              trace.out.push(frame.slice());
              pipe.send(frame);
            },
            async next() {
              const frame = await pipe.next();
              if (frame) trace.in.push(frame.slice());
              return frame;
            },
          }
          : pipe,
        opts,
      );
      clients.push(client);
      return client;
    };
    const ownerPairing = new Held(owner.keys.channelKey);
    const ownerOpts = () => options(first, owner.keys, ownerPairing);
    const trace = { out: [] as Uint8Array[], in: [] as Uint8Array[] };
    let client!: Client;
    await t.step("relay registration, pre-accept gate, four-flight channel and signed stop", async () => {
      await until(async () => {
        const response = await fetch(`${origin}/key/${root.id}`);
        await response.body?.cancel();
        return response.ok;
      }, "box registration");
      assertEquals(await boxKeys(origin, root.id), box);
      assertEquals(proofs.length, 1);
      assertEquals(Object.keys(JSON.parse(proofs[0])), ["box", "sig"]);
      assert(utf8.encode(proofs[0]).length >= 28_000 && utf8.encode(proofs[0]).length <= 29_000);

      // Limit only the relay's wait for rejected dials. The gate, signing, and WebSocket upgrade are real.
      const rejectDial = async (frame: Uint8Array) => {
        const attempts = acceptRequests.length, signatures = signedByDaemon, refusals = denied;
        const pipe = await dialPipe();
        WAITS.accept = 500;
        try {
          pipe.send(frame);
          assertEquals(await within(pipe.next(), "gate rejection"), null);
          assertEquals(pipe.ended?.()?.code, 4504);
        } finally {
          WAITS.accept = originalWait;
        }
        assertEquals(denied, refusals + 1);
        assertEquals(acceptRequests.length, attempts);
        assertEquals(signedByDaemon, signatures);
      };
      const freshM1 = async () => {
        const { state, first: m1 } = await InitiatorHandshake.start({
          ...ownerOpts(),
          me: first.party,
          peer: publicBytes(daemon.pub),
          resume: false,
        });
        state.abort();
        return m1;
      };
      const m1 = await freshM1();
      assertEquals(m1.length, 11_120);
      await rejectDial(flip(m1));
      assertEquals(acceptRequests, []);

      client = await browser(ownerOpts(), trace);
      assertEquals(acceptRequests, [101]);
      // A device's first exchange is a full one: its first flight, the reply in four parts, the answer in three, the last flight.
      assertEquals(trace.out.slice(0, 4).map((frame) => [...frame.slice(0, 2)]), [[6, 1], [6, 0x30], [6, 0x31], [6, 0x32]]);
      assertEquals(trace.in.slice(0, 5).map((frame) => [...frame.slice(0, 2)]), [[6, 0x20], [6, 0x21], [6, 0x22], [6, 0x23], [6, 5]]);
      for (const frame of [...trace.in.slice(0, 5), ...trace.out.slice(0, 4)]) assert(frame.length <= 12_000);
      assertEquals([...trace.out.slice(0, 4), ...trace.in.slice(0, 5)].reduce((n, frame) => n + frame.length, 0), 83_181);
      // The pairing's key has moved on at both ends, and the note's key is kept by neither.
      const moved = await rowOf(admissionsPath, owner.requestId);
      assert(moved?.channel === b64(ownerPairing.key) && moved.channel !== b64(owner.keys.channelKey));
      assert(moved.chain?.n === 1 && moved.chain.full > 0 && !moved.chain.next);
      await rejectDial(trace.out[0]);

      spliceMismatch = true;
      const signatures = signedByDaemon;
      try {
        const pipe = await dialPipe();
        pipe.send(await freshM1());
        assertEquals(await within(pipe.next(), "splice mismatch"), null);
        assertEquals(pipe.ended?.()?.code, 4401);
      } finally {
        spliceMismatch = false;
      }
      assertEquals(acceptRequests, [101, 101]);
      assertEquals(routed, [true, true]);
      assertEquals(signedByDaemon, signatures + 1, "only the relay accept was signed");

      const message = "Revision five loopback message";
      const hash = await client.say(message);
      await until(() => client.entries.chat.some((e) => e.hash === hash), "chat sync");
      const entry = client.entries.chat.find((e) => e.hash === hash)!;
      assert(entry.body.type === "say" && entry.body.text === message);
      assertEquals(unb64(entry.hash).length, 64);
      assertEquals(entry.hash, b64(await hash2(utf8.encode(entry.raw))));
      assert(trace.out.slice(4).every((frame) => !new TextDecoder().decode(frame).includes(message)));

      const stop = await client.stop("lead");
      await until(() => client.entries.chat.some((e) => e.hash === stop), "stop sync");
      const stopped = client.entries.chat.find((e) => e.hash === stop)?.body;
      assert(stopped?.type === "stop" && stopped.target === "lead");
      assertEquals(stoppedLead, 1);
      // The same device again: a resumed exchange, four short flights under the key the first one left.
      const second = { out: [] as Uint8Array[], in: [] as Uint8Array[] }, before = b64(ownerPairing.key), dialed = await dialPipe();
      const ch = await connect({
        ...dialed,
        send: (frame) => (second.out.push(frame.slice()), dialed.send(frame)),
        next: async () => {
          const frame = await dialed.next();
          if (frame) second.in.push(frame.slice());
          return frame;
        },
      }, ownerOpts());
      try {
        assertEquals(second.out.slice(0, 2).map((frame) => [frame[1], frame.length]), [[FLIGHT_R1, R1_BYTES], [0x43, R3_BYTES]]);
        assertEquals(second.in.slice(0, 2).map((frame) => [frame[1], frame.length]), [[0x42, R2_BYTES], [0x44, LAST_BYTES]]);
        assertEquals(R1_BYTES + R2_BYTES + R3_BYTES + LAST_BYTES, 6_803);
        const again = await rowOf(admissionsPath, owner.requestId);
        assert(again?.channel === b64(ownerPairing.key) && again.channel !== before);
        assert(again.chain?.n === 2 && again.chain.full === moved.chain.full && !again.chain.next);
        await ch.send({ t: "ready" });
        assert((await within(ch.recv(), "box hello") as { t: string }).t === "hello");
        const nonce = b64(random(SIZE.id)), sig = await sign(first, "stop", stopText(root.id, "lead", nonce));
        for (
          const [i, change] of [{ target: "lead/other", sig }, { target: "lead", sig: b64(flip(unb64(sig))) }].entries()
        ) {
          await ch.send({ t: "stop", id: i + 1, nonce, ...change });
          const answer = await within(ch.recv(), "invalid stop response") as { t: string; id: number; message: string };
          assertEquals([answer.t, answer.id], ["error", i + 1]);
          assertEquals(answer.message, "invalid or repeated stop request");
        }
      } finally {
        ch.close();
      }
      assertEquals(stoppedLead, 1);
    });
    assert(client, "the browser must connect before testing authorization");

    const joining = await makeNote(newcomer, address, "New browser");
    let joined!: Client;
    await t.step("Door grants, sealed enrollment and durable commit before M4", async () => {
      const request = await client.ask(":", undefined, { sudo: true });
      assert(request);
      await until(() => client.chat.requests.has(request), "approval request sync");
      assert(await client.decide(request, true));
      assert(records.roster.decisions.get(request)?.run);
      const reply = await client.model({ trial: true });
      assert(reply.ok, JSON.stringify(reply));
      assertEquals(modelSets, 1);

      assert(joining.text.startsWith("io-let5."));
      await client.submitLetNote(joining.text, joining.target);
      assert(forwarded);
      assert(!forwarded.envelope.includes(joining.text) && !forwarded.envelope.includes(joining.tokenText));
      assertEquals(Object.keys(forwarded.admission).sort(), ["channel", "deviceFp", "expires", "public", "requestId"]);
      assertEquals(forwarded.admission.channel, b64(joining.keys.channelKey));
      const staged = await rowOf(admissionsPath, joining.requestId);
      assert(staged && !staged.committed);
      const doorData = await Deno.readTextFile(intentsPath);
      const state = JSON.parse(doorData) as { journal: string; enrollments: (Admission & { door: string })[] };
      const row = state.enrollments.find((e) => e.requestId === b64(joining.requestId));
      assertEquals(row?.door, b64(joining.keys.doorKeyD));
      assert(!doorData.includes(joining.tokenText) && !doorData.includes(joining.text));
      assert(records.roster.devices.has(newcomer.id), "the sealed note must lead to a signed device.add");
      assertEquals(acceptedGrants, ["decide.allow", "model", "let", "device.add"]);
      const journal = await IntentJournal.fromJSONL(state.journal);
      assertEquals(journal.toJSONL().trim().split("\n").map((line) => JSON.parse(line).action), acceptedGrants);

      let committedAtM4 = false;
      newcomerM4 = () => {
        const rows = JSON.parse(Deno.readTextFileSync(admissionsPath)) as (Admission & { committed?: true })[];
        const boxLog = Deno.readTextFileSync(`${boxDir}/box.log`);
        // (and the pairing's next key, beside the note's: the newcomer keeps it as soon as this flight reaches it)
        committedAtM4 = rows.some((r) => r.requestId === b64(joining.requestId) && r.committed === true && r.chain?.next?.length === 1 &&
          r.channel === b64(joining.keys.channelKey)) &&
          boxLog.includes(b64(joining.requestId)) && boxLog.includes(newcomer.pub.sign);
      };
      const joiningPairing = new Held(joining.keys.channelKey);
      joined = await browser(options(newcomer, joining.keys, joiningPairing));
      newcomerM4 = undefined;
      assert(committedAtM4, "the admission, device.add and the pairing's next key must be durable before M4");
      const kept = await rowOf(admissionsPath, joining.requestId);
      assert(kept?.channel === b64(joiningPairing.key) && kept.chain?.n === 1 && !kept.chain.next);
      assertEquals(joined.roster.devices.get(newcomer.id)?.name, "New browser");
      assertEquals(joined.roster.devices.get(newcomer.id)?.by, first.id);
      for (const entry of Deno.readDirSync(boxDir)) {
        if (!entry.isFile) continue;
        const data = await Deno.readTextFile(`${boxDir}/${entry.name}`);
        for (
          const secret of [
            owner.keys.doorKeyD,
            joining.keys.doorKeyD,
            owner.keys.vaultSecretV,
            joining.keys.vaultSecretV,
          ]
        ) {
          assert(!data.includes(b64(secret)), `browser-only credential found in ${entry.name}`);
        }
        assert(!data.includes(joining.text) && !data.includes(joining.tokenText));
      }
    });
    assert(joined, "the newcomer must join before testing revocation");

    await t.step("symmetric vault writes, cold unlock and rotation after revocation", async () => {
      await until(async () => {
        const record = await readState<{ wraps: unknown[] }>(vaultPath);
        return record?.wraps.length === 2;
      }, "both browsers register vault wraps");
      const getRecord = async () => {
        const text = await Deno.readTextFile(vaultPath);
        const record = validateVaultRecord(JSON.parse(text), root.party.fp);
        assertEquals(record.v, 5);
        assertEquals(Object.keys(JSON.parse(text)).sort(), ["box", "data", "epoch", "v", "wraps"]);
        assertEquals(Object.keys(record.data).sort(), ["ct", "salt"]);
        for (const wrap of record.wraps) assertEquals(Object.keys(wrap).sort(), ["ct", "deviceFp", "salt"]);
        return record;
      };
      const held = {
        kept: [{
          name: "FIXTURE_TOKEN",
          request: b64(random(SIZE.hash)),
          device: first.id,
          at: Date.now(),
          value: "private fixture secret value",
        }],
        taken: [],
      };
      await vault.save(held);
      const before = await getRecord();
      await vault.save(held);
      const again = await getRecord();
      assertEquals(again.epoch, before.epoch);
      assert(again.data.salt !== before.data.salt && again.data.ct !== before.data.ct);
      const raw = await Deno.readTextFile(vaultPath);
      assert(!raw.includes(held.kept[0].value) && !raw.includes(root.pub.sign) && !raw.includes(root.pub.agree));
      assertEquals(
        again.wraps.map((wrap) => wrap.deviceFp).sort(),
        [b64(first.party.fp), b64(newcomer.party.fp)].sort(),
      );

      const oldWrap = again.wraps.find((wrap) => wrap.deviceFp === b64(newcomer.party.fp))!;
      const oldDek = await unwrapDek(
        root.party.fp,
        unb64(again.epoch),
        newcomer.party.fp,
        joining.keys.vaultSecretV,
        oldWrap,
      );
      joined.close();
      client.close();
      await stopDoorListener();
      vault = await openVault();
      assert(vault.locked);
      await assertRejects(() => vault.load());
      await startDoorListener();
      client = await browser(ownerOpts());
      await client.attest();
      await until(() => !vault.locked, "surviving browser unlocks the cold vault");
      assertEquals((await vault.load()).kept, held.kept);

      assert(await client.removeDevice(newcomer.id));
      assert(!(await execDoor.reading()).roster.devices.has(newcomer.id));
      const rotated = await getRecord();
      assert(rotated.epoch !== again.epoch);
      assertEquals(rotated.wraps.map((wrap) => wrap.deviceFp), [b64(first.party.fp)]);
      await assertRejects(() => rpc.vaultKey(newcomer.id), "not in the Door's roster");
      await assertRejects(() =>
        unwrapDek(root.party.fp, unb64(rotated.epoch), newcomer.party.fp, joining.keys.vaultSecretV, oldWrap)
      );
      const newDek = await unwrapDek(
        root.party.fp,
        unb64(rotated.epoch),
        first.party.fp,
        owner.keys.vaultSecretV,
        rotated.wraps[0],
      );
      assert(!equal(oldDek, newDek), "rotation must replace the DEK");
      oldDek.fill(0);
      newDek.fill(0);
      assertEquals((await vault.load()).kept, held.kept);
      for (const file of Deno.readDirSync(doorDir)) {
        if (!file.isFile || file.name === "intents.json") continue;
        const text = await Deno.readTextFile(`${doorDir}/${file.name}`);
        assert(!text.includes(held.kept[0].value), `plaintext vault copy in ${file.name}`);
      }
    });

    await t.step("split rec6 HTTP claim, the package for a setup under way, a sealed answer, the device's own bind and SLH-DSA recovery", async () => {
      const name = "loopback-test", path = `${origin}/name/${name}`;
      // the setup note: the device's public key, and nothing secret; the claim, two hashes and a time
      const note: Handoff = { name, relay: origin, device: first.pub, deviceName: "the test's browser", until: Date.now() + 300_000 };
      const claim = await claimOf(note);
      const recovery = await newRecovery5(origin, name);
      // the package, for a name whose setup is under way: asked for by its name, and nothing signed
      const pkgUrl = `${origin}/io.tgz?name=${name}&setup=1`;
      const early = await fetch(pkgUrl);
      await early.body?.cancel();
      assertEquals(early.status, 403, "no package before the name is claimed");
      await json(`${path}/claim`, claim);
      const claimed = await json<{ head: { state: string; v: number; claimDigest: string } }>(path);
      assertEquals([claimed.head.state, claimed.head.v, claimed.head.claimDigest], ["claimed", 5, claim.claimDigest]);
      const download = await fetch(pkgUrl);
      assertEquals(download.status, 200);
      assert(equal(new Uint8Array(await download.arrayBuffer()), pkg));

      // the computer's answer: a first key made there, sealed to the device's key, left with the note's knock
      const token = random(SIZE.secret), requestId = random(SIZE.id), about = { origin, name, claimDigest: claim.claimDigest };
      const sealed = await sealOffer(note.device, about, { box, relay: origin, requestId, token });
      const left = await json<{ digest: string }>(`${path}/offer`, { claimDigest: claim.claimDigest, knock: b64(await knockOf(note)), sealed: b64(sealed) });
      // the device reads it, opens it with its private key, and comes to the computer's keys
      const kept = await json<{ sealed: string }>(`${path}/offer/${left.digest}`);
      const opened = await openOffer(first.party, about, unb64(kept.sealed));
      assert(opened && equal(opened.token, token) && equal(opened.requestId, requestId));
      assertEquals(opened.box, box);
      const saved = await provision(first, { relay: opened.relay, box: opened.box, boxId: root.id }, opened.token, opened.requestId);
      opened.token.fill(0);
      assertEquals(saved.boxId, root.id);
      const provisioned = await credentials(first, saved);
      assertEquals(provisioned.vaultSecretV.length, SIZE.secret);
      assert(!equal(provisioned.vaultSecretV, new Uint8Array(SIZE.secret)));
      assert(!equal(provisioned.vaultSecretV, await kdf2(token, provisioned.doorKeyD, "io/5 pair vault", SIZE.secret)));
      token.fill(0);

      // the name's first entry, signed by the device itself
      const pins = { devicePub: first.pub, firstRecovery: recovery.pub };
      const bind = await signBind(first.party, {
        origin,
        name,
        n: 1,
        claimDigest: claim.claimDigest,
        box,
        relay: origin,
        recovery: recovery.pub,
      });
      const bindSize = utf8.encode(JSON.stringify(bind)).length;
      // The production bind includes the device's public key as well as the certified box and bind signature.
      assert(bindSize >= 35_000 && bindSize <= 37_000 && bindSize <= NAME_POST_MAX, `bind was ${bindSize} bytes`);
      const bound = await json<{ head: BoundHead; digest: string }>(`${path}/bind`, bind);
      const getHead = async () => {
        const record = await json<{ head: BoundHead }>(path);
        assert(record.head.v === 5 && record.head.state === "bound");
        return record.head;
      };
      const load = (digest: string) => json<NameEvent>(`${path}/event/${digest}`);
      const head = await getHead();
      assertEquals(head.firstDigest, bound.digest);
      assertEquals(await load(head.firstDigest), bind);
      const verified = await verifyNameHistory(origin, name, head, load, pins);
      assertEquals(verified?.box, box);
      assertEquals(await verifyNameHistory(origin, name, head, load, { devicePub: newcomer.pub }), undefined, "another device's pin");

      const replacement = { root: newcomer.pub, key: spare.pub, cert: await certify(newcomer, spare.pub) };
      const recoveryKey = await recoveryKeypair5(recovery.code, origin, name);
      try {
        const event = await signRecover(recoveryKey.secretKey, {
          origin,
          name,
          n: 2,
          after: head.tipDigest,
          box: replacement,
          relay: origin,
        });
        const size = utf8.encode(JSON.stringify(event)).length;
        assert(size >= 60_000 && size <= 62_000 && size <= NAME_POST_MAX, `recover was ${size} bytes`);
        const result = await json<{ digest: string }>(`${path}/recover`, event);
        const recovered = await getHead();
        assertEquals(recovered.tipDigest, result.digest);
        assertEquals(await load(result.digest), event);
        const history = await verifyNameHistory(origin, name, recovered, load, pins);
        assertEquals(history?.box, replacement);
        assertEquals(history?.holds, recovery.pub);
        assertEquals((await Deno.stat(`${dir}/${name}.json`)).size < 8192, true);
        const rows = [...Deno.readDirSync(dir)].filter((row) => row.name.startsWith(`${name}.event.`));
        assertEquals(rows.length, 2);
      } finally {
        recoveryKey.secretKey.fill(0);
      }
    });
  } finally {
    for (const client of clients) client.close();
    for (const pipe of pipes) pipe.close();
    link?.stop();
    server?.close();
    relay.close();
    await http.shutdown();
    await Promise.allSettled(sessions);
    await stopDoorListener();
    door?.close();
    await logs?.close();
    crypto.subtle.sign = originalSign;
    DenoSocket.prototype.send = originalSend;
    clock.up = originalUptime;
    clock.boot = originalBoot;
    WAITS.accept = originalWait;
  }
});
