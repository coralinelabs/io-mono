// Blue-team hardening of the gateway (src/net/gateway.ts), held as invariants.
//
// BLUE-09 (the red team's "Gateway F1"): the daemon's network reaches named places only: the person's own relay, which
// the door pins, and the relays of the visits that stand, which the other boxes named. Since PR #10 a visit's relay is
// reached only at a public address that is not this computer's own. That held for a relay given by a name; one given
// as an address (`https://127.0.0.1:8443`, `https://10.0.0.5`, or the same in a spelling a URL takes for it, as
// `https://2130706433`) went by `ip === p.hostname` and was reached wherever it was: whoever is visited chose a port
// of this computer, or of its network, for the daemon to call.
//
// BLUE-10 (the red team's "Gateway F3"): a model's pin (`as`) is `public`, `unix`, or the one address the model was
// looked at as, and the gateway calls a pinned model at exactly that. The pattern a pin is held to also takes words
// that are no address (`dead`, `10`, `2130706433`), and the gateway handed them to the computer to call: there such a
// word is looked up as a name (a hosts file, a search domain), or read as a number of this computer's own
// (`2130706433` is 127.0.0.1). The pin was a name again, which is what it is there to end.
//
// BLUE-15 (the red team's "CRYPTO-02"): only so many questions are passed on to the model within an hour. A question
// was measured against the hour before it waited for the model's key (the vault is locked, or the trial's key has
// not come), and not again after: all that waited together passed together when the key came, however many the hour
// had room for. Now each is measured again as it sets out.
//
// BLUE-18 (the red team's "CRYPTO-15"): when the box leaves the trial, the door signs a request that gives the trial's
// key up, and the gateway asks the trial no more with it. Where that request did not reach the trial, the gateway
// kept the key, and went on asking the trial with it for as long as its model was the trial. Now it is given up
// here whether the trial heard of it or not.
//
// Everything here is on this computer's loopback: `dial` turns each address the gateway would call into a local server.
import { Gateway, type GatewayOptions, LIMITS, type Only } from "../src/net/gateway.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";

const text = new TextDecoder(), bytes = new TextEncoder();
const opts = { sanitizeResources: false, sanitizeOps: false };

/** Everything a connection says until it ends. */
async function all(conn: Deno.Conn): Promise<string> {
  const parts: Uint8Array[] = [], piece = new Uint8Array(65536);
  for (let n = await conn.read(piece).catch(() => null); n !== null; n = await conn.read(piece).catch(() => null)) parts.push(piece.slice(0, n));
  try {
    conn.close();
  } catch { /* closed */ }
  return parts.map((p) => text.decode(p)).join("");
}

/** A server on the loopback in the place of every address: it says what it heard, and holds what asks it to (`hold`). */
function there() {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 }), held: Deno.Conn[] = [];
  void (async () => {
    for await (const conn of listener) {
      void (async () => {
        const piece = new Uint8Array(4096), n = await conn.read(piece), got = text.decode(piece.subarray(0, n ?? 0));
        await conn.write(bytes.encode(`heard: ${got}`));
        if (got === "hold") held.push(conn);
        else conn.close();
      })().catch(() => {});
    }
  })().catch(() => {});
  return {
    port: (listener.addr as Deno.NetAddr).port,
    close: () => {
      for (const c of held) {
        try {
          c.close();
        } catch { /* closed */ }
      }
      listener.close();
    },
  };
}

