// A pairing's key moves on at every connection of its device (SPEC §3). These are the ways that can go wrong between
// the two ends, against the box's real record (admissions.json) and its real gate: a flight lost on either side of
// the moment a key is kept, a box started again in between, a record that cannot be written, and what the record
// refuses to read.
import { type Admission, Pairing } from "../src/box/pairing.ts";
import { BoxServer } from "../src/box/box.ts";
import { Logs } from "../src/box/logs.ts";
import { b64, random } from "../src/core/bytes.ts";
import { connect, type Pipe, pipePair, RESUME_FOR_MS, ResumeRefused } from "../src/core/channel.ts";
import { FLIGHT_M4, FLIGHT_R1, FLIGHT_R4, LAST_BYTES } from "../src/core/handshake.ts";
import type { Identity } from "../src/core/keys.ts";
import { replaceFile } from "../src/exec/state.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { admission, memoryBox, quietDoor } from "./boxworld.ts";
import { context, held, TEST_CONSOLE_KEY } from "./world.ts";

type Row = Admission & { committed?: true };
type World = Awaited<ReturnType<typeof memoryBox>>;
const rows = async (w: { logs: Logs }): Promise<Row[]> => JSON.parse(await Deno.readTextFile(`${w.logs.dir}/admissions.json`));
const rowOf = async (w: { logs: Logs }, me: Identity) => (await rows(w)).find((r) => r.deviceFp === me.fp)!;
const isLast = (frame: Uint8Array) => frame.length === LAST_BYTES && (frame[1] === FLIGHT_M4 || frame[1] === FLIGHT_R4);

/** A world with one device that has connected once (its full exchange), and a way to call again over a pipe of the test's making. */
async function world() {
  const w = await memoryBox(), me = await w.device(), pairing = held(w.keys.id, me);
  const note = b64(pairing.key);
  (await w.open(me)).close();
  /** A call as the device over `via(pipe)`; the box's end is served as any call is. Resolves once the box is done with it too. */
  const call = async (box: Pick<World["box"], "serve"> = w.box, via: (pipe: Pipe) => Pipe = (p) => p) => {
    const [a, b] = pipePair();
    const served = box.serve(b);
    const dial = context(w.keys.id, me);
    const ch = await connect(via(a), { ...dial, me, box: w.addr, name: "laptop" }).catch((e: Error) => e);
    if (ch instanceof Error) a.close();
    else {
      await ch.send({ t: "ready" });
      await ch.recv(); // the box's hello: it has taken the call
      ch.close();
    }
    await served;
    return { ok: !(ch instanceof Error), error: ch instanceof Error ? ch : undefined, resumed: dial.chain!.resume };
  };
  /** The box's last flight never reaches the device. */
  const loseLast = (pipe: Pipe): Pipe => ({
    ...pipe,
    next: async () => {
      const frame = await pipe.next();
      if (frame && isLast(frame)) return (pipe.close(), null);
      return frame;
    },
  });
  /** The device gets the last flight, and nothing it says after that reaches the box (its hello is lost). */
  const loseHello = (pipe: Pipe): Pipe => {
    let got = false;
    return {
      ...pipe,
      next: async () => {
        const frame = await pipe.next();
        if (frame && isLast(frame)) got = true;
        return frame;
      },
      send: (frame) => got ? pipe.close() : pipe.send(frame),
    };
  };
  /** The box, started again over the same folder: what it knows of the pairing is what it wrote down. */
  const again = async () => {
    w.box.close();
    await w.logs.close();
    const logs = await Logs.open(w.logs.dir, w.keys.id);
    const box = new BoxServer(w.keys.daemon, logs, quietDoor(w.keys.root, logs), { consoleKey: TEST_CONSOLE_KEY });
    await box.start();
    return { box, logs, done: async () => (box.close(), await logs.close()) };
  };
  return { w, me, pairing, note, call, loseLast, loseHello, again };
}

Deno.test("chain: every connection of a device leaves both ends with one new key, and the note's key with neither", async () => {
  const { w, me, pairing, note, call } = await world();
  try {
    const first = await rowOf(w, me);
    assertEquals([first.channel === b64(pairing.key), first.channel === note, first.chain?.n, first.chain?.next], [true, false, 1, undefined]);
    assert(first.chain!.full > 0 && first.committed);
    const seen = new Set([note, first.channel]);
    for (let n = 2; n <= 4; n++) {
      const did = await call();
      assertEquals([did.ok, did.resumed], [true, true]); // (after its first exchange, a device resumes)
      const row = await rowOf(w, me);
      assertEquals([row.channel === b64(pairing.key), seen.has(row.channel), row.chain?.n, row.chain?.full, row.chain?.next], [true, false, n, first.chain!.full, undefined]);
      seen.add(row.channel);
    }
    assert(!(await Deno.readTextFile(`${w.logs.dir}/admissions.json`)).includes(note));
  } finally {
    await w.done();
  }
});

