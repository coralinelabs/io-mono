import { assert, assertEquals, assertRejects } from "../../test/assert.ts";
import { pairLink } from "../../src/core/wire.ts";
import { pastedName } from "../src/gate.ts";
import { carried } from "../src/press.ts";
import { Session, type Stage } from "../src/session.ts";
import { recoveryNote } from "../src/setup.ts";
import { brand, handoffPreview, methodTabs, preferredMethod, rememberMethod } from "../src/setup_ui.ts";
import * as store from "../src/store.ts";

Deno.test("the whole handoff excerpt opens its preview and only the full install prompt offers a download", () => {
  for (const method of ["agent", "terminal"] as const) {
    for (const sample of [false, true]) {
      const html = handoffPreview(method, sample);
      const [summary, body] = html.split("</summary>");
      assert(summary.startsWith("<details") && summary.includes("<summary aria-label="));
      assert(summary.includes('class="g-excerpt"') && !summary.includes("<button"));
      assert(body.includes(method === "agent" ? 'id="g-text"' : 'id="g-cmd"'));
      assertEquals(body.includes('id="g-file"'), !sample && method === "agent");
      assertEquals(body.includes("encrypted request"), sample);
    }
  }
});

Deno.test("both setup paths share an address step and announce the remaining two steps in order", () => {
  assertEquals(brand(1, "install"), brand(1, "connect"));
  assert(!brand().includes("Step "), "recovery stays outside the setup steps");
  for (const [journey, titles] of [
    ["install", ["Io address", "Recovery key", "Install Io"]],
    ["connect", ["Io address", "Connect this browser", "Approve this browser"]],
  ] as const) {
    for (const step of [1, 2, 3] as const) {
      const head = brand(step, journey);
      assert(head.includes(`aria-label="Step ${step} of 3, ${titles[step - 1]}"`));
      assertEquals(head.match(/class="done"/g)?.length, step);
    }
  }
});

Deno.test("installing and connecting offer the same two methods with a single selected tab and panel", () => {
  for (const flow of ["install", "connect"] as const) {
    for (const selected of ["agent", "terminal"] as const) {
      const html = methodTabs(flow, selected, { agent: "Instructions", terminal: "Command" });
      assertEquals(html.match(/role="tab"/g)?.length, 2);
      assertEquals(html.match(/aria-selected="true"/g)?.length, 1);
      assertEquals(html.match(/ hidden>/g)?.length, 1);
      assert(html.includes(`aria-controls="g-panel-${selected}" aria-selected="true" tabindex="0"`));
      assert(html.includes(`aria-labelledby="g-tab-${selected}" data-for="${selected}">`));
    }
  }
});

Deno.test("a refresh restores only the method and setup works without tab storage", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const tab = new Map<string, string>();
  try {
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
      getItem: tab.get.bind(tab), setItem: tab.set.bind(tab), removeItem: tab.delete.bind(tab),
    } });
    assertEquals(preferredMethod(), "agent");
    assertEquals(preferredMethod("connect"), "terminal");
    rememberMethod("agent", "connect");
    assertEquals(preferredMethod("connect"), "agent");
    rememberMethod();
    assertEquals(preferredMethod("connect"), "terminal");
    rememberMethod("terminal");
    assertEquals([...tab], [["io-app.setup-method", "terminal"]]);
    assertEquals(preferredMethod(), "terminal");
    tab.set("io-app.setup-method", "copied");
    assertEquals(preferredMethod(), "agent");
    rememberMethod();
    assertEquals(tab.size, 0);
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("disabled"); } });
    rememberMethod("terminal");
    assertEquals(preferredMethod(), "agent");
    rememberMethod();
  } finally {
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

Deno.test("Connect accepts the short name or a complete workspace address on this deployment", () => {
  const domain = "io.example", longest = "a".repeat(32);
  for (const text of ["mara", "MARA", "Mara.io.example", " https://MARA.IO.EXAMPLE/\n"]) {
    assertEquals(pastedName(text, domain), "mara");
  }
  assertEquals(pastedName(longest + "." + domain, domain), longest);
  assertEquals(pastedName("mara.io.example", ""), undefined);
});

Deno.test("the address field never turns an unrelated link or a truncated value into a workspace name", () => {
  for (const text of [
    "mara.io.example.test", "mara.other", "mara.io.example/#pair=private", "mara.io.example/app",
    "https://mara@other.io.example", "https://mara", "mara.example.io.example", "m a r a", "a".repeat(33),
    "Kelly.io.example", "http://mara.io.example/", "https://mara.io.example/?next=other", "io-claude://pair?x",
    "io-let5.secret", "io-connect1.request", "bad-.io.example", "https://mara.io.example:443",
  ]) assertEquals(pastedName(text, "io.example"), undefined, text);
});

Deno.test("a reloaded view gets the name with its question and cannot turn that offer into a recovery", { sanitizeResources: false }, async () => {
  store.useMemory();
  const noop = () => {}, stages: Stage[] = [];
  const session = new Session({
    stage: (s) => void stages.push(s), open: noop, entry: noop, delta: noop, agents: noop, screen: noop,
    refused: noop, door: noop, changed: noop, said: noop,
  });
  await session.load();
  const link = { box: "B".repeat(42) + "A", code: "A".repeat(43), relay: "https://relay.example" };
  session.offer(pairLink(link), "studio");
  const offer = structuredClone(session.stage);
  assert(offer.at === "asked" && offer.name === "studio" && offer.does === "join");
  await assertRejects(() => session.go(carried()));
  await assertRejects(() => session.go(carried(), "different"));
  assertEquals(session.stage, offer);
  assertEquals(await store.get("device"), undefined);
  session.stay();
  session.offer(pairLink(link));
  const recovery = stages.at(-1);
  assert(recovery?.at === "asked" && recovery.name === undefined);
});

Deno.test("the saved recovery instructions separate first-browser recovery from subsequent connections", () => {
  const note = recoveryNote({
    name: "studio", relay: "https://relay.example", claimDigest: "digest", until: 0, ahead: 0,
    recovery: { code: "KEY", saved: false },
  });
  const [recovery, additional] = note.split("For each additional browser");
  assert(recovery.includes("~/.io/bin/io pair") && recovery.includes("Recover a workspace") && recovery.includes("Review link"));
  assert(recovery.includes("enrollment note into that terminal"));
  assert(/enter studio.*Connect this browser/.test(additional) && !additional.includes("pairing link"));
});
