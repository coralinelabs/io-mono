// Blue-team hardening of the trial model's hub (src/relay/trial.ts), held as invariants.
//
// BLUE-17 (the red team's "CRYPTO-13", and what stood beside it): the hub counts, for each name, what it has waiting
// and under way and the tokens reserved for that (`#flights`), and a name's day and total are measured with that
// reservation added. The count was made when a request came in, before it was let in or refused:
//
// - a request that was refused (no origin ready, the day's tokens used, the line full) left its name's count behind,
//   one for each name that ever asked, until a request of that name went through;
// - with the line full, a request takes the place of the worst placed one waiting. Where that was its own name's
//   last, the name's count was put away with it, and the request was counted on the one held from before, which
//   nobody kept: when it ended, it was taken off a new count that had never had it. The name's reservation stood
//   below nothing from then on, for good, and its day's tokens were measured that much too low at each asking.
//
// Held now: a name's count is made when a request of it is let in, and is the one that is kept; between its requests
// the hub keeps nothing of a name.
//
// Nothing here goes anywhere: the hub is asked in this process, and its one origin is a socket that sends nothing.
import { assertEquals } from "./assert.ts";
import { dayOf, keyHash, MemoryStore, type OriginNote, Trial, trialSettings, TURNS, WORDS } from "../src/relay/trial.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A hub with one origin (one request at its model at once), and names with keys. */
function hubOf(o: { tokens?: number } = {}) {
  const s = trialSettings({ model: "m", context: 8192, answer: 512, tokens: o.tokens ?? 1e12, priority: 1000, minute: 1000, atOnce: 64, all: 1e12, origins: ["A".repeat(86)] });
  const store = new MemoryStore(), t = 1_700_000_000_000, sock = { send() {}, close() {} }, notes = new Map<typeof sock, OriginNote>();
  const hub = new Trial({ settings: s, store, now: () => t, sockets: { add: (x, n) => notes.set(x, n), list: () => [...notes.keys()], note: (x) => notes.get(x), keep: (x, n) => notes.set(x, n) } });
  notes.set(sock, { host: "h", challenge: "c", at: t, key: s.origins[0], most: 1, ready: true });
  const used = (name: string, n: number) => store.put(`n:${name}`, { ...store.get<Record<string, unknown>>(`n:${name}`)!, day: dayOf(t), used: n, total: n });
  const keyed = async (name: string) => {
    const k = await hub.issue({ name, root: name, at: 1, op: "key", source: name });
    used(name, 0);
    return await keyHash(k.body.key as string);
  };
  const go = (hash: string, bound = 10, signal?: AbortSignal) => hub.ask({ hash, api: "chat", stream: false, bound, bytes: 20, body: new Uint8Array(), headers: {}, signal });
  const code = async (r: Response) => [r.status, (await r.json()).error.code];
  const words = async (r: Response) => [r.status, (await r.json()).error.message];
  return { hub, sock, keyed, used, go, code, words };
}

Deno.test("trial: a request that is refused leaves nothing of its name in the hub", async () => {
  const w = hubOf(), names = await Promise.all(["one", "two", "three", "four", "five"].map(w.keyed));
  // (no origin can be asked)
  await w.hub.message(w.sock, JSON.stringify({ t: "ready", ok: false }));
  for (const hash of names) for (let n = 0; n < 3; n++) assertEquals(await w.code(await w.go(hash)), [503, "unavailable"]);
  assertEquals([w.hub.names, w.hub.busy], [0, { line: 0, at: 0 }]);
  // (its day's tokens are used)
  await w.hub.message(w.sock, JSON.stringify({ t: "ready", ok: true }));
  w.used("one", 1e12);
  assertEquals(await w.words(await w.go(names[0])), [429, WORDS.day]);
  assertEquals(w.hub.names, 0);
  // One that is let in is counted while it is there, and no longer.
  const stop = new AbortController(), under = w.go(names[1], 10, stop.signal);
  assertEquals([w.hub.names, w.hub.busy], [1, { line: 0, at: 1 }]);
  stop.abort();
  await (await under).body?.cancel();
  assertEquals([w.hub.names, w.hub.busy], [0, { line: 0, at: 0 }]);
});

Deno.test("trial: a request that takes the place of its own name's last one waiting is counted for its name, and settled", async () => {
  const day = 5000, w = hubOf({ tokens: day });
  const [busy, mara, crowd] = await Promise.all(["busy", "mara", "crowd"].map(w.keyed));
  const stop = new AbortController(), big = new AbortController(), answers: Promise<Response>[] = [];
  // The origin's one place is taken, so that everything after it waits.
  answers.push(w.go(busy, 10, stop.signal));
  // mara: a large request, then a small one, which is of the last tier for what the large one reserved ...
  answers.push(w.go(mara, 2000, big.signal));
  const small = w.go(mara, 10, stop.signal);
  answers.push(small);
  // ... and the large one goes away: what is left of mara is the small one, waiting, of the last tier.
  big.abort();
  // The line fills up with requests of the first tier.
  for (let n = 0; n < TURNS.line - 1; n++) answers.push(w.go(crowd, 10, stop.signal));
  assertEquals(w.hub.busy, { line: TURNS.line, at: 1 });
  // mara asks again: of the first tier now, it takes the place of the worst placed one waiting, which is her own.
  const again = w.go(mara, 10, stop.signal);
  answers.push(again);
  await sleep(0);
  assertEquals(await w.code(await small), [503, "busy"]);
  assertEquals(w.hub.busy, { line: TURNS.line, at: 1 });
  // Everyone goes away: nothing is under way, and nothing is kept of any name.
  stop.abort();
  for (const r of await Promise.all(answers)) if (!r.bodyUsed) await r.body?.cancel();
  assertEquals([w.hub.names, w.hub.busy], [0, { line: 0, at: 0 }], "a name's count was left behind, with what was taken off it");
  // mara's day is measured as it is: at its last token she is refused (her reservation does not stand below nothing).
  w.used("mara", day);
  assertEquals(await w.words(await w.go(mara)), [429, WORDS.day]);
  assertEquals(w.hub.names, 0);
});