Deno.test("chain: a last flight that never arrives leaves the device where it was, and the box knowing both keys", async () => {
  const { w, me, pairing, call, loseLast } = await world();
  try {
    const before = await rowOf(w, me), key = pairing.key;
    for (let lost = 1; lost <= 2; lost++) {
      assertEquals((await call(w.box, loseLast)).ok, false);
      const row = await rowOf(w, me);
      // the box kept the next key before its last flight went out; the device never had it
      assertEquals([row.channel, row.chain?.n, row.chain?.next?.length, pairing.key === key], [before.channel, 1, lost, true]);
    }
    assertEquals((await call()).ok, true); // under the key it has: the box's current one still
    const after = await rowOf(w, me);
    assertEquals([after.channel === b64(pairing.key), after.channel === before.channel, after.chain?.n, after.chain?.next], [true, false, 2, undefined]);
  } finally {
    await w.done();
  }
});

Deno.test("chain: a hello that never arrives leaves the box with both keys, and the device's next call settles it", async () => {
  const { w, me, pairing, call, loseHello } = await world();
  try {
    const before = await rowOf(w, me), key = pairing.key;
    assertEquals((await call(w.box, loseHello)).ok, false);
    assert(pairing.key !== key); // the device kept the next key: the last flight reached it
    const between = await rowOf(w, me);
    assertEquals([between.channel, between.chain?.next?.map((c) => c.key), between.chain?.n], [before.channel, [b64(pairing.key)], 1]);
    const kept = b64(pairing.key);
    assertEquals((await call()).ok, true); // under the key only the device was sure of
    const after = await rowOf(w, me);
    assertEquals([after.channel === b64(pairing.key), after.chain?.n, after.chain?.next], [true, 3, undefined]); // (the lost one counted, then this one)
    assert(after.channel !== kept && after.channel !== before.channel);
    // the key before is gone from the box for good: a call under it is nobody's
    const stale = await call();
    assertEquals(stale.ok, true);
    const [a, b] = pipePair();
    const served = w.box.serve(b);
    await assertRejects(() => connect(a, { ...context(w.keys.id, me), channelKey: key, me, box: w.addr, name: "laptop" }));
    await served;
  } finally {
    await w.done();
  }
});

Deno.test("chain: the box is started again between the two steps, on either side of the device's", async () => {
  for (const lose of ["loseLast", "loseHello"] as const) {
    const t = await world();
    const { w, me, pairing, call } = t;
    let second: Awaited<ReturnType<typeof t.again>> | undefined;
    try {
      const key = pairing.key;
      assertEquals((await call(w.box, t[lose])).ok, false);
      assertEquals(pairing.key !== key, lose === "loseHello");
      second = await t.again();
      // what the first box wrote down is all the second knows: enough for whichever key the device holds
      assertEquals((await rowOf(second, me)).chain?.next?.length, 1);
      const did = await call(second.box);
      assertEquals([did.ok, did.resumed], [true, true]);
      const row = await rowOf(second, me);
      assertEquals([row.channel === b64(pairing.key), row.chain?.next], [true, undefined]);
      assertEquals((await call(second.box)).ok, true);
    } finally {
      await second?.done();
      await w.done().catch(() => {});
    }
  }
});

Deno.test("chain: a box that cannot write its record down still answers its device, and neither end moves on", async () => {
  const { w, me, pairing, call } = await world();
  const dir = w.logs.dir;
  try {
    const before = await rowOf(w, me), key = pairing.key;
    await Deno.chmod(dir, 0o500); // (nothing new can be made in the folder: the record is replaced by a new file)
    try {
      await assertRejects(() => replaceFile(`${dir}/admissions.json`, []));
      for (let n = 0; n < 2; n++) {
        const did = await call();
        assertEquals([did.ok, did.resumed, pairing.key === key], [true, true, true]);
      }
    } finally {
      await Deno.chmod(dir, 0o700);
    }
    assertEquals(await rowOf(w, me), before);
    assertEquals((await call()).ok, true); // and once it can write again, the pairing moves on from where it stood
    const after = await rowOf(w, me);
    assertEquals([after.channel === b64(pairing.key), after.channel === before.channel, after.chain?.n], [true, false, 2]);
  } finally {
    await w.done();
  }
});

