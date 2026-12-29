// Run the actual extension scripts in Deno. Only the browser, the page and the client behind the session are stubs.
import { assert, assertEquals } from "../../test/assert.ts";
import type { Port } from "../ext/browser.ts";
import { DOWN } from "../ext/web.ts";
import { unzip, zip } from "../ext/zip.ts";
import { type Call, PORT, type ToView } from "../src/remote.ts";
import { Session } from "../src/session.ts";

function refuses(fn: () => unknown, reason: string): void {
  try {
    fn();
  } catch (e) {
    assert(e instanceof Error && e.message.includes(reason), String(e));
    return;
  }
  throw new Error(`Expected rejection for ${reason}`);
}

Deno.test("extension unzip rejects traversal, absolute paths and repeated names in an incoming package", () => {
  const pkg = zip([{ name: "a.js", data: Uint8Array.of(1) }, { name: "z.js", data: Uint8Array.of(2) }]);
  assertEquals(unzip(pkg).map((e) => e.name), ["a.js", "z.js"]);
  // The writer won't accept these names. Patch both copies of the last four-byte name without disturbing the CRC.
  const central = pkg.length - 22 - 46 - 4;
  const local = new DataView(pkg.buffer).getUint32(central + 42, true);
  for (const name of ["../a", "/bad", "a\\bc", "a.js"]) {
    const bad = pkg.slice(), bytes = new TextEncoder().encode(name);
    bad.set(bytes, local + 30);
    bad.set(bytes, central + 46);
    refuses(() => unzip(bad), name === "a.js" ? "twice in the package" : "not a name for the package");
  }
});

Deno.test("extension unzip caps the total extracted payload at 64 MiB across entries", () => {
  // Leave a zero-filled gap before the directory for b. The reader must reject the sum before copying or
  // checksumming b, and the test needn't allocate a second 64 MiB buffer just to write those zeros.
  const base = zip([{ name: "a", data: Uint8Array.of(1) }, { name: "b", data: new Uint8Array() }]);
  const size = 64 << 20, pkg = new Uint8Array(base.length + size), v = new DataView(pkg.buffer);
  const directory = new DataView(base.buffer).getUint32(base.length - 6, true);
  pkg.set(base.subarray(0, directory));
  pkg.set(base.subarray(directory), directory + size);
  v.setUint32(pkg.length - 6, directory + size, true);
  const central = pkg.length - 22 - 46 - 1, local = v.getUint32(central + 42, true);
  for (const at of [local + 14, central + 16]) {
    v.setUint32(at, 0xb2eb30ed, true); // CRC32 of 64 MiB of zeros
    v.setUint32(at + 4, size, true);
    v.setUint32(at + 8, size, true);
  }
  refuses(() => unzip(pkg), "exceeds maximum extracted size");
});

