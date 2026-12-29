// Exercise the Door side of dispatch with real Studio snapshots and no workspace or network listeners.
import { assert, assertEquals, assertRejects } from "./assert.ts";
import {
  type AgentGraph,
  isModelStudioState,
  isStoredStudio,
  modelNamed,
  normalizeProviderInput,
  type StoredStudio,
} from "../src/core/studio.ts";
import { canActivateModelUrl, type Choice, isChoice, Model } from "../src/exec/model.ts";
import { hostLabel, isLocalEndpoint, Studio, type StudioDeps } from "../src/exec/studio.ts";
import { type AgentPlace, taskOf, Tasks } from "../src/exec/tasks.ts";
import { Gateway, type ModelProfile } from "../src/net/gateway.ts";

const binding = { providerId: "default", model: "review" };
const seat = { graphId: "first", seatId: "a" };
const run = { runId: "123456abcdef", ...seat, ...binding };
const task = { user: "editor", run: run.runId, task: "test" };
const url = "https://example.com/v1";

function graph(id: string, model: string): AgentGraph {
  return {
    id, name: id, orchestrator: binding,
    subagents: [{
      agent: "editor", id: "a", binding: { kind: "provider", ...binding, model },
      subsub: { count: 2, providerId: "default", model: "worker-" + model },
    }],
  };
}

function fixture(options: Partial<StudioDeps> = {}) {
  const state = {
    moved: 0, legacyReads: 0, unsealed: 0, choices: 0,
    profiles: [] as ModelProfile[],
    key: "kept-key" as string | undefined,
    stored: {
      n: 0,
      providers: [{ id: "default", label: "Default", as: "public", key: true, url }],
      graphs: [graph("first", "review"), graph("second", "code")],
      activeGraphId: "first",
    } as StoredStudio | undefined,
  };
  const gateway = new Gateway();
  const studio = new Studio({
    vault: {
      get studio() { return state.stored; },
      locked: false, choice: { url, name: "review", as: "public", key: true }, hasModel: true,
      modelKey: () => (state.legacyReads++, "legacy-key"),
      hasProviderKey: () => !!state.key,
      providerKey: () => state.key,
      setStudio: (stored, opts) => {
        state.stored = stored;
        if (opts?.keyUpdate) state.key = opts.keyUpdate.key ?? undefined;
        if (opts?.choiceSync) state.choices++;
        return Promise.resolve();
      },
    },
    probe: ({ as }) => Promise.resolve({ status: 200, count: 1, models: [{ id: "review" }], as: as ?? "public" }),
    gatewayHost: () => "gateway",
    unseal: () => Promise.resolve((state.unsealed++, "sealed-key")),
    secretNames: () => [],
    secret: () => undefined,
    log: () => {},
    installedAgents: () => Promise.resolve([{ name: "editor", protocol: "acp", supportsManagedModel: true }]),
    pointProfiles: async (profiles) => {
      await gateway.setProfiles(profiles);
      state.profiles = profiles;
    },
    onOrchestratorChanged: () => state.moved++,
    ...options,
  });
  const save = (input: Record<string, unknown>, extra = {}) => studio.handle("device", {
    op: "saveProvider", shown: state.stored!.n, input: { id: "default", label: "Edited", url, ...input }, ...extra,
  });
  return { studio, state, save };
}

Deno.test("Tier 1 cannot use pool identities and explicit graph seats require two valid identifiers", async () => {
  for (const user of ["pool", "sub00", "sub01", "sub32", "sub99"]) {
    await assertRejects(() => Promise.resolve(taskOf({ ...task, user })), "agent's name");
  }
  assertEquals(taskOf({ ...task, user: "sub32", tier: 2 }).user, "sub32");
  await assertRejects(() => Promise.resolve(taskOf({ ...task, user: "sub33", tier: 2 })));
  for (const bad of [{ graphId: "x" }, { seatId: "x" }, { ...seat, graphId: "../g" }, { ...seat, seatId: "s\n" }, { ...seat, seatId: 3 }]) {
    await assertRejects(() => Promise.resolve(taskOf({ ...task, ...bad })), "graphId");
  }
  const t = taskOf({ ...task, ...seat });
  assertEquals([t.graphId, t.seatId], ["first", "a"]);
});