Deno.test("chain: a box that could not write down which key its device kept answers under that key all the same", async () => {
  const { w, me, pairing, call, loseHello } = await world();
  const dir = w.logs.dir;
  try {
    assertEquals((await call(w.box, loseHello)).ok, false);
    const between = await rowOf(w, me), kept = pairing.key;
    assertEquals(between.chain?.next?.map((c) => c.key), [b64(kept)]);
    await Deno.chmod(dir, 0o500);
    try {
      const did = await call(); // under the key not yet made the current one, which cannot be done now either
      assertEquals([did.ok, pairing.key === kept], [true, true]);
    } finally {
      await Deno.chmod(dir, 0o700);
    }
    assertEquals(await rowOf(w, me), between);
    assertEquals((await call()).ok, true);
    assertEquals((await rowOf(w, me)).channel, b64(pairing.key));
  } finally {
    await w.done();
  }
});

Deno.test("chain: a pairing with no full exchange yet, or none for two weeks, is asked for one", async () => {
  const { w, me, pairing, call } = await world();
  try {
    // an old pairing: its last full exchange is past the time a box lets it resume
    const old = Date.now() - RESUME_FOR_MS - 1000;
    w.box.close();
    await w.logs.close();
    const all = await rows(w);
    await replaceFile(`${w.logs.dir}/admissions.json`, all.map((r) => r.deviceFp === me.fp ? { ...r, chain: { ...r.chain!, full: old } } : r));
    const logs = await Logs.open(w.logs.dir, w.keys.id);
    const box = new BoxServer(w.keys.daemon, logs, quietDoor(w.keys.root, logs), { consoleKey: TEST_CONSOLE_KEY });
    await box.start();
    try {
      const key = pairing.key;
      const refused = await call(box);
      assert(!refused.ok && refused.resumed && refused.error instanceof ResumeRefused);
      assert(pairing.key === key && (await rowOf({ logs }, me)).chain?.next === undefined); // nothing moved, nothing kept
      // the device's answer to that: a full exchange, at once
      const [a, b] = pipePair();
      const served = box.serve(b);
      const ch = await connect(a, { ...context(w.keys.id, me), ...pairing.dial(true), me, box: w.addr, name: "laptop" });
      await ch.send({ t: "ready" });
      await ch.recv();
      ch.close();
      await served;
      const row = await rowOf({ logs }, me);
      assert(row.channel === b64(pairing.key) && row.chain!.full > old + RESUME_FOR_MS && row.chain!.n === 2);
      assertEquals((await call(box)).resumed, true);
    } finally {
      box.close();
      await logs.close();
    }
  } finally {
    await w.done().catch(() => {});
  }
});

Deno.test("chain: a device removed from the list reads its removal under the key it has, and its pairing still moves on", async () => {
  const w = await memoryBox(), me = await w.device(), phone = await w.device("phone"), pairing = held(w.keys.id, me);
  try {
    (await w.open(me)).close();
    const owner = await w.open(phone);
    assert(await owner.removeDevice(me.id));
    owner.close();
    const before = b64(pairing.key);
    const [a, b] = pipePair();
    const served = w.box.serve(b);
    const ch = await connect(a, { ...context(w.keys.id, me), me, box: w.addr, name: "laptop" });
    ch.close();
    await served;
    assert(b64(pairing.key) !== before && (await rowOf(w, me)).channel === b64(pairing.key));
  } finally {
    await w.done();
  }
});

