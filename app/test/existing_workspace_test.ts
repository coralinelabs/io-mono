import { assert, assertEquals, assertRejects } from "../../test/assert.ts";
import { type BoundHead, eventDigest, type NameEvent } from "../../src/core/setup.ts";

// Use the published, synthetic names transcript and only its public records. No keys to generate or service to run.
type Row = { request?: string; body?: string; answer: { body: string } };
const { requests, parties, name, origin } = JSON.parse(
  await Deno.readTextFile(new URL("../../test/vectors/r6-names.json", import.meta.url)),
) as { requests: Row[]; parties: { name: string; id: string }[]; name: string; origin: string };
Object.defineProperty(globalThis, "__IO_EXTENSION__", { value: { relay: origin }, configurable: true });
const { availability, existingWorkspace } = await import("../src/setup.ts").finally(() => Reflect.deleteProperty(globalThis, "__IO_EXTENSION__"));

const endpoint = `${origin}/names/${name}`;
const head = (op: string): BoundHead => JSON.parse(requests.find((r) => r.request === `POST ${endpoint}/${op}`)!.answer.body).head;
const events = new Map<string, NameEvent>();
for (const row of requests) {
  if (row.body && row.request?.match(/\/(bind|rebind|recover|recovery)$/)) {
    const event = JSON.parse(row.body);
    events.set(await eventDigest(event), event);
  }
}

async function lookup(record: unknown, event = (digest: string): unknown => events.get(digest)) {
  const original = globalThis.fetch, urls: string[] = [];
  let deadline: AbortSignal | undefined;
  globalThis.fetch = (input, init) => {
    const url = String(input);
    urls.push(url);
    assertEquals([init?.method ?? "GET", init?.cache, init?.redirect, init?.credentials], ["GET", "no-store", "error", "omit"]);
    assert(init?.signal instanceof AbortSignal);
    deadline ??= init.signal;
    assert(deadline === init.signal, "one deadline covers all reads");
    const reply = url === endpoint ? record : event(url.slice(`${endpoint}/event/`.length));
    if (reply instanceof Error) return Promise.reject(reply);
    return Promise.resolve(reply instanceof Response ? reply : Response.json(reply ?? null, { status: reply ? 200 : 404 }));
  };
  try {
    const result = await existingWorkspace(name);
    return { result, urls };
  } finally {
    globalThis.fetch = original;
  }
}

Deno.test("an address resolves through the signed history, including a recovery to a different computer", async () => {
  for (const [op, computer] of [["bind", "computer"], ["recover", "new computer"]]) {
    const h = head(op);
    const { result, urls } = await lookup(op === "bind" ? h : { head: h });
    assertEquals(result, { box: parties.find((p) => p.name === computer)!.id, relay: origin });
    assertEquals(urls, [endpoint, ...[h.firstDigest, ...h.chainDigests].map((digest) => `${endpoint}/event/${digest}`)]);
  }
});

Deno.test("invalid names are refused before any request", async () => {
  const original = globalThis.fetch;
  let count = 0;
  globalThis.fetch = () => (count++, Promise.reject(new Error()));
  try {
    for (const bad of ["", "www", "abc-", "Mara", "mara.io.example", "mara/other", "mara\n", "Kelly", "a".repeat(33)]) {
      await assertRejects(() => existingWorkspace(bad), "valid Io address");
    }
    assertEquals(count, 0);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("a released name, an incomplete claim and an unknown address have no workspace to join", async () => {
  for (const record of [undefined, { head: null }, { state: "free" }, { state: "reserved" }, head("claim"), head("release")]) {
    await assertRejects(() => lookup(record), "No workspace");
  }
});

Deno.test("the gate offers claiming only for a free name and never offers a released address for pairing", async () => {
  const original = globalThis.fetch;
  try {
    for (const [record, expected] of [
      [{ state: "free" }, "free"], [head("bind"), "taken"], [{ head: head("recover") }, "taken"],
      [head("claim"), "busy"], [head("release"), "reserved"], [{ state: "reserved" }, "reserved"],
      [{ state: "free", head: head("bind") }, "unknown"], [{ ...head("bind"), state: "free" }, "unknown"],
      [{ head: { state: "free" } }, "unknown"], [{ head: null }, "unknown"], [{ ...head("bind"), name: "other" }, "unknown"],
      [new Response(null, { status: 404 }), "unknown"],
    ] as const) {
      globalThis.fetch = () => Promise.resolve(record instanceof Response ? record : Response.json(record));
      assertEquals(await availability(name), expected);
    }
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("conflicting records, missing events and a signed move to another service all fail closed", async () => {
  const h = head("bind");
  for (const record of [
    { state: "released", head: h }, { ...h, v: 4 }, { ...h, name: "other" }, { ...h, firstDigest: "../other" },
    { ...h, boxFp: h.firstDigest }, { ...h, relay: "https://other.example" }, head("rebind"),
    new Response("untrusted server text"),
  ]) await assertRejects(() => lookup(record), "Couldn't verify");
  await assertRejects(() => lookup(h, () => undefined), "Couldn't verify");
  await assertRejects(() => lookup(h, (digest) => ({ ...events.get(digest), sig: "untrusted server text" })), "Couldn't verify");
});

Deno.test("a timeout or server error gives a local retry message at either lookup step", async () => {
  for (const failure of [new DOMException("untrusted", "TimeoutError"), new Response("untrusted", { status: 503 })]) {
    for (const request of [() => lookup(failure), () => lookup(head("bind"), () => failure)]) {
      assertEquals((await assertRejects(request)).message, "Couldn't reach Io. Try again.");
    }
  }
});
