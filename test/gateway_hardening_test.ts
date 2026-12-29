// Exercise Gateway at its HTTP and stdin boundaries, including under a sandbox with no socket permissions.
import { parseNamedUnixModelUrl as parseStudioUnix } from "../src/core/studio.ts";
import { Gateway, LIMITS, type ModelProfile, parseNamedUnixModelUrl } from "../src/net/gateway.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";

const posix = { ignore: Deno.build.os === "windows" };
const bytes = new TextEncoder();
const word = (i: number) => String(i).padStart(21, "A") + "A";
const authorization = (i: number) => ({ authorization: `Bearer ${word(i)}` });
const url = "http://127.0.0.1/v1";

/** Stub the OS connection boundary; the handlers, HTTP framing, capability checks and pooling are real. */
function network() {
  const original = { serve: Deno.serve, connect: Deno.connect, lstat: Deno.lstat };
  type Handler = (req: Request, info: { completed: Promise<void> }) => Promise<Response>;
  const handlers = new Map<string, Handler>();
  const history = { dials: [] as string[], closed: 0, writes: "" };
  const upstream = { status: 200, socket: "" };
  Object.assign(Deno, {
    serve(opts: { path?: string }, handler: Handler) {
      handlers.set(opts.path?.split("/").pop() ?? "tcp", handler);
      return { addr: { port: 1 }, finished: Promise.resolve() };
    },
    lstat(path: string) {
      return path === upstream.socket ? Promise.resolve({ isSocket: true }) : original.lstat(path);
    },
    connect(opts: { path?: string; hostname?: string }) {
      history.dials.push(opts.path ?? opts.hostname!);
      return Promise.resolve({
        close: () => history.closed++,
        write(chunk: Uint8Array) {
          history.writes += new TextDecoder().decode(chunk);
          return Promise.resolve(chunk.byteLength);
        },
        async read(out: Uint8Array) {
          await new Promise((done) => setTimeout(done, 0));
          const body = upstream.status === 200 ? '{"data":[{"id":"a"}]}' : "";
          const answer = bytes.encode(
            `HTTP/1.1 ${upstream.status} OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
          );
          out.set(answer);
          return answer.length;
        },
      });
    },
  });
  async function ask(i: number, path: string, method = "GET", body?: BodyInit, target = "tcp") {
    const completed = Promise.withResolvers<void>();
    const req = new Request(`${url}/${path}`, {
      headers: authorization(i),
      method: body !== undefined ? "POST" : "GET",
      body,
    });
    // Bypass Fetch's client-side method normalization to emulate what a server receives on the wire.
    Object.defineProperty(req, "method", { value: method });
    const response = await handlers.get(target)!(req, { completed: completed.promise });
    await response.text();
    completed.resolve();
    return response.status;
  }
  return {
    ask,
    history,
    upstream,
    [Symbol.dispose]: () => {
      Object.assign(Deno, original);
    },
  };
}

Deno.test("named Unix model syntax never grants access to an absolute path", async () => {
  assertEquals(parseNamedUnixModelUrl("unix://0.a_b-1"), { name: "0.a_b-1", path: "" });
  const name = "a".repeat(64);
  assertEquals(parseNamedUnixModelUrl(`unix://${name}:/tenant/v1/`), { name, path: "/tenant/v1" });
  assertEquals(parseStudioUnix(`unix://${name}:/tenant/v1/`), parseNamedUnixModelUrl(`unix://${name}:/tenant/v1/`));
  const gateway = new Gateway();
  for (
    const bad of [
      "",
      `${name}a`,
      "UP",
      ".a",
      "a..b",
      "a/b",
      "/tmp/a.sock",
      "/tmp/a.sock:/v1",
      "a%2fb",
      "a:",
      "a://path",
      "a:/v1/../x",
      "a:/v1//x",
      "a:/./x",
      "a:/%2e",
      "a:/x?y",
      "a:/x#y",
      "a:/x\ny",
    ]
  ) {
    const url = `unix://${bad}`;
    assertEquals(parseNamedUnixModelUrl(url), null, bad);
    assertEquals(parseStudioUnix(url), null, bad);
    await assertRejects(() => gateway.point({ url }));
    await assertRejects(() => gateway.setProfiles([{ id: "a", token: word(0), url }]));
    assert("error" in await gateway.probe({ url }));
  }
  if (Deno.build.os === "windows") await assertRejects(() => gateway.point({ url: "unix://a" }));
});

Deno.test(
  "named model dials require a private directory and real socket, and probe rejects unsafe keys",
  posix,
  async () => {
    const dir = await Deno.makeTempDir(), models = `${dir}/models`;
    await Deno.mkdir(models, { mode: 0o700 });
    using net = network();
    net.upstream.socket = `${models}/a.sock`;
    const gw = new Gateway({ modelsDir: models, words: [word(0)] });
    const url = "unix://a:/tenant/v1";
    try {
      await Deno.symlink(models, `${dir}/link`);
      await Deno.symlink("a.sock", `${models}/alias.sock`);
      await Deno.writeTextFile(`${models}/file.sock`, "ordinary file");
      for (const bad of ["alias", "file", "missing"]) assert("error" in await gw.probe({ url: `unix://${bad}` }));
      net.upstream.socket = `${dir}/link/a.sock`;
      assert("error" in await new Gateway({ modelsDir: `${dir}/link/` }).probe({ url }));
      net.upstream.socket = `${models}/a.sock`;
      await Deno.chmod(models, 0o750);
      assert("error" in await gw.probe({ url }));
      await Deno.chmod(models, 0o700);
      for (const key of ["", "bad\r\nheader: bad", "a b", "a\t", "\x00", "é", "a".repeat(4097)]) {
        assertEquals(await gw.probe({ url, key, as: "unix" }), { error: "invalid model key" });
      }
      assertEquals(net.history.dials, []);
      const reply = await gw.probe({ url, key: "good-key", as: "unix" });
      assert("as" in reply && reply.as === "unix" && reply.count === 1);
      await gw.point({ url: "unix://a" });
      gw.serveModelLoopback();
      assertEquals(await net.ask(0, "models"), 200);
      const bare = new Gateway({ private: `${dir}/gateway` });
      try {
        bare.serveModelLoopback();
        assert("as" in await bare.probe({ url }));
      } finally {
        await bare.close();
      }
      assertEquals(net.history.dials, Array(3).fill(net.upstream.socket));
      assertEquals(net.history.writes.match(/GET (\S+)/g), [
        "GET /tenant/v1/models",
        "GET /v1/models",
        "GET /tenant/v1/models",
      ]);
      assertEquals(net.history.writes.match(/host: localhost/g)?.length, 3);
    } finally {
      await gw.close();
      await Deno.remove(dir, { recursive: true });
    }
  },
);

Deno.test(
  "Unix dials bound UTF-8 sun_path length and close a connection that arrived after timeout",
  posix,
  async () => {
    const dir = await Deno.makeTempDir();
    const max = Deno.build.os === "darwin" ? 103 : 107;
    const folder = `${dir}/é` + "a".repeat(max - bytes.encode(`${dir}/é/a.sock`).length);
    await Deno.mkdir(folder, { mode: 0o700 });
    using net = network();
    const original = { connect: Deno.connect, timeout: LIMITS.connect };
    const stalled = Promise.withResolvers<Deno.UnixConn>();
    let tried = 0, closed = 0;
    try {
      Deno.connect = (() => (++tried, stalled.promise)) as unknown as typeof Deno.connect;
      LIMITS.connect = 20;
      const gw = new Gateway({ modelsDir: folder });
      net.upstream.socket = `${folder}/aa.sock`;
      assert("error" in await gw.probe({ url: "unix://aa" }));
      assertEquals(tried, 0);
      net.upstream.socket = `${folder}/a.sock`;
      assert("error" in await gw.probe({ url: "unix://a" }));
      assertEquals(tried, 1);
      stalled.resolve({ close: () => closed++ } as unknown as Deno.UnixConn);
      await Promise.resolve();
      assertEquals(closed, 1);

      const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<Deno.UnixConn>();
      Deno.connect = (() => (started.resolve(), pending.promise)) as unknown as typeof Deno.connect;
      LIMITS.connect = original.timeout;
      const probing = gw.probe({ url: "unix://a" });
      await started.promise;
      await gw.close();
      assert("error" in await probing);
      pending.resolve({ close: () => closed++ } as unknown as Deno.UnixConn);
      await Promise.resolve();
      assertEquals(closed, 2);
    } finally {
      Deno.connect = original.connect;
      LIMITS.connect = original.timeout;
      await Deno.remove(dir, { recursive: true });
    }
  },
);

Deno.test("run capabilities check JSON on generation routes and are replaced atomically", async () => {
  using net = network();
  const gw = new Gateway({ words: [word(0)] });
  gw.serveModelLoopback();
  const provider: ModelProfile = { id: "p", url, token: word(1), keyed: "door", key: "secret" };
  const run = { ...provider, token: word(2), runId: "r1", allowedModel: "a" };
  const post = (path: string, body: BodyInit, i = 2) => net.ask(i, path, "POST", body);
  const limit = LIMITS.scopedBody;
  try {
    await gw.point({ url });
    await gw.setProfiles([provider, run]);
    for (const route of ["chat/completions", "completions", "responses", "messages", "messages/?x=1"]) {
      for (const invalid of ["", "bad", "null", "{}", '{"model":"b"}', '{"model":["a"]}']) {
        assertEquals(await post(route, invalid), 403);
      }
    }
    // Non-generation endpoints cannot bypass a run token's allowedModel scope.
    for (const blocked of ["embeddings", "images/generations", "audio/speech", "models/b:generateContent"]) {
      assertEquals(await post(blocked, '{"model":"b"}'), 403);
    }
    LIMITS.scopedBody = 32;
    assertEquals(await post("responses", " ".repeat(33)), 413);
    assertEquals(await post("responses", new Blob([" ".repeat(33)]).stream()), 413);
    assertEquals(net.history.dials, []);
    LIMITS.scopedBody = limit;
    assertEquals(await post("chat/completions", new Blob(['{"model":"b","model":"a","prompt":"é"}']).stream()), 200);
    assertEquals(await net.ask(2, "models"), 200);
    assertEquals(await post("responses", '{"model":"b"}', 1), 200);
    assert(net.history.writes.includes('{"model":"a","prompt":"é"}'));
    assert(net.history.writes.includes('{"model":"b"}'));
    assertEquals(net.history.writes.match(/authorization: Bearer secret/g)?.length, 3);
    assert(!net.history.writes.includes(word(2)));
    for (
      const invalid of [
        { ...run, token: word(0) },
        { ...run, token: provider.token },
        { ...run, allowedModel: undefined },
        { ...run, allowedModel: "bad\n" },
        { ...run, runId: "a/b" },
      ]
    ) await assertRejects(() => gw.setProfiles([provider, invalid]));
    assertEquals(await post("responses", '{"model":"a"}'), 200);
    await gw.setProfiles([provider, { ...run, allowedModel: "b" }]);
    assertEquals(await post("responses", '{"model":"a"}'), 403);
    await gw.setProfiles([provider]);
    assertEquals(await post("responses", '{"model":"b"}'), 401);
    await gw.setProfiles([{ ...provider, hourly: 4 }, { ...run, hourly: 4 }]);
    assertEquals(await post("responses", '{"model":"a"}'), 429, "provider quota survives run changes");
  } finally {
    LIMITS.scopedBody = limit;
    await gw.close();
  }
});

Deno.test("revoking one run during upload leaves another run on the same provider usable", async () => {
  using net = network();
  const gw = new Gateway();
  gw.serveModelLoopback();
  const first = { id: "p", runId: "first", token: word(1), url, allowedModel: "a", maxConcurrent: 1 };
  const second = { ...first, runId: "second", token: word(2) };
  const upload = new TransformStream<Uint8Array, Uint8Array>();
  const writer = upload.writable.getWriter();
  try {
    await gw.setProfiles([first, second]);
    const sending = net.ask(1, "messages", "pOsT", upload.readable);
    await writer.write(bytes.encode('{"model":"a"}'));
    assertEquals(await net.ask(2, "models"), 503, "the upload occupies the provider's only slot");
    await gw.setProfiles([second]);
    await writer.close();
    assertEquals(await sending, 503);
    assertEquals(net.history.dials, []);
    assertEquals(await net.ask(2, "models"), 200);
  } finally {
    await gw.close();
  }
});

Deno.test("mixed-case TRACE and CONNECT are refused on secret, profile, and default model routes", posix, async () => {
  const dir = await Deno.makeTempDir();
  using net = network();
  const gw = new Gateway({ private: dir, model: { base: url }, words: [word(0)] });
  const send = (method: string, target: string, i: number) => net.ask(i, "models", method, undefined, `${target}.sock`);
  try {
    await gw.start();
    await gw.setProfiles([{ id: "profile", url, token: word(1) }]);
    for (const method of ["tRaCe", "conNect"]) {
      assertEquals(await send(method, "secret", 0), 405);
      assertEquals(await send(method, "model", 0), 405);
      assertEquals(await send(method, "model", 1), 405);
    }
    assertEquals(await send("pAtCh", "model", 1), 200);
    assertEquals(net.history.dials.length, 1);
    assert(net.history.writes.startsWith("PATCH /v1/models HTTP/1.1"));
  } finally {
    await gw.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a HEAD, 204, 205 or 304 response retires its upstream connection", async () => {
  using net = network();
  const gw = new Gateway({ words: [word(0)] });
  gw.serveModelLoopback();
  try {
    await gw.point({ url });
    assertEquals(await net.ask(0, "models", "HEAD"), 200);
    for (const status of [204, 205, 304, 200, 200]) {
      net.upstream.status = status;
      assertEquals(await net.ask(0, "models"), status);
    }
    assertEquals(net.history.dials.length, 5);
    assertEquals(net.history.closed, 4);
  } finally {
    await gw.close();
  }
  assertEquals(net.history.closed, 5);
});

Deno.test("standalone Gateway accepts a full profiles snapshot and closes on Door stdin EOF", posix, async () => {
  const dir = await Deno.makeTempDir(), models = `${dir}/providers`;
  // Keep the event loop live until the real stdin reader closes the listener.
  const preload = `
    Deno.networkInterfaces = () => [];
    Deno.serve = () => ({ addr: { port: 1 }, finished: Promise.resolve() });
    Deno.listen = () => {
      const timer = setInterval(() => {}, 1000);
      return {
        accept: () => new Promise(() => {}),
        close() { clearInterval(timer); console.log("closed"); },
      };
    };
    Deno.lstat = (path) => { console.log("checked " + path); return Promise.reject(new Error()); };
  `;
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--quiet",
      "--allow-read",
      `--allow-write=${dir}`,
      `--preload=data:text/javascript;base64,${btoa(preload)}`,
      new URL("../src/net/gateway.ts", import.meta.url).pathname,
      "--loopback-model",
      "--dir",
      `${dir}/net`,
      "--private",
      `${dir}/gateway`,
      "--models-dir",
      models,
      "sandbox",
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    clearEnv: true,
    env: { DENO_DIR: Deno.env.get("DENO_DIR") ?? "", DENO_NO_UPDATE_CHECK: "1" },
    signal: AbortSignal.timeout(5_000),
  }).spawn();
  try {
    // 32 providers plus trial and 8 + 32 runs. Quote-heavy keys maximize JSON escaping.
    const profiles = Array.from({ length: 73 }, (_, i) => ({
      id: `p${i % 33}`,
      token: word(i),
      url: url.padEnd(2000, "x"),
      keyed: "door",
      key: '"'.repeat(4096),
      ...(i < 33 ? {} : { runId: `r${i}`, allowedModel: "a" }),
    }));
    const input = child.stdin.getWriter();
    await input.write(
      bytes.encode(`profiles 1 ${JSON.stringify(profiles)}\nprobe 2 {"url":"unix://a"}\nprofiles 3 []\n`),
    );
    await input.close();
    const result = await child.output();
    const out = new TextDecoder().decode(result.stdout);
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    for (const line of ["profiles 1", `checked ${models}`, "profiles 3", "closed"]) {
      assert(out.split("\n").includes(line), out);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