Deno.test("pairing record: the next key is kept only beside the key it was made under, and promoted only if it was kept", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const w = await memoryBox(), me = await w.device();
    await w.done();
    const row = { ...admission(w.keys.id, me), committed: true as const };
    await replaceFile(`${dir}/admissions.json`, [row]);
    const key = () => b64(random(64)), id = row.requestId;
    const p = new Pairing(dir);
    await p.load();
    assert(!p.resumes(id));
    const a = key(), b = key(), c = key();
    await assertRejects(() => p.candidate(id, key(), a, true), "moved on"); // not made under the current key
    await assertRejects(() => p.promote(id, a), "not a key of this pairing"); // never kept
    await p.candidate(id, row.channel, a, true);
    await p.candidate(id, row.channel, b, false);
    await p.candidate(id, row.channel, a, true); // (said twice: kept once, as the newest)
    assertEquals(p.slot(id)?.chain?.next?.map((x) => x.key), [b, a]);
    assert(!p.resumes(id)); // (nothing promoted yet: the device has not been seen to keep a full exchange's key)
    await p.promote(id, a);
    assertEquals([p.slot(id)?.channel, p.slot(id)?.chain?.n, p.slot(id)?.chain?.next], [a, 1, undefined]);
    assert(p.slot(id)!.chain!.full > 0 && p.resumes(id));
    await p.promote(id, a); // (the current key, said again: nothing changes)
    assertEquals(p.slot(id)?.chain?.n, 1);
    await assertRejects(() => p.promote(id, b), "not a key of this pairing"); // dropped when the other was promoted
    await assertRejects(() => p.candidate(id, row.channel, c, false), "moved on"); // the key before is no base any more
    const full = p.slot(id)!.chain!.full;
    await p.candidate(id, a, c, false);
    await p.promote(id, c);
    assertEquals([p.slot(id)?.chain?.n, p.slot(id)?.chain?.full], [2, full]); // a resumed exchange leaves the time of the last full one
    assert(p.resumes(id, full + RESUME_FOR_MS) && !p.resumes(id, full + RESUME_FOR_MS + 1));

    // at most eight wait: the oldest goes first (a device takes one exchange's turn at a time, so it never holds it)
    const many = Array.from({ length: 10 }, key);
    for (const k of many) await p.candidate(id, c, k, false);
    assertEquals(p.slot(id)?.chain?.next?.map((x) => x.key), many.slice(2));

    // what is written is what the next start reads; anything else in a row's chain is refused whole
    const again = new Pairing(dir);
    await again.load();
    assertEquals(again.slot(id), p.slot(id));
    for (const chain of [{ n: -1, full: 0 }, { n: 1 }, { n: 1, full: 0, next: [{ key: "short" }] }, { n: 1, full: 0, more: 1 }, { n: 1, full: 0, next: Array.from({ length: 9 }, () => ({ key: key() })) }, { n: 1, full: 0, next: [{ key: key(), other: 1 }] }]) {
      await replaceFile(`${dir}/admissions.json`, [{ ...row, chain }]);
      await assertRejects(() => new Pairing(dir).load(), "invalid daemon admission record");
    }
    // and a row of any other form: a field more, or a chain before its device ever called
    const { committed: _, ...open } = row;
    for (const other of [{ ...row, more: 1 }, { ...open, chain: { n: 0, full: 0 } }]) {
      await replaceFile(`${dir}/admissions.json`, [other]);
      await assertRejects(() => new Pairing(dir).load(), "invalid daemon admission record");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pairing record: what it says of the whole box: reached once any device ever connected, open while an enrollment nobody used still can be, else over", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const w = await memoryBox(), me = await w.device();
    await w.done();
    const now = Date.now();
    const said = async (rows?: unknown[]) => {
      if (rows) await replaceFile(`${dir}/admissions.json`, rows);
      const p = new Pairing(dir);
      await p.load();
      return p.standing(now);
    };
    const row = { ...admission(w.keys.id, me), chain: undefined, expires: now + 600_000 };
    const late = { ...admission(w.keys.id, me), chain: undefined, expires: now + 7_200_000 }; // (a second enrollment, of its own id)
    assertEquals(await said(), { is: "over" }); // (no record: nobody was ever let in)
    assertEquals(await said([]), { is: "over" });
    assertEquals(await said([{ ...row, expires: now - 1 }, { ...late, expires: now }]), { is: "over" });
    assertEquals(await said([row]), { is: "open", until: row.expires });
    assertEquals(await said([{ ...row, expires: now - 1 }, late]), { is: "open", until: late.expires });
    // a device that connected, whenever that was and whatever else is there: reached, for good
    assertEquals(await said([{ ...row, expires: now - 1, committed: true }]), { is: "reached" });
    assertEquals(await said([{ ...row, expires: now - 1 }, { ...late, committed: true, chain: { n: 3, full: now } }]), { is: "reached" });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("chain: a resumed first flight is of its own kind on the wire", async () => {
  const { w, me, call } = await world();
  try {
    const firsts: number[] = [];
    await call(w.box, (pipe) => ({ ...pipe, send: (frame) => (firsts.push(frame[1]), pipe.send(frame)) }));
    assertEquals(firsts[0], FLIGHT_R1);
    void me;
  } finally {
    await w.done();
  }
});