Deno.test("Studio separates legacy credentials, rejects sealed conflicts before unsealing and signs only public state", async () => {
  let signed = "";
  const { studio, state, save } = fixture({ signState: (payload) => Promise.resolve((signed = payload, "signed")) });
  for (const credential of [{ key: "k" }, { secret: "KEY" }, { clearKey: true }]) {
    const answer = await save(credential, { sealed: {} });
    assert("error" in answer && answer.code === "invalid");
  }
  assertEquals([state.unsealed, state.stored!.n], [0, 0]);
  const info = await studio.state();
  assert(isModelStudioState(info));
  const { sig, ...rest } = info;
  assertEquals(sig, "signed");
  assertEquals(signed, JSON.stringify(rest));
  assert(!signed.includes("kept-key"));
  state.key = undefined;
  await studio.syncGateway();
  assertEquals(state.profiles[0].keyed, "missing");
  assertEquals(state.profiles[0].key, undefined);
  assertEquals(state.legacyReads, 0);
  state.stored = undefined;
  await studio.syncGateway();
  assertEquals(state.profiles[0].key, "legacy-key");
});

Deno.test("Studio keeps a label-only edit live, rotates on key, pin and URL changes, and forgets deleted IDs", async () => {
  const { studio, state, save } = fixture();
  await studio.syncGateway();
  const provider = () => state.profiles.find((p) => p.id === "default" && !p.runId)!.token;
  const initial = provider();
  const token = await studio.mintRunToken(run);
  for (const input of [{}, { key: state.key }]) {
    const label = await save(input);
    assert("state" in label && !label.held);
    assertEquals([state.moved, state.choices, provider()], [0, 0, initial]);
    assertEquals(state.profiles.at(-1)!.token, token);
  }
  let previous = initial;
  for (const input of [{ key: "updated" }, { as: "127.0.0.1", key: "updated" }, { url: "https://other.test/v1", key: "updated" }]) {
    const changed = await save(input);
    assert("state" in changed && changed.held);
    assert(previous !== provider());
    previous = provider();
    assert(!state.profiles.some((p) => p.runId));
  }
  assertEquals([state.moved, state.choices], [3, 3]);
  const add = () => studio.handle("device", { op: "saveProvider", input: { label: "Second", url }, shown: state.stored!.n });
  assert("state" in await add());
  const before = studio.profileEnv("second", "m")!.IO_MODEL_KEY;
  assert("state" in await studio.handle("device", { op: "removeProvider", providerId: "second", shown: state.stored!.n }));
  assert(!state.profiles.some((p) => p.id === "second"));
  assert("state" in await add());
  assert(before !== studio.profileEnv("second", "m")!.IO_MODEL_KEY);
});

Deno.test("Studio serializes concurrent run snapshots, revokes on graph change, and resolves the original seat exactly", async () => {
  const { studio, state } = fixture();
  const [a, b] = await Promise.all([
    studio.mintRunToken(run), studio.mintRunToken({ ...run, runId: "second", model: "worker-review" }),
  ]);
  assert(a !== b && state.profiles[0].token !== a);
  assertEquals(state.profiles.slice(1).map((p) => [p.token, p.runId, p.allowedModel]), [
    [a, run.runId, "review"], [b, "second", "worker-review"],
  ]);
  await assertRejects(() => studio.mintRunToken(run), "duplicate");
  await assertRejects(() => studio.mintRunToken({ ...run, runId: "wrong", model: "other" }), "authorized");
  await studio.revokeRunToken(run.runId);
  assertEquals(state.profiles.map((p) => p.runId), [undefined, "second"]);
  assert("state" in await studio.handle("device", { op: "activateGraph", shown: 0, graphId: "second" }));
  assertEquals(state.profiles.length, 1);
  assertEquals(studio.seatRuntime("editor")!.modelEnv!.IO_MODEL_NAME, "code");
  assertEquals(studio.seatRuntime("editor", "first", "a")!.modelEnv!.IO_MODEL_NAME, "review");
  assertEquals(studio.tier2ModelEnv("editor", "default", "worker-review", "first", "a").IO_MODEL_NAME, "worker-review");
  await assertRejects(() => Promise.resolve(studio.tier2ModelEnv("editor", "default", "worker-code", "first", "a")));
  for (const args of [["missing"], ["editor", "bad", "a"], ["editor", "first", "wrong"], ["missing", "first", "a"]]) {
    await assertRejects(() => Promise.resolve(studio.seatRuntime(args[0], args[1], args[2])));
  }
  assertEquals(fixture({ allowUnlistedAgents: true }).studio.seatRuntime("missing"), undefined);
  await studio.mintRunToken(run);
  assert("state" in await studio.handle("device", { op: "saveGraph", shown: 1, graph: graph("first", "changed") }));
  assertEquals(state.profiles.length, 1);
});