/** A gateway whose daemon network has these places, and the helper's side of its socket. */
async function world(places: Only[], o: GatewayOptions = {}) {
  const dir = await Deno.makeTempDir({ prefix: "io-blue-g-" }), server = there(), dialed: string[] = [];
  const gateway = new Gateway({
    private: dir,
    names: { hostname: "127.0.0.1", port: 1 },
    dial: (ip, port) => (dialed.push(`${ip}:${port}`), { hostname: "127.0.0.1", port: server.port }),
    ...o,
  });
  await gateway.start();
  gateway.serve(`${dir}/daemon.sock`, "daemon", places);
  const open = async (to: string) => {
    const conn = await Deno.connect({ transport: "unix", path: `${dir}/daemon.sock` });
    await conn.write(bytes.encode(`tcp ${to}\n`));
    const ok = new Uint8Array(3), n = await conn.read(ok).catch(() => null);
    if (n !== 3) return (conn.close(), undefined);
    return conn;
  };
  const reach = async (to: string) => {
    const conn = await open(to);
    if (!conn) return "refused";
    await conn.write(bytes.encode("hello"));
    return await all(conn);
  };
  const end = async () => (server.close(), await gateway.close(), await Deno.remove(dir, { recursive: true }).catch(() => {}));
  return { gateway, dialed, open, reach, end };
}

/** This computer's own address in these tests: a public one, which is still no place of a visit's. */
const OWN = "93.184.216.40";
/** Addresses no visit's relay is reached at: this computer's, its network's, a cloud's own, and the computer's public one. */
const NOT_A_VISITS = ["127.0.0.1", "127.0.0.2", "10.0.0.5", "192.168.1.1", "172.16.0.9", "169.254.169.254", "100.64.0.9", "0.0.0.0", OWN];

Deno.test({
  name: "gateway: a visit's relay given as an address is reached only at a public address that is not this computer's own",
  ...opts,
  fn: async () => {
    const w = await world([
      ...NOT_A_VISITS.map((hostname, i) => ({ hostname, port: 7000 + i })),
      { hostname: "93.184.216.34", port: 443 },
    ], { own: new Set([OWN]) });
    try {
      for (const [i, ip] of NOT_A_VISITS.entries()) assertEquals(await w.reach(`${ip} ${7000 + i}`), "refused", ip);
      assertEquals(w.dialed, [], "nothing was called for a visit's relay that is no public address");
      // a public address that is not this computer's is what a visit's relay may be: reached, on its port and no other
      assertEquals(await w.reach("93.184.216.34 443"), "heard: hello");
      assertEquals(await w.reach("93.184.216.34 8443"), "refused");
      assertEquals(w.dialed, ["93.184.216.34:443"]);
      // said again by the door (as when a visit is added), it is the same
      w.gateway.places("daemon", [{ hostname: "127.0.0.1", port: 7000 }, { hostname: "10.0.0.5", port: 443 }]);
      assertEquals([await w.reach("127.0.0.1 7000"), await w.reach("10.0.0.5 443")], ["refused", "refused"]);
      assertEquals(w.dialed.length, 1);
    } finally {
      await w.end();
    }
  },
});

Deno.test({
  name: "gateway: the person's own relay, which the door pins, is reached wherever it is, and only while it is pinned",
  ...opts,
  fn: async () => {
    const pinned = (hostname: string, port: number): Only => ({ hostname, port, pinned: true });
    const w = await world([pinned("127.0.0.1", 7001), pinned("10.0.0.6", 8443), pinned("100.64.0.9", 443), pinned(OWN, 443)], { own: new Set([OWN]) });
    try {
      for (const to of ["127.0.0.1 7001", "10.0.0.6 8443", "100.64.0.9 443", `${OWN} 443`]) assertEquals(await w.reach(to), "heard: hello", to);
      assertEquals(w.dialed, ["127.0.0.1:7001", "10.0.0.6:8443", "100.64.0.9:443", `${OWN}:443`]);
      // a pin is for that place: another port of the same address, or its neighbour, is none
      for (const to of ["127.0.0.1 7002", "10.0.0.7 8443", "10.0.0.6 443"]) assertEquals(await w.reach(to), "refused", to);
      // What is open to a place ends when that is one no more: here the address stays in the list, and the door's pin
      // on it goes (the person's relay moved, and a visit names the old one).
      const held = await w.open("10.0.0.6 8443");
      await held!.write(bytes.encode("hold"));
      const heard = new Uint8Array(64), n = await held!.read(heard);
      assertEquals(text.decode(heard.subarray(0, n ?? 0)), "heard: hold");
      w.gateway.places("daemon", [{ hostname: "10.0.0.6", port: 8443 }, pinned("127.0.0.1", 7001)]);
      const ended = await Promise.race([
        held!.read(new Uint8Array(1)).then((n) => n === null, () => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 2000)),
      ]);
      assertEquals(ended, true, "a connection to a place that lost the door's pin was left open");
      assertEquals(await w.reach("10.0.0.6 8443"), "refused");
      assertEquals(await w.reach("127.0.0.1 7001"), "heard: hello");
    } finally {
      await w.end();
    }
  },
});