function stubGlobals(values: Record<string, unknown>) {
  const saved = Object.keys(values).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, k, { value, writable: true, configurable: true });
  }
  return {
    [Symbol.dispose]() {
      for (const [k, was] of saved) {
        if (was) Object.defineProperty(globalThis, k, was);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

Deno.test("extension host validates model and Studio calls, forwards optional fresh and rejects prototype keys", async () => {
  const event = { addListener() {} }, getURL = (path: string) => `moz-extension://test/${path}`;
  let connect!: (p: Port) => void;
  const browser = {
    runtime: {
      id: "io",
      getURL,
      onMessage: event,
      onStartup: event,
      onInstalled: event,
      onConnect: { addListener: (f: typeof connect) => connect = f },
    },
    tabs: { onCreated: event, onRemoved: event, onUpdated: event },
    scripting: { unregisterContentScripts: () => Promise.resolve() },
  };
  using _globals = stubGlobals({
    browser,
    __IO_OPENER__: { home: "io.example" },
    BroadcastChannel: undefined,
    setInterval: () => 0,
  });
  // No IndexedDB or network. Echo what survived the port, the host's form check and the session's press check.
  const echo = (...args: unknown[]) => args;
  const client = {
    me: { id: "device" },
    confirmed: { box: 0 },
    freshContext: true,
    model: echo,
    saveProvider: echo,
    saveGraph: echo,
    activateGraph: echo,
  };
  const load = Session.prototype.load;
  try {
    Session.prototype.load = function () {
      Object.defineProperty(this, "client", { value: client });
      return Promise.resolve();
    };
    await import("../ext/host.ts");
  } finally {
    Session.prototype.load = load;
  }

  type Reply = Extract<ToView, { t: "re" }>;
  let receive!: (m: unknown, p: Port) => void, reply: (r: Reply) => void, id = 0;
  const port: Port = {
    name: PORT,
    sender: { id: "io", url: getURL("app.html") },
    onMessage: { addListener: (f) => receive = f },
    onDisconnect: event,
    disconnect() {
      throw new Error("app port rejected");
    },
    postMessage(m: ToView) {
      if (m.t === "re") reply(m);
    },
  };
  connect(port);
  const send = (call: Call, args: unknown[]) =>
    new Promise<Reply>((resolve) => {
      reply = resolve;
      receive({ t: "call", id: ++id, call, args: [{ press: true }, ...args] }, port);
    });
  const invalid = async (call: Call, args: unknown[]) => {
    const r = await send(call, args);
    assert(!r.ok && r.error.message === "that is not what this call takes", `${call} accepted ${JSON.stringify(args)}`);
  };
  const provider = { label: "Provider", url: "https://model.example" };
  const graph = { id: "g", name: "Graph", orchestrator: { providerId: "p", model: "m" }, subagents: [] };
  const forms: [Call, unknown[]][] = [
    ["model", [{ trial: true }, 3]],
    ["saveProvider", [provider, 3]],
    ["activateGraph", [graph.id, 3]],
    ["saveGraph", [graph, { shown: 3 }]],
  ];
  for (const [call, args] of forms) {
    const withFresh = (fresh: unknown) => call === "saveGraph" ? [graph, { shown: 3, fresh }] : [...args, fresh];
    for (const fresh of [undefined, false, true]) {
      const r = await send(call, fresh === undefined ? args : withFresh(fresh));
      assert(r.ok, `${call} rejected ${fresh}`);
      assertEquals(r.value, withFresh(fresh), call);
    }
    for (const bad of ["true", 1, {}, []]) await invalid(call, withFresh(bad));
    await invalid(call, [...withFresh(true), true]);
  }
  await invalid("model", [{ trial: true, fresh: true }, 3]);
  await invalid("saveProvider", [{ label: provider.label }, 3, true]);
  await invalid("saveGraph", [graph, { fresh: true }]);
  await invalid("saveGraph", [graph, { shown: 3, "fresh?": "bad" }]);
  await invalid("activateGraph", [graph.id, -1, true]);
  for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    await invalid("saveProvider", [{ ...provider, [key]: true }, 3]);
    await invalid("saveGraph", [graph, { shown: 3, [key]: true }]);
  }
  client.freshContext = false;
  for (const [call, args] of forms) {
    const r = await send(call, call === "saveGraph" ? [graph, { shown: 3, fresh: true }] : [...args, true]);
    assert(!r.ok && r.error.kind === "Local", `${call} must refuse fresh on an older host`);
  }
});

Deno.test("extension page masks editable fields and closed shadow textboxes, and repairs or refuses an inert overlay", async () => {
  const field = (top: number, innerText: string, attrs: Record<string, string>) => ({
    nodeType: 1,
    tagName: "DIV",
    innerText,
    id: attrs.id ?? "",
    childNodes: [],
    isContentEditable: attrs.contenteditable === "true",
    getAttribute: (k: string) => attrs[k] ?? null,
    hasAttribute: (k: string) => Object.hasOwn(attrs, k),
    getBoundingClientRect: () => ({ top, bottom: top + 20, left: 10, width: 100, height: 20 }),
  });
  const editable = field(10, "sensitive text", { contenteditable: "true", id: "password" });
  const custom = field(50, "", {});
  const otp = field(50, "246810", { role: "textbox", autocomplete: "ONE-TIME-CODE" });
  const code = field(90, "io-connect1.private", { role: "textbox" });
  const plain = field(130, "visible text", { contenteditable: "true" });
  const tree = (...childNodes: unknown[]) => ({
    childNodes,
    querySelectorAll: (s: string) => s === "*" ? childNodes : [],
  });
  const closed = tree(otp), body = { ...field(0, "", {}), ...tree(editable, custom, code, plain) };
  const covers: string[] = [];
  const overlay = {
    querySelector: (s: string) =>
      s === ".veil"
        ? { append: (c: HTMLElement) => covers.push(c.style.top) }
        : { classList: { add() {}, remove() {}, contains: () => false }, addEventListener() {} },
  };
  const attrs = new Map<string, string>();
  let opened = false, inertStuck = false;
  const host = {
    parentNode: null as object | null,
    attachShadow({ mode }: ShadowRootInit) {
      assertEquals(mode, "closed");
      return overlay;
    },
    get attributes() {
      return Array.from(attrs.keys(), (name) => ({ name }));
    },
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => !inertStuck && attrs.delete(k),
    matches: (s: string) => s === ":popover-open" && opened,
    showPopover() {
      opened = true;
    },
    hidePopover() {
      opened = false;
    },
    remove() {
      this.parentNode = null;
    },
  };
  const document = {
    ...tree(body, ...body.childNodes, host),
    body,
    documentElement: {
      append() {
        host.parentNode = this;
      },
    },
    createElement: () => host.parentNode ? { style: {} } : host,
  };
  using _globals = stubGlobals({
    __io: undefined,
    __IO_AWAY__: { home: "io.example" },
    location: { href: "https://example.org/" },
    document,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    innerWidth: 800,
    innerHeight: 600,
    scrollY: 0,
    chrome: { dom: { openOrClosedShadowRoot: (el: unknown) => el === custom ? closed : null } },
    getComputedStyle: () => ({ display: "block" }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    addEventListener() {},
    removeEventListener() {},
  });
  await import("../ext/page.ts");
  const page = Reflect.get(globalThis, "__io") as {
    show(): boolean;
    info(): { up: boolean };
    read(): { body: string; refs: number };
    hide(on: boolean): number;
    end(): void;
  };
  try {
    assert(page.show() && page.info().up);
    const { body: text, refs } = page.read();
    assertEquals(refs, 4);
    assertEquals(text.match(/textbox filled/g)?.length, 2);
    assert(text.includes("visible text") && text.includes("[Io's own code, not read]"));
    assert(!/sensitive text|246810|private/.test(text), text);
    assertEquals(page.hide(true), 3);
    assertEquals(covers, ["8px", "48px", "88px"], "only the three sensitive boxes are covered");
    page.hide(false);

    host.setAttribute("inert", "");
    assert(!page.info().up);
    page.read();
    assert(!attrs.has("inert") && page.info().up);
    inertStuck = true;
    host.setAttribute("inert", "");
    refuses(() => page.read(), DOWN);
    refuses(() => page.hide(true), DOWN);
  } finally {
    page.end();
  }
});