Deno.test("Tasks use run tokens through both Door adapters and revoke on exit, cancellation, stop and failed spawn", async () => {
  const { studio, state } = fixture();
  for (const mode of ["normal", "legacy", "gone", "stop", "failed", "worker", "status-lost"]) {
    let ended = 0;
    const ready = Promise.withResolvers<void>(), done = Promise.withResolvers<void>(), gone = Promise.withResolvers<void>();
    let env: Record<string, string> = {};
    const at: AgentPlace = {
      spawn: (_user, _argv, received) => {
        env = received;
        ready.resolve();
        if (mode === "failed") throw new Error("spawn failed");
        return {
          status: done.promise.then(() => ({ code: 0, success: true, signal: null })),
          stdout: ReadableStream.from([]), stderr: ReadableStream.from([]),
          kill: () => done.resolve(), output: () => { throw new Error("unexpected"); },
        };
      },
      end: () => Promise.resolve(++ended),
    };
    const tasks = new Tasks(at, mode === "legacy" ? { tier1ModelEnv: (u) => studio.seatRuntime(u)?.modelEnv } : { studio });
    const worker = mode === "worker" || mode === "status-lost";
    const t = taskOf({
      ...task, ...(mode === "legacy" ? {} : seat),
      ...(worker ? { tier: 2, parentAgent: "editor", user: "pool", providerId: "default", model: "worker-review" } : {}),
    });
    const result = tasks.run(t, () => Promise.resolve(), gone.promise);
    if (mode === "failed") {
      await assertRejects(() => result, "spawn failed");
    } else {
      await Promise.race([ready.promise, result]);
      const profile = state.profiles.find((p) => p.runId === t.run);
      assert(profile && profile.token !== state.profiles[0].token);
      assertEquals([env.IO_MODEL_KEY, env.IO_MODEL_NAME, profile.allowedModel], [profile.token, worker ? "worker-review" : "review", env.IO_MODEL_NAME]);
      assertEquals(Object.getOwnPropertySymbols(env), []);
      if (mode === "status-lost") done.reject(new Error("lost worker status"));
      else if (mode === "gone") gone.resolve();
      else {
        if (mode === "stop") {
          await tasks.end();
          assertEquals(state.profiles.length, 1);
        }
        done.resolve();
      }
      if (mode === "status-lost") await assertRejects(() => result, "lost worker status");
      else await result;
      if (worker) assertEquals(ended, 1);
    }
    assertEquals(state.profiles.length, 1);
  }
});

