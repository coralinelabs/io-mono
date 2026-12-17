// A secret that is bound to a host (SPEC §12): used at the gateway's own address in the sandbox of the person's own
// agent, added to requests for that host on the gateway's side, and never inside. Played with the helper's side of
// the socket spoken by the test, a resolver that answers what the test says, and a web server with a certificate of
// its own in the place of the host (made by the computer's openssl for each run; without one these are not run).
import { boundSecrets, Gateway, type GatewayOptions, INSIDE, LIMITS, nameQuestion } from "../src/net/gateway.ts";
import { assert, assertEquals } from "./assert.ts";

const text = new TextDecoder(), bytes = new TextEncoder();
const opts = { sanitizeResources: false, sanitizeOps: false };
const openssl = async (...args: string[]) => (await new Deno.Command("openssl", { args, stdin: "null", stdout: "null", stderr: "null" }).output().catch(() => ({ success: false }))).success;
const HAVE = await openssl("version");

/** An authority of the test's own, and a certificate it gives for these names. */
async function certified(names: string[]): Promise<{ ca: string; cert: string; key: string }> {
  const d = await Deno.makeTempDir({ prefix: "io-ca-" });
  await Deno.writeTextFile(`${d}/ext`, `subjectAltName=${names.map((n) => `DNS:${n}`).join(",")}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n`);
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  assert(await openssl("req", "-x509", ...ec, "-keyout", `${d}/ca.key`, "-out", `${d}/ca.crt`, "-days", "2", "-subj", "/CN=a test's authority", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"));
  assert(await openssl("req", "-new", ...ec, "-keyout", `${d}/host.key`, "-out", `${d}/host.csr`, "-subj", `/CN=${names[0]}`));
  assert(await openssl("x509", "-req", "-in", `${d}/host.csr`, "-CA", `${d}/ca.crt`, "-CAkey", `${d}/ca.key`, "-CAcreateserial", "-out", `${d}/host.crt`, "-days", "2", "-extfile", `${d}/ext`));
  const out = { ca: await Deno.readTextFile(`${d}/ca.crt`), cert: await Deno.readTextFile(`${d}/host.crt`), key: await Deno.readTextFile(`${d}/host.key`) };
  await Deno.remove(d, { recursive: true });
  return out;
}

async function all(conn: Deno.Conn): Promise<string> {
  const parts: Uint8Array[] = [], piece = new Uint8Array(65536);
  for (let n = await conn.read(piece).catch(() => null); n !== null; n = await conn.read(piece).catch(() => null)) parts.push(piece.slice(0, n));
  try {
    conn.close();
  } catch { /* closed */ }
  return text.decode(await new Blob(parts as BlobPart[]).arrayBuffer());
}

interface Asked {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * The world of one test: a host with a certificate for `api.secret.test` and `git.secret.test`, a resolver that
 * answers each name with what `where` says, and a gateway with two sandboxes' networks (the agent's own, and the
 * visits account's).
 */
async function world(o: GatewayOptions = {}) {
  const tls = await certified(["api.secret.test", "git.secret.test"]), asked: Asked[] = [], dialed: string[] = [];
  let answer: (a: Asked) => Response | Promise<Response> = () => new Response("ok");
  const host = Deno.serve({ hostname: "127.0.0.1", port: 0, cert: tls.cert, key: tls.key, onListen: () => {} }, async (req) => {
    const u = new URL(req.url), a = { method: req.method, path: u.pathname + u.search, headers: Object.fromEntries(req.headers), body: await req.text() };
    asked.push(a);
    return await answer(a);
  });
  const where: Record<string, string[]> = { "api.secret.test": ["93.184.216.34"], "git.secret.test": ["192.168.1.9", "93.184.216.35"], "other.secret.test": ["93.184.216.34"], "inside.secret.test": ["10.0.0.5", "127.0.0.1"] };
  const names = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  void (async () => {
    for await (const conn of names) {
      void (async () => {
        const piece = new Uint8Array(4096), n = await conn.read(piece) ?? 0, q = piece.subarray(2, n);
        let at = 12, name = "";
        for (; q[at]; at += q[at] + 1) name += (name ? "." : "") + text.decode(q.subarray(at + 1, at + 1 + q[at]));
        const ips = where[name] ?? [], out = [...q.subarray(0, at + 5)];
        out[2] = 0x81, out[3] = 0x80, out[7] = ips.length;
        for (const ip of ips) out.push(0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip.split(".").map(Number));
        await conn.write(new Uint8Array([out.length >> 8, out.length & 255, ...out]));
        conn.close();
      })().catch(() => {});
    }
  })().catch(() => {});
  const dir = await Deno.makeTempDir({ prefix: "io-g-" }), refused: string[] = [];
  const gateway = new Gateway({
    private: dir,
    log: (line) => refused.push(line),
    names: { hostname: "127.0.0.1", port: (names.addr as Deno.NetAddr).port },
    dial: (ip, port) => (dialed.push(`${ip}:${port}`), { hostname: "127.0.0.1", port: host.addr.port }),
    ca: [tls.ca],
    ...o,
  });
  await gateway.start();
  gateway.serve(`${dir}/gateway.sock`, "sandbox");
  gateway.serve(`${dir}/visits.sock`, "visits");
  /** A request as a program in a sandbox makes it, at the gateway's address for secrets; what came back, whole. */
  const ask = async (request: string, network = "gateway") => {
    const conn = await Deno.connect({ transport: "unix", path: `${dir}/${network}.sock` });
    await conn.write(bytes.encode(`tcp ${INSIDE.gateway} ${INSIDE.secrets}\n`));
    const ok = new Uint8Array(3);
    if (await conn.read(ok) !== 3 || text.decode(ok) !== "ok\n") return (conn.close(), "");
    await conn.write(bytes.encode(request));
    return await all(conn);
  };
  const get = (path: string, more = "", network?: string) => ask(`GET ${path} HTTP/1.1\r\nHost: ${INSIDE.gateway}:${INSIDE.secrets}\r\n${more}Connection: close\r\n\r\n`, network);
  const end = async () => (await gateway.close(), names.close(), await host.shutdown(), await Deno.remove(dir, { recursive: true }).catch(() => {}));
  return { gateway, asked, dialed, refused, ask, get, end, answers: (fn: typeof answer) => answer = fn };
}

// (each with the word of its address, which the door makes when it keeps the secret: 16 bytes, here of one value each)
const word = (n: number) => btoa(String.fromCharCode(...new Uint8Array(16).fill(n))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const API = { name: "API_KEY", host: "api.secret.test", prefix: "/", auth: "bearer" as const, cap: word(1), value: "the-real-key" };
const GIT = { name: "GIT_TOKEN", host: "git.secret.test", prefix: "/acme/", auth: "basic" as const, user: "x-access-token", cap: word(2), value: "tok_real" };
const KEY = { name: "X_KEY", host: "api.secret.test", prefix: "/", auth: "header" as const, header: "X-Api-Key", cap: word(3), value: "hdr-real ✓" };
const CAPS: Record<string, string> = { API_KEY: API.cap, GIT_TOKEN: GIT.cap, X_KEY: KEY.cap, INSIDE_KEY: API.cap, OTHER_KEY: API.cap, NOWHERE_KEY: API.cap };

Deno.test({
  name: "gateway: a request for a bound secret's name is the same request for its host, over TLS under the host's name, with the secret added outside the sandbox",
  ignore: !HAVE,
  ...opts,
  fn: async () => {
    const w = await world();
    try {
      w.gateway.secrets([API, GIT, KEY]);
      // bearer: the secret is the request's one credential (what it carried as Authorization or Cookie goes nowhere); everything else of it passes as it came
      const got = await w.get(`/API_KEY-${CAPS.API_KEY}/v1/things?x=1&y=%20z`, "Authorization: Bearer a-word-from-inside\r\nX-Other: 1\r\nCookie: c=d\r\nAccept-Encoding: gzip\r\n");
      assert(got.startsWith("HTTP/1.1 200") && got.includes("ok"), got.slice(0, 200));
      assertEquals(w.asked.length, 1);
      const a = w.asked[0];
      assertEquals([a.method, a.path, a.headers.host, a.headers.authorization, a.headers["x-other"], a.headers.cookie], ["GET", "/v1/things?x=1&y=%20z", "api.secret.test", "Bearer the-real-key", "1", undefined]);
      assert(!JSON.stringify(a).includes("a-word-from-inside"));
      assertEquals(w.dialed, ["93.184.216.34:443"]);
      // the name alone is the host's root
      await w.get(`/API_KEY-${CAPS.API_KEY}`);
      assertEquals(w.asked[1].path, "/");
      // basic, as git sends its requests: the user with it, in the one header
      await w.get(`/GIT_TOKEN-${CAPS.GIT_TOKEN}/acme/io.git/info/refs?service=git-upload-pack`);
      assertEquals([w.asked[2].path, w.asked[2].headers.host, w.asked[2].headers.authorization], ["/acme/io.git/info/refs?service=git-upload-pack", "git.secret.test", `Basic ${btoa("x-access-token:tok_real")}`]);
      // (its name is answered with an address of this computer's network first: the first that is the public internet's is taken)
      assertEquals(w.dialed.at(-1), "93.184.216.35:443");
      // a header of its own: under that name, in place of what the request carried there; and the request's own Authorization goes nowhere either
      await w.get(`/X_KEY-${CAPS.X_KEY}/v2`, "x-api-key: mine\r\nAuthorization: Bearer theirs\r\n");
      assertEquals([w.asked[3].path, w.asked[3].headers.authorization], ["/v2", undefined]);
      // (the value's own bytes, as UTF-8: a header is read byte by byte at the other end)
      assertEquals([...w.asked[3].headers["x-api-key"]].map((c) => c.charCodeAt(0)), [...bytes.encode("hdr-real ✓")]);
      // a body goes as it came, of the size it said or in pieces that say their own; and what the host answers comes back
      w.answers((q) => new Response(`got ${q.body.length}: ${q.body.slice(0, 12)}`, { status: 201, headers: { "x-from": "host", "set-cookie": "s=1" } }));
      const body = JSON.stringify({ hello: "world", pad: "p".repeat(5000) });
      const posted = await w.ask(`POST /API_KEY-${CAPS.API_KEY}/v1/items HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      assert(posted.startsWith("HTTP/1.1 201") && posted.includes(`got ${body.length}: {"hello":"wo`) && /x-from: host/i.test(posted) && !/set-cookie/i.test(posted), posted.slice(0, 300));
      assertEquals([w.asked[4].method, w.asked[4].body, w.asked[4].headers["content-type"]], ["POST", body, "application/json"]);
      const pieces = await w.ask(`PUT /API_KEY-${CAPS.API_KEY}/v1/items/7 HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n`);
      assert(pieces.startsWith("HTTP/1.1 201") && pieces.includes("got 11: hello world"), pieces.slice(0, 300));
      // an answer without a body, an answer to HEAD, and a redirect, which is passed back as one (it is not followed here)
      w.answers(() => new Response(null, { status: 204 }));
      assert((await w.ask(`DELETE /API_KEY-${CAPS.API_KEY}/v1/items/7 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)).startsWith("HTTP/1.1 204"));
      w.answers(() => new Response("a body nobody is sent", { headers: { "x-size": "21" } }));
      const head = await w.ask(`HEAD /API_KEY-${CAPS.API_KEY}/v1 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      assert(head.startsWith("HTTP/1.1 200") && /x-size: 21/i.test(head) && !head.includes("nobody"), head);
      w.answers(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/x" } }));
      const moved = await w.get(`/API_KEY-${CAPS.API_KEY}/old`);
      assert(moved.startsWith("HTTP/1.1 302") && /location: https:\/\/elsewhere\.example\/x/i.test(moved), moved);
      // a long answer comes back whole, piece by piece
      w.answers(() => new Response(new ReadableStream({ start: (c) => (Array.from({ length: 50 }, (_, i) => c.enqueue(bytes.encode(`${i}:${"z".repeat(4000)}\n`))), c.close()) })));
      const long = await w.get(`/API_KEY-${CAPS.API_KEY}/stream`);
      assert(long.includes("0:zzz") && long.includes("49:zzz") && long.length > 200_000, `${long.length}`);
      assertEquals(w.refused, []);
    } finally {
      await w.end();
    }
  },
});

Deno.test({
  name: "gateway: a bound secret goes beneath its prefix and nowhere else on its host, to no address of the computer's own network, to no host that is not the one its certificate names, and never for a page in a browser",
  ignore: !HAVE,
  ...opts,
  fn: async () => {
    const w = await world();
    try {
      w.gateway.secrets([API, GIT, { ...API, name: "INSIDE_KEY", host: "inside.secret.test" }, { ...API, name: "OTHER_KEY", host: "other.secret.test" }, { ...API, name: "NOWHERE_KEY", host: "nowhere.secret.test" }]);
      // beneath its prefix, in the plain spelling: what would leave it once someone on the way decodes it is not asked
      for (const path of [`/GIT_TOKEN-${CAPS.GIT_TOKEN}/`, `/GIT_TOKEN-${CAPS.GIT_TOKEN}/other-org/x.git`, `/GIT_TOKEN-${CAPS.GIT_TOKEN}/acme`, `/GIT_TOKEN-${CAPS.GIT_TOKEN}/acme/../other/x`, `/GIT_TOKEN-${CAPS.GIT_TOKEN}/acme/%2e%2e/other/x`, `/GIT_TOKEN-${CAPS.GIT_TOKEN}/acme/..%2fother`, `/GIT_TOKEN-${CAPS.GIT_TOKEN}/acme/a;b/c`, `/GIT_TOKEN-${CAPS.GIT_TOKEN}/acme//x`, `/GIT_TOKEN-${CAPS.GIT_TOKEN}/acme/a%5c..%5cb`]) {
        assert((await w.get(path)).startsWith("HTTP/1.1 403"), path);
      }
      // a name under which no bound secret is kept (one that is not bound is nothing the gateway was told of), and one
      // that is, without the word of its address or with another's: all answered alike, and nothing is asked of a host
      const others = [`/LOGIN_CODE-${API.cap}/x`, "/api_key/x", `/API_KEYS-${API.cap}/x`, "/API_KEY%2f/x", "/API_KEY/x", `/API_KEY-${GIT.cap}/x`, `/API_KEY-${API.cap.slice(0, -1)}w/x`, `/API_KEY-${API.cap}x/y`];
      for (const path of ["/", ...others]) assert((await w.get(path)).startsWith("HTTP/1.1 404") && (await w.get(path)).endsWith("no secret of that name is kept for a host"), path);
      assertEquals(w.asked.length, 0);
      // what decides is the word, and nothing a browser says or leaves out: with it, a request that says where it comes from goes
      assert((await w.get(`/API_KEY-${API.cap}/v1`, "Origin: https://evil.example\r\nSec-Fetch-Mode: no-cors\r\n")).startsWith("HTTP/1.1 200"));
      w.asked.length = 0;
      // a host whose name is answered with addresses of this computer or its network only: nothing is dialed
      assert((await w.get(`/INSIDE_KEY-${CAPS.INSIDE_KEY}/v1`)).startsWith("HTTP/1.1 502"));
      // a host nobody answers for
      assert((await w.get(`/NOWHERE_KEY-${CAPS.NOWHERE_KEY}/v1`)).startsWith("HTTP/1.1 502"));
      assertEquals([w.asked.length, w.dialed.slice(1)], [0, []]);
      w.dialed.length = 0;
      // whoever stands at the host's address must be the host by its certificate: this one is certified for other names
      assert((await w.get(`/OTHER_KEY-${CAPS.OTHER_KEY}/v1`)).startsWith("HTTP/1.1 502"));
      assertEquals([w.asked.length, w.dialed], [0, ["93.184.216.34:443"]]);
      // the visits account's network, and every other, has no such address at all: only the person's own agent's sandbox
      assertEquals(await w.get(`/API_KEY-${CAPS.API_KEY}/v1`, "", "visits"), "");
      assert(w.refused.some((l) => l.includes("visits") && l.includes(`refused ${INSIDE.gateway} port ${INSIDE.secrets}`)), w.refused.join("; "));
      assertEquals(w.asked.length, 0);
      // only so many under way at once; and a secret the door no longer says is not used
      const most = LIMITS.secrets;
      LIMITS.secrets = 2;
      try {
        let go!: () => void;
        const held = new Promise<void>((r) => go = r);
        w.answers(async () => (await held, new Response("late")));
        const slow = [w.get(`/API_KEY-${CAPS.API_KEY}/a`), w.get(`/API_KEY-${CAPS.API_KEY}/b`)];
        while (w.asked.length < 2) await new Promise((r) => setTimeout(r, 20));
        assert((await w.get(`/API_KEY-${CAPS.API_KEY}/c`)).startsWith("HTTP/1.1 503"));
        go();
        assert((await Promise.all(slow)).every((r) => r.includes("late")));
        await new Promise((r) => setTimeout(r, 50));
        assert((await w.get(`/API_KEY-${CAPS.API_KEY}/d`)).startsWith("HTTP/1.1 200"));
      } finally {
        LIMITS.secrets = most;
      }
      w.gateway.secrets([GIT]);
      assert((await w.get(`/API_KEY-${CAPS.API_KEY}/v1`)).startsWith("HTTP/1.1 404"));
    } finally {
      await w.end();
    }
  },
});

Deno.test("gateway: what the door says of its bound secrets is taken only in the form each has, and a name's question is one plain question", () => {
  assertEquals(boundSecrets([API, GIT, KEY]), [{ ...API, user: undefined, header: undefined }, { ...GIT, header: undefined }, { ...KEY, user: undefined }]);
  const bad: unknown[] = [
    null, "x", { ...API, name: "api" }, { ...API, host: "API.example" }, { ...API, host: "a b" }, { ...API, prefix: "v1" }, { ...API, prefix: "/a b/" }, { ...API, auth: "digest" },
    { ...GIT, user: undefined }, { ...GIT, user: "a:b" }, { ...KEY, header: undefined }, { ...KEY, header: "Host" }, { ...KEY, header: "Content-Length" }, { ...KEY, header: "X Key" },
    { ...API, cap: undefined }, { ...API, cap: "short" }, { ...API, cap: `${API.cap.slice(0, -1)}B` },
    { ...API, value: "" }, { ...API, value: "two\nlines" }, { ...API, value: "a\rb" }, { ...API, value: "x".repeat(4097) }, { ...API, value: 7 },
  ];
  for (const b of bad) assertEquals(boundSecrets([b]), [], JSON.stringify(b)?.slice(0, 80));
  assertEquals(boundSecrets({ not: "a list" }), []);
  assertEquals(boundSecrets(Array(100).fill(API)).length, 64);
  // a question for a name's IPv4 addresses: one question, asked on, of the class everything is in
  const q = nameQuestion("api.github.com")!;
  assertEquals([...q.subarray(2, 12)], [0x01, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  assertEquals(text.decode(q.subarray(12)), "\x03api\x06github\x03com\x00\x00\x01\x00\x01");
  for (const not of ["", "a..b", ".a", `${"a".repeat(64)}.org`, "UPPER.org", "a b.org", `${"a.".repeat(127)}org`]) assertEquals(nameQuestion(not), undefined, not);
});

Deno.test({
  name: "gateway: the answer of a secret's host is read strictly or not at all; TRACE and CONNECT carry no secret; the target is judged as it was sent; a hop's own fields go nowhere; and a secret that changed is not sent",
  ignore: !HAVE,
  ...opts,
  fn: async () => {
    const tls = await certified(["api.secret.test"]), asked: string[] = [];
    // a host that answers exactly what the test says for each path, and notes what it was asked
    const answers: Record<string, string> = {
      "/twice": "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 3\r\n\r\nhello",
      "/gzip": "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\nContent-Length: 5\r\n\r\nhello",
      "/both": "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
      "/and-length": "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
      "/smuggled": "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhelloSMUGGLED\r\n0\r\n\r\n",
      "/folded": "HTTP/1.1 200 OK\r\nX-A: 1\r\n folded\r\nContent-Length: 2\r\n\r\nok",
      "/interim": "HTTP/1.1 100 Continue\r\n\r\n".repeat(3000) + "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
      "/trailers": "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n" + "X-T: 1\r\n".repeat(9000) + "\r\n",
      "/hop": "HTTP/1.1 200 OK\r\nConnection: X-Drop\r\nX-Drop: 1\r\nX-Keep: 2\r\nContent-Length: 2\r\n\r\nok",
      "/chunked": "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\nX-T: 1\r\n\r\n",
      "/silent": "",
    };
    const host = Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert: tls.cert, key: tls.key });
    void (async () => {
      for await (const conn of host) {
        void (async () => {
          const piece = new Uint8Array(65536), n = await conn.read(piece) ?? 0, head = text.decode(piece.subarray(0, n)), path = head.split(" ")[1] ?? "";
          asked.push(head);
          if (path === "/silent") return; // (it never answers: the gateway does not wait for ever)
          await conn.write(bytes.encode(answers[path] ?? "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"));
          conn.close();
        })().catch(() => {});
      }
    })().catch(() => {});
    let slow = 0;
    const names = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    void (async () => {
      for await (const conn of names) {
        void (async () => {
          const piece = new Uint8Array(4096), n = await conn.read(piece) ?? 0, q = piece.subarray(2, n);
          let at = 12;
          for (; q[at]; at += q[at] + 1);
          const out = [...q.subarray(0, at + 5)];
          out[2] = 0x81, out[3] = 0x80, out[7] = 1;
          out.push(0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34);
          if (slow) await new Promise((r) => setTimeout(r, slow));
          await conn.write(new Uint8Array([out.length >> 8, out.length & 255, ...out]));
          conn.close();
        })().catch(() => {});
      }
    })().catch(() => {});
    const dir = await Deno.makeTempDir({ prefix: "io-g-" }), head = LIMITS.head;
    const gateway = new Gateway({ private: dir, names: { hostname: "127.0.0.1", port: (names.addr as Deno.NetAddr).port }, dial: () => ({ hostname: "127.0.0.1", port: host.addr.port }), ca: [tls.ca] });
    await gateway.start();
    gateway.serve(`${dir}/gateway.sock`, "sandbox");
    gateway.secrets([API]);
    const ask = async (request: string) => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/gateway.sock` });
      await conn.write(bytes.encode(`tcp ${INSIDE.gateway} ${INSIDE.secrets}\n`));
      await conn.read(new Uint8Array(3));
      await conn.write(bytes.encode(request));
      return await all(conn);
    };
    const at = (rest: string) => `/API_KEY-${API.cap}${rest}`;
    const get = (rest: string, method = "GET", more = "") => ask(`${method} ${at(rest)} HTTP/1.1\r\nHost: x\r\n${more}Connection: close\r\n\r\n`);
    try {
      // one length, or chunked alone, with exact separators, within the budget for heads: anything else is no answer
      for (const path of ["/twice", "/gzip", "/both", "/and-length", "/folded", "/interim"]) assert((await get(path)).startsWith("HTTP/1.1 502"), path);
      const smuggled = await get("/smuggled");
      assert(!smuggled.includes("SMUGGLED") && !smuggled.endsWith("0\r\n\r\n"), JSON.stringify(smuggled.slice(-60)));
      const trailers = await get("/trailers");
      assert(!trailers.endsWith("0\r\n\r\n"), "trailers beyond the heads' budget end the answer");
      const fine = await get("/chunked");
      assert(fine.startsWith("HTTP/1.1 200") && fine.includes("hello") && fine.includes(" world"), fine);
      // the fields a hop's Connection names are that hop's: neither the request's nor the answer's are passed on
      const hop = await get("/hop", "GET", "Connection: X-Hop\r\nX-Hop: 1\r\nX-Other: 2\r\n");
      assert(/x-keep: 2/i.test(hop) && !/x-drop/i.test(hop), hop);
      assert(!/x-hop/i.test(asked.at(-1)!) && /x-other: 2/i.test(asked.at(-1)!), asked.at(-1));
      // TRACE and CONNECT are refused before any secret is looked up: the host hears nothing
      const before = asked.length;
      assert((await get("/v1", "TRACE")).startsWith("HTTP/1.1 405"));
      assertEquals(asked.length, before);
      // the target as it was sent: a segment of dots only is refused, encoded or not, and what is sent on is what was judged
      for (const rest of ["/a/../b", "/a/./b", "/a/.../b", "/.."]) assert((await get(rest)).startsWith("HTTP/1.1 403"), rest);
      assertEquals(asked.length, before);
      await get("/a/%2e%2e/b?q=%20x");
      assert(asked.at(-1)!.startsWith("GET /a/%2e%2e/b?q=%20x HTTP/1.1\r\n"), asked.at(-1));
      // a length said twice is not one
      assert((await ask(`POST ${at("/x")} HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`)).startsWith("HTTP/1.1 400"));
      // removed (or changed) while a request was on its way: when the credential is to be written, it is not sent
      slow = 500;
      const sent = asked.length, flying = get("/in-flight");
      await new Promise((r) => setTimeout(r, 150));
      gateway.secrets([{ ...API, value: "the-next-key" }]);
      assert((await flying).startsWith("HTTP/1.1 404"));
      assertEquals(asked.slice(sent), [""], "the connection was made, and nothing was written on it");
      gateway.secrets([API]);
      slow = 0;
      // a host that never answers is not waited for beyond the deadline of an answer's head
      LIMITS.head = 300;
      const t0 = Date.now();
      assert((await get("/silent")).startsWith("HTTP/1.1 502") && Date.now() - t0 < 3000);
    } finally {
      LIMITS.head = head;
      await gateway.close();
      host.close();
      names.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});
