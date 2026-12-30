// Blue-team hardening of the gateway (src/net/gateway.ts), held as invariants.
//
// BLUE-09 (the red team's "Gateway F1"): the daemon's network reaches named places only: the person's own relay, which
// the door pins, and the relays of the visits that stand, which the other boxes named. Since PR #10 a visit's relay is
// reached only at a public address that is not this computer's own. That held for a relay given by a name; one given
// as an address (`https://127.0.0.1:8443`, `https://10.0.0.5`, or the same in a spelling a URL takes for it, as
// `https://2130706433`) went by `ip === p.hostname` and was reached wherever it was: whoever is visited chose a port
// of this computer, or of its network, for the daemon to call.
//
// Everything here is on this computer's loopback: `dial` turns each address the gateway would call into a local server.
import { Gateway, type GatewayOptions, type Only } from "../src/net/gateway.ts";
import { assertEquals } from "./assert.ts";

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