Deno.test("Trial seats and pooled workers use the offered model for discovery and the scoped run token", async () => {
  const lent = "https://relay.example/model";
  const offer = { model: "org/welcome-small", tokens: 10_000 };
  const { studio, state } = fixture({
    lent,
    trial: {
      offer, keyed: true, none: false, said: () => ({ trial: { by: "Io", tokens: offer.tokens } }),
      stop() {}, again() {}, drop: () => Promise.resolve(),
    },
  });
  const alias = { providerId: "trial", model: "trial" };
  const editor = state.stored!.graphs[0].subagents[0];
  editor.binding = { kind: "provider", ...alias };
  editor.subsub = { count: 1, ...alias, harness: "acp" };
  const launches: string[] = [];
  const tasks = new Tasks({
    spawn(user, _argv, env) {
      const provider = state.profiles.find((p) => p.id === "trial" && !p.runId)!;
      const scoped = state.profiles.find((p) => p.runId === env.IO_RUN)!;
      assertEquals([env.IO_MODEL_NAME, env.IO_MODEL_KEY, scoped.allowedModel], [offer.model, scoped.token, offer.model]);
      assert(scoped.token !== provider.token);
      assertEquals([provider.url, scoped.url, env.IO_MODEL_URL], [lent, lent + "/v1", "http://gateway/model"]);
      launches.push(user);
      return {
        status: Promise.resolve({ code: 0, success: true, signal: null }),
        stdout: ReadableStream.from([]), stderr: ReadableStream.from([]),
        kill() {}, output() { throw new Error("unexpected"); },
      };
    },
    end: () => Promise.resolve(1),
  }, { studio });
  const worker = { ...task, ...seat, ...alias, tier: 2, user: "pool", parentAgent: "editor", subsubHarness: "acp" };
  const dispatch = (request: unknown) => tasks.run(taskOf(request), () => Promise.resolve());
  const parent = { ...task, ...seat, delegateToken: "0123456789abcdef", subsubHarness: "acp" };
  await dispatch(parent);
  await dispatch(worker);
  await assertRejects(() => dispatch({ ...parent, subsubHarness: "dsh" }), "does not match");
  await assertRejects(() => dispatch({ ...worker, subsubHarness: "dsh" }), "does not match");
  await assertRejects(() => dispatch({ ...worker, subsubHarness: "arbitrary" }), "worker harness");
  const queued = dispatch(worker);
  offer.model = "another-model";
  await assertRejects(() => queued, "changed during dispatch");
  offer.model = "";
  assertEquals(studio.profileEnv("trial", "trial")?.IO_MODEL_NAME, undefined);
  await assertRejects(() => dispatch(worker), "advertised");
  assertEquals(launches, ["editor", "sub01"]);
  assert(!state.profiles.some((p) => p.runId));
});

Deno.test("Studio withdraws a failed mint and restores an accurate snapshot after credential loss", async () => {
  const pushed: ModelProfile[][] = [];
  const { studio, state } = fixture({
    pointProfiles: (profiles) => {
      pushed.push(profiles);
      return pushed.length === 1 ? Promise.reject(new Error("lost ack")) : Promise.resolve();
    },
  });
  await assertRejects(() => studio.mintRunToken(run), "lost ack");
  assertEquals(pushed.map((p) => p.length), [2, 1]);
  await studio.mintRunToken(run);
  state.key = undefined;
  await studio.syncGateway();
  assertEquals(pushed.at(-1)!.map((p) => p.keyed), ["missing"]);
});

Deno.test("Studio remembers the last confirmed key when profile acknowledgments are lost", async () => {
  let lost = false;
  let confirmed: ModelProfile[] = [];
  const { studio, state } = fixture({
    pointProfiles: (profiles) => {
      if (lost) return Promise.reject(new Error("lost ack"));
      confirmed = profiles;
      return Promise.resolve();
    },
  });
  await studio.mintRunToken(run);
  await studio.mintRunToken({ ...run, runId: "another" });
  const before = confirmed[0].token;
  lost = true;
  await assertRejects(() => studio.revokeRunToken("another"), "lost ack");
  state.key = "new-key";
  lost = false;
  await studio.syncGateway();
  assertEquals(confirmed.length, 1);
  assert(confirmed[0].token !== before);
  assertEquals(confirmed[0].key, state.key);
});