Deno.test({
  name: "gateway: a model's pin is called as an address or not at all, and a word that is none is never looked up",
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-blue-g-" }), dialed: string[] = [], looked: string[] = [];
    const gateway = new Gateway({
      private: dir,
      // (what would be called is noted, and nothing is: the question here is only what the gateway hands on)
      dial: (ip, port) => (dialed.push(`${ip} ${port}`), undefined),
      lookup: (name) => (looked.push(name), Promise.resolve([])),
    });
    await gateway.start();
    const url = "http://model.example:8080/v1";
    try {
      // words the pin's pattern takes, and that are no address: a name, numbers a computer reads as one of its own
      // addresses, a part above 255, colons that make none
      for (const as of ["dead", "beef", "cafe", "10", "2130706433", "999.1.1.1", "256.0.0.1", "1:2", "::::", "a:b:c"]) {
        assertEquals(await gateway.probe({ url, as }), { error: "it could not be reached" }, as);
        await assertRejects(() => gateway.point({ url, as }), "invalid model choice");
      }
      // and what the pattern itself refuses stays refused where the gateway is asked directly
      for (const as of ["localhost", "0x7f.1", "127.1", "EXAMPLE", "model.example", ""]) {
        assertEquals(await gateway.probe({ url, as }), { error: "it could not be reached" }, as);
        await assertRejects(() => gateway.point({ url, as }), "invalid model choice");
      }
      assertEquals(dialed, [], "a pin that is no address was handed on to be called");
      assertEquals(looked, [], "a pin was looked up as a name");
      // an address in its one spelling is what a pin is, wherever it is: called as it is, and nothing is looked up
      for (const as of ["192.168.1.50", "127.0.0.1", "::1", "fd00::5"]) await gateway.probe({ url, as });
      assertEquals(dialed, ["192.168.1.50 8080", "127.0.0.1 8080", "::1 8080", "fd00::5 8080"]);
      assertEquals(looked, []);
      await gateway.point({ url, as: "192.168.1.50" });
    } finally {
      await gateway.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "gateway: questions that waited for the model's key together are measured against the hour one by one",
  ...opts,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-blue-gw-" }), word = "BwcHBwcHBwcHBwcHBwcHBw", was = { ...LIMITS };
    const heard: string[] = [];
    const model = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
      heard.push(req.headers.get("x-question") ?? "");
      return new Response("{}", { headers: { "content-type": "application/json" } });
    });
    const base = `http://127.0.0.1:${(model.addr as Deno.NetAddr).port}/v1`;
    // (its key is the door's to give, and has not been given: the vault is locked)
    const gw = new Gateway({ private: dir, model: { base, later: true }, words: [word] });
    await gw.start();
    const ask = async (n: number) => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/model.sock` });
      await conn.write(bytes.encode(`GET /v1/models HTTP/1.1\r\nHost: model\r\nAuthorization: Bearer ${word}\r\nX-Question: ${n}\r\nConnection: close\r\n\r\n`));
      return conn;
    };
    const status = (answer: string) => Number(answer.slice(9, 12));
    try {
      Object.assign(LIMITS, { hourly: 3, model: 64, locked: 10_000 });
      const waiting: Deno.Conn[] = [];
      for (let n = 0; n < 9; n++) waiting.push(await ask(n));
      await new Promise((r) => setTimeout(r, 300)); // (all nine wait for the key now)
      assertEquals(heard, [], "the model was asked without its key");
      await gw.point({ url: base, keyed: "door", key: "the-key-from-the-vault" });
      const answers = await Promise.all(waiting.map(all));
      assertEquals(answers.map(status).sort(), [200, 200, 200, 429, 429, 429, 429, 429, 429], answers.map((a) => a.split("\r\n")[0]).join(" | "));
      assertEquals(heard.length, 3, "the model heard more questions than the hour has room for");
      assert(answers.filter((a) => status(a) === 429).every((a) => /\r\nretry-after: \d+\r\n/i.test(a)), "a question that was refused was not told when to ask again");
      // The hour is full for whoever asks next, with the key there.
      assertEquals(status(await all(await ask(9))), 429);
      assertEquals(heard.length, 3);
    } finally {
      Object.assign(LIMITS, was);
      await gw.close();
      await model.shutdown();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "gateway: a trial key that the door gave up is asked with no more, also where the trial did not hear of it",
  ...opts,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "io-blue-gw-" }), word = "BwcHBwcHBwcHBwcHBwcHBw", was = { ...LIMITS };
    const said: string[] = [], keys: string[] = [];
    // A trial on the loopback: it lends a key, answers what it is asked with one, and hangs up on a request that
    // gives the key up (so that the gateway cannot tell whether it was heard).
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    void (async () => {
      for await (const conn of listener) {
        void (async () => {
          let got = "";
          const piece = new Uint8Array(65536);
          for (let n = await conn.read(piece); n !== null; n = await conn.read(piece)) {
            got += text.decode(piece.subarray(0, n));
            const end = got.indexOf("\r\n\r\n"), length = Number(/\r\ncontent-length: (\d+)/i.exec(got)?.[1] ?? 0);
            if (end >= 0 && got.length >= end + 4 + length) break;
          }
          if (got.includes('"drop":true')) return conn.close();
          const auth = /\r\nauthorization: Bearer (\S+)/i.exec(got)?.[1];
          if (auth) keys.push(auth);
          const body = got.startsWith("POST /model/key ") ? JSON.stringify({ key: "lent-key-1", until: Date.now() + 86_400_000, model: "m", context: 8192, answer: 512 }) : "{}";
          await conn.write(bytes.encode(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`));
          conn.close();
        })().catch(() => {});
      }
    })().catch(() => {});
    const base = `http://127.0.0.1:${(listener.addr as Deno.NetAddr).port}/model`;
    const gw = new Gateway({ private: dir, model: { base, later: true, trial: true }, words: [word], said: (l) => said.push(l), log: () => {} });
    await gw.start();
    const ask = async () => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/model.sock` });
      await conn.write(bytes.encode(`POST /model/v1/chat/completions HTTP/1.1\r\nHost: model\r\nAuthorization: Bearer ${word}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
      return await all(conn);
    };
    try {
      Object.assign(LIMITS, { locked: 300 });
      await gw.trialKey('{"name":"mara","at":5,"sig":"s"}');
      assert(said.some((l) => l.startsWith("trial ok ")), said.join(" | "));
      assertEquals(Number((await ask()).slice(9, 12)), 200);
      assertEquals(keys, ["lent-key-1"], "the trial was not asked with the key it lent");
      // The door gives the key up, and the trial hangs up on it.
      await gw.trialKey('{"name":"mara","at":6,"sig":"s","drop":true}');
      assertEquals(said.at(-1), "trial dropped 0");
      // What is asked next waits for a key, and is told none has come: the trial is not asked with the old one.
      const after = await ask();
      assertEquals([Number(after.slice(9, 12)), keys], [503, ["lent-key-1"]], after.slice(0, 300));
    } finally {
      Object.assign(LIMITS, was);
      await gw.close();
      listener.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});