Deno.test("Model validates single-line names, signs only authenticated looks and never activates historical sockets", async () => {
  const named = "unix://local-1:/v1";
  const legacy = "unix:///run/old.sock:/v1";
  for (const name of ["x\n", "x\ry", "x\ty", "x\u007f", "\0"]) {
    assert(!modelNamed(name) && !isChoice({ name, url }));
  }
  assert(modelNamed("example-1"));
  assert(isChoice({ url: legacy }) && !canActivateModelUrl(legacy));
  assert(isChoice({ url: named }) && isLocalEndpoint(named) && hostLabel(named).includes("local-1"));
  const provider = normalizeProviderInput({ label: "Local", url: named, as: "unix" });
  assertEquals(provider.url, named);
  assert(isStoredStudio({ providers: [{ ...provider, id: "test" }], n: 1, graphs: [], activeGraphId: "" }));
  const pointed: string[] = [], signed: string[] = [];
  const store = {
    choice: { url: legacy }, hasModel: false, locked: false, modelKey: () => undefined, setModel: () => Promise.resolve(),
  };
  const model = new Model({
    store, log: () => {}, restart: () => {},
    point: ({ url }) => { pointed.push(url); return Promise.resolve(); },
    stated: () => Promise.resolve(undefined),
    probe: () => Promise.resolve({ status: 200, as: "unix", models: [{ id: "local" }], count: 1 }),
    secret: () => undefined, unseal: () => Promise.resolve(""), lookSigned: () => Promise.resolve(true),
    signLook: (payload) => { signed.push(payload); return Promise.resolve("door-sig"); },
  });
  await model.refresh();
  assertEquals(pointed, []);
  assert("refused" in await model.ask({ look: { url: legacy } }));
  assert("refused" in await model.ask({ look: { url, name: "bad\nname" } }));
  store.choice = { url: named };
  await model.refresh();
  if (Deno.build.os === "windows") {
    assertEquals(pointed, []);
    return;
  }
  assertEquals(pointed, [named]);
  assertEquals(model.env("gateway", "token").IO_MODEL_URL, "http://gateway/v1");
  const answer = await model.ask({ look: { url: named } });
  assertEquals(signed, []);
  assertEquals(await model.ask({ look: { url: named }, sig: "device" }), { ...answer, sig: "door-sig" });
  assertEquals(signed, [JSON.stringify({ request: "device", answer })]);
});

Deno.test("Model retries a lost profile acknowledgment without skipping the lead restart", async () => {
  const calls: string[] = [];
  let choice: Choice | undefined;
  const model = new Model({
    store: {
      get choice() { return choice; }, locked: false, hasModel: false, modelKey: () => undefined,
      setModel: (next) => { choice = next; calls.push("saved"); return Promise.resolve(); },
    },
    stated: (hash) => Promise.resolve({
      s: { hash, seq: 1, by: "device", n: 1, at: 1000, time: { boot: "b", up: 1, sig: "s" }, after: "a", to: url, as: "public" },
      in: true, current: true, fresh: true,
    }),
    log: () => {}, secret: () => undefined, unseal: () => Promise.resolve(""), lookSigned: () => Promise.resolve(false),
    probe: () => Promise.resolve({ status: 200, as: "public", models: [{ id: "review" }], count: 1 }),
    syncProfiles: () => {
      calls.push("sync");
      return calls.length === 2 ? Promise.reject(new Error("lost ack")) : Promise.resolve();
    },
    point: (p) => { calls.push(p.url); return Promise.resolve(); },
    restart: () => calls.push("restart"),
  });
  assert("ok" in await model.ask({ set: "entry" }));
  assert("ok" in await model.ask({ now: true }));
  assertEquals(calls, ["saved", "sync", url, "restart", "sync"]);
});

Deno.test("a queued dispatch cannot cross a seat edit and delayed cleanup only withdraws its own grant", async () => {
  const { studio, state } = fixture();
  const old = await studio.mintRunToken(run);
  const edit = studio.handle("device", { op: "saveGraph", shown: 0, graph: graph("first", "review") });
  const pending = studio.mintRunToken({ ...run, runId: "queued" });
  assert("state" in await edit);
  await assertRejects(() => pending, "changed during dispatch");
  const current = await studio.mintRunToken(run);
  assert(current !== old);
  await studio.revokeRunToken(run.runId, old);
  assertEquals(state.profiles.at(-1)?.token, current);
  await studio.revokeRunToken(run.runId, current);
  assertEquals(state.profiles.length, 1);
});

Deno.test("a disconnect during mint withdraws the token without launching the agent", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const sizes: number[] = [];
  const { studio } = fixture({
    pointProfiles: (profiles) => {
      sizes.push(profiles.length);
      started.resolve();
      return release.promise;
    },
  });
  const tasks = new Tasks({
    spawn() { throw new Error("unexpected launch"); },
    end: () => Promise.resolve(0),
  }, { studio });
  const gone = Promise.withResolvers<void>();
  const result = tasks.run(task, () => Promise.resolve(), gone.promise);
  await started.promise;
  gone.resolve();
  release.resolve();
  await assertRejects(() => result, "stopped");
  assertEquals(sizes, [2, 1]);
});
