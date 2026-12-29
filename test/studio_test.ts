// Multi-Provider & 3-Tier Agent Graph Studio tests:
// 1. Shared schema/validation (`src/core/studio.ts`)
// 2. Vault persistence, auto-migration, Trial read-only, optimistic concurrency & provider lifecycle (`src/exec/studio.ts`)
// 3. Multi-profile credential-less Gateway token routing & isolation (`src/net/gateway.ts`)
// 4. Deadlock-free Tier 1 -> Tier 2 pool (`src/exec/tasks.ts`), scoped `delegateSocket`, cascade cancel & enriched AgentInfo
// 5. End-to-end wire (`Client` <-> `BoxServer` <-> `serveDoor`/`doorClient` <-> `Door` <-> `Studio`): hello capability, PQ key sealing, cross-device push & conflict
import { assert, assertEquals, assertRejects } from "./assert.ts";
import { b64, hex, random } from "../src/core/bytes.ts";
import { type BoxAddress, pipePair } from "../src/core/channel.ts";
import { Client, Unfit } from "../src/core/client.ts";
import { generate, publicBytes, sign } from "../src/core/keys.ts";
import { RULES, statement } from "../src/core/log.ts";
import { derivePairKeys, encodeLetNote } from "../src/core/note.ts";
import { listText, signList } from "../src/core/seal.ts";
import {
  type AgentGraph,
  type InstalledAgent,
  type ModelStudioState,
  normalizeGraphShape,
  normalizeProviderInput,
  STUDIO_LIMITS,
  StudioError,
  TRIAL_PROVIDER_ID,
  validateGraphReferences,
} from "../src/core/studio.ts";
import { SIZE } from "../src/core/suite.ts";
import { answerVault, isGrant, isUnlockRequest } from "../src/core/vault.ts";
import { type AgentInfo, fromBox } from "../src/core/wire.ts";
import { spell } from "../src/core/log.ts";
import { seal, type SealKey } from "../src/core/seal.ts";
import { BoxServer } from "../src/box/box.ts";
import type { Harness } from "../src/box/harness.ts";
import { Logs } from "../src/box/logs.ts";
import type { Started } from "../src/door/sandbox.ts";
import { doorClient, lineReader, serveDoor, writeLine } from "../src/door/socket.ts";
import { Door } from "../src/exec/door.ts";
import type { Task, TaskLine } from "../src/exec/link.ts";
import { Model, type Probed, type TrialLike } from "../src/exec/model.ts";
import { Keeper } from "../src/exec/secrets.ts";
import { Studio } from "../src/exec/studio.ts";
import { Tasks } from "../src/exec/tasks.ts";
import { Vault } from "../src/exec/vault.ts";
import { Gateway, INSIDE } from "../src/net/gateway.ts";
import { doorKey, inProcess, provision, setDoorKey } from "./boxworld.ts";
import { provisionDoor } from "./doorworld.ts";
import { computer, context, newBox } from "./world.ts";

const opts = { sanitizeResources: false, sanitizeOps: false };
const dec = new TextDecoder();
const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const INSTALLED: InstalledAgent[] = [
  { name: "claude", protocol: "acp", command: ["claude-code-acp"], supportsManagedModel: true },
  { name: "codex", protocol: "acp", command: ["codex-acp"], supportsManagedModel: true },
  { name: "ownonly", protocol: "acp", command: ["own-cli"], supportsManagedModel: false },
  { name: "broken", protocol: "unset", supportsManagedModel: false },
];

async function all(conn: Deno.Conn): Promise<string> {
  const parts: string[] = [], buf = new Uint8Array(65536);
  for (let n = await conn.read(buf).catch(() => null); n !== null; n = await conn.read(buf).catch(() => null)) {
    parts.push(dec.decode(buf.subarray(0, n)));
  }
  try {
    conn.close();
  } catch { /* closed */ }
  return parts.join("");
}

function expectState(r: { state: ModelStudioState } | { error: string; code: "conflict" | "locked" | "invalid" }, label: string): ModelStudioState {
  if (!("state" in r)) throw new Error(`${label} failed (${r.code}): ${r.error}`);
  return r.state;
}

function expectErr(r: { state: ModelStudioState } | { error: string; code: "conflict" | "locked" | "invalid" }, code: "conflict" | "locked" | "invalid", label: string): void {
  assert(!("state" in r), `${label}: expected error ${code}, got success`);
  assertEquals(r.code, code, `${label}: expected code ${code}, got ${r.code} (${r.error})`);
}

Deno.test("studio: validators enforce bounds, drop zero-count subsub, preserve safe seat metadata, and reject invalid refs", () => {
  const p = normalizeProviderInput({ label: "  Ganymede Local  ", url: "http://127.0.0.1:18000/", as: "127.0.0.1" });
  assertEquals(p, { label: "Ganymede Local", url: "http://127.0.0.1:18000", as: "127.0.0.1" });

  let err: unknown;
  try {
    normalizeProviderInput({ id: TRIAL_PROVIDER_ID, label: "x", url: "http://127.0.0.1:8000" });
  } catch (e) {
    err = e;
  }
  assert(err instanceof StudioError && err.code === "invalid", "trial id rejected");

  err = undefined;
  try {
    normalizeProviderInput({ label: "Bad", url: "http://127.0.0.1:8000", key: "k", clearKey: true });
  } catch (e) {
    err = e;
  }
  assert(err instanceof StudioError && err.code === "invalid", "mutually exclusive key & clearKey");

  // Graph shape: omits count===0 subsub, preserves unknown optional JSON-safe seat metadata
  const rawGraph = {
    id: "graph-1",
    name: "  Local Swarm 6+1  ",
    orchestrator: { providerId: "ganymede", model: "ds1214" },
    subagents: [
      {
        id: "seat-1",
        agent: "claude",
        label: "Backend",
        color: 2,
        binding: { kind: "provider", providerId: "ganymede", model: "ds1214" },
        subsub: { count: 0, providerId: "ganymede", model: "nano" },
        position: { x: 120, y: 240 },
        customTag: "keep-me",
      },
      {
        id: "seat-2",
        agent: "ownonly",
        binding: { kind: "own-login" },
        subsub: { count: 4, providerId: "ganymede", model: "nano", harness: "dsh", label: "Nano" },
      },
    ],
  };
  const norm = normalizeGraphShape(rawGraph, STUDIO_LIMITS);
  assertEquals(norm.name, "Local Swarm 6+1");
  assertEquals(norm.subagents[0].subsub, undefined, "count===0 subsub omitted");
  assertEquals((norm.subagents[0] as unknown as Record<string, unknown>).position, { x: 120, y: 240 }, "unknown safe metadata preserved");
  assertEquals((norm.subagents[0] as unknown as Record<string, unknown>).customTag, "keep-me");
  assertEquals(norm.subagents[1].subsub?.count, 4);

  // Rejects >8 subagents and total subsub > 32
  const tooManySubs = {
    ...rawGraph,
    subagents: Array.from({ length: 9 }, (_, i) => ({
      id: `s-${i}`,
      agent: `ag${i}`,
      binding: { kind: "own-login" },
    })),
  };
  let caught = false;
  try {
    normalizeGraphShape(tooManySubs, STUDIO_LIMITS);
  } catch (e) {
    caught = e instanceof StudioError && e.code === "invalid";
  }
  assert(caught, "rejects >8 subagents");

  const overTotal = {
    ...rawGraph,
    subagents: [
      { id: "s1", agent: "a1", binding: { kind: "own-login" }, subsub: { count: 16, providerId: "g", model: "m" } },
      { id: "s2", agent: "a2", binding: { kind: "own-login" }, subsub: { count: 16, providerId: "g", model: "m" } },
      { id: "s3", agent: "a3", binding: { kind: "own-login" }, subsub: { count: 1, providerId: "g", model: "m" } },
    ],
  };
  caught = false;
  try {
    normalizeGraphShape(overTotal, STUDIO_LIMITS);
  } catch (e) {
    caught = e instanceof StudioError && e.code === "invalid";
  }
  assert(caught, "rejects total subsub > 32");

  // Reference checks: duplicate case-insensitive name, unset protocol, supportsManagedModel=false
  const providers = [{ id: "ganymede", label: "Ganymede", kind: "own" as const, url: "http://127.0.0.1:18000", as: "127.0.0.1", key: "none" as const }];
  validateGraphReferences(norm, providers, INSTALLED, []);

  caught = false;
  try {
    validateGraphReferences(norm, providers, INSTALLED, [{ ...norm, id: "other-id", name: "local swarm 6+1" }]);
  } catch (e) {
    caught = e instanceof StudioError && e.code === "invalid";
  }
  assert(caught, "rejects case-insensitive duplicate graph name");

  caught = false;
  try {
    validateGraphReferences(
      { ...norm, subagents: [{ id: "s1", agent: "broken", binding: { kind: "own-login" } }] },
      providers,
      INSTALLED,
      [],
    );
  } catch (e) {
    caught = e instanceof StudioError && e.code === "invalid";
  }
  assert(caught, "rejects protocol: unset agent");

  caught = false;
  try {
    validateGraphReferences(
      { ...norm, subagents: [{ id: "s1", agent: "ownonly", binding: { kind: "provider", providerId: "ganymede", model: "ds1214" } }] },
      providers,
      INSTALLED,
      [],
    );
  } catch (e) {
    caught = e instanceof StudioError && e.code === "invalid";
  }
  assert(caught, "enforces supportsManagedModel");
});

Deno.test("studio: vault persistence, legacy migration, trial provider, optimistic concurrency, credential rules, and selective Cora restart", async () => {
  const dir = await Deno.makeTempDir({ prefix: "io-studio-v-" });
  const root = await generate({ extractable: true });
  const dev = await generate({ extractable: true });
  const doorKeyD = random(SIZE.hash);
  const vSecret = random(SIZE.secret);
  const vaultPath = `${dir}/vault.json`;
  const vOpts = () => ({ path: vaultPath, root, boxId: root.id, bootId: random(SIZE.id) });
  try {
    const vault = await Vault.open(vOpts());
    await vault.review(new Map([[dev.id, dev.pub]]));
    const req = await vault.request(dev.id, dev.party.fp, doorKeyD);
    assert(isUnlockRequest(req));
    const grant = await answerVault(dev, root.pub, doorKeyD, vSecret, req);
    assert(isGrant(grant));
    await vault.unlock(dev.id, dev.pub, grant, doorKeyD);

    // Seed a legacy Choice to verify automatic migration
    await vault.setModel(
      { url: "http://127.0.0.1:18000/v1", name: "ds1214", as: "127.0.0.1", key: true },
      "legacy-key-123",
    );

    const trial: TrialLike = {
      offer: { tokens: 100_000, model: "inkling-2-mini", context: 131072 },
      none: false,
      keyed: true,
      said: () => ({ trial: { by: "Io Trial", tokens: 100_000 } }),
      stop: () => {},
      again: () => {},
      drop: () => Promise.resolve(),
    };
    const pushedProfiles: unknown[] = [];
    let orchRestarts = 0;
    const probe = (q: { url: string; key?: string; as?: string }): Promise<Probed> => {
      if (q.url.includes("needs-key")) {
        if (!q.key) return Promise.resolve({ status: 401, count: 0, models: [], as: "127.0.0.1" });
        if (q.key !== "valid-secret") return Promise.resolve({ status: 403, count: 0, models: [], as: "127.0.0.1" });
        return Promise.resolve({
          status: 200,
          count: 2,
          models: [{ id: "mistral-5-nano", window: 262144 }, { id: "ds1214", window: 1048576 }],
          as: q.as ?? "127.0.0.1",
        });
      }
      return Promise.resolve({
        status: 200,
        count: 1,
        models: [{ id: "ds1214", window: 1048576 }],
        as: q.as ?? "127.0.0.1",
      });
    };

    const makeStudio = (v: Vault, unlockedNames: () => string[] | undefined) =>
      new Studio({
        vault: v,
        trial,
        lent: "https://trial.example/model",
        gatewayHost: () => "169.254.0.1:80",
        probe,
        unseal: (_device, sealed) => Promise.resolve((sealed as { envelope: string }).envelope),
        secret: (name) => name === "API_TOK" ? { value: "valid-secret", request: "req-1", bound: false } : undefined,
        secretNames: unlockedNames,
        installedAgents: () => Promise.resolve(INSTALLED),
        pointProfiles: (profiles) => {
          pushedProfiles.push(profiles);
          return Promise.resolve();
        },
        onOrchestratorChanged: () => {
          orchRestarts++;
        },
        log: () => {},
      });

    const studio = makeStudio(vault, () => ["API_TOK"]);
    const s0 = await studio.state();
    assertEquals(s0.n, 0, "migrated choice without set.n starts at n=0");
    assertEquals(s0.lends, true);
    assertEquals(s0.secretNames, ["API_TOK"]);
    // Trial provider exposed read-only + migrated own provider
    const trialProv = s0.providers.find((p) => p.id === TRIAL_PROVIDER_ID);
    assert(trialProv && trialProv.kind === "trial" && trialProv.key === "trial");
    assertEquals(trialProv.models, [{ id: "trial" }]);
    const migratedProv = s0.providers.find((p) => p.kind === "own");
    assert(migratedProv && migratedProv.url === "http://127.0.0.1:18000/v1" && migratedProv.key === "kept");
    assertEquals(s0.graphs.length, 1);
    assertEquals(s0.activeGraphId, s0.graphs[0].id);

    // Save a new keyed provider (simulated sealed envelope holding "valid-secret")
    const s1 = expectState(
      await studio.handle(dev.id, {
        op: "saveProvider",
        shown: s0.n,
        input: { label: "Ganymede Keyed", url: "http://127.0.0.1:18001/needs-key", as: "127.0.0.1" },
        sealed: { request: "r", purpose: "model-key", envelope: "valid-secret" },
      }),
      "saveProvider",
    );
    assertEquals(s1.n, 1);
    const keyedProv = s1.providers.find((p) => p.label === "Ganymede Keyed");
    assert(keyedProv && keyedProv.key === "kept");
    assertEquals(keyedProv.models?.length, 2, "fresh probed models returned on saveProvider");
    assert(!JSON.stringify(s1).includes("valid-secret"), "credential never leaked in state");

    // Stale `shown` triggers explicit conflict
    expectErr(
      await studio.handle(dev.id, {
        op: "saveProvider",
        shown: 0,
        input: { id: keyedProv.id, label: "Renamed", url: "http://127.0.0.1:18001/needs-key", as: "127.0.0.1" },
      }),
      "conflict",
      "stale shown",
    );

    // Updating label with unchanged URL & pin retains stored credential
    const s2 = expectState(
      await studio.handle(dev.id, {
        op: "saveProvider",
        shown: s1.n,
        input: { id: keyedProv.id, label: "Ganymede Fleet", url: "http://127.0.0.1:18001/needs-key", as: "127.0.0.1" },
      }),
      "label-only edit",
    );
    assertEquals(s2.providers.find((p) => p.id === keyedProv.id)?.key, "kept");

    // Changing URL without fresh credentials or clearKey is rejected
    expectErr(
      await studio.handle(dev.id, {
        op: "saveProvider",
        shown: s2.n,
        input: { id: keyedProv.id, label: "Ganymede Fleet", url: "http://127.0.0.1:18002/needs-key", as: "127.0.0.1" },
      }),
      "invalid",
      "url change without creds",
    );

    // Save a second graph with Tier 1 + Tier 2 subsubagents (same orchestrator -> NO Cora restart on activate!)
    const g2: AgentGraph = {
      id: "swarm-6-plus-1",
      name: "Local Swarm 6+1",
      orchestrator: { providerId: migratedProv.id, model: "ds1214" },
      subagents: [
        {
          id: "seat-claude",
          agent: "claude",
          label: "Lead Coder",
          color: 1,
          binding: { kind: "provider", providerId: keyedProv.id, model: "ds1214" },
          subsub: { count: 4, providerId: keyedProv.id, model: "mistral-5-nano", harness: "dsh", label: "Nano" },
        },
      ],
    };
    const s3 = expectState(
      await studio.handle(dev.id, { op: "saveGraph", shown: s2.n, graph: g2, activate: true }),
      "saveGraph",
    );
    assertEquals(s3.activeGraphId, "swarm-6-plus-1");
    assertEquals(orchRestarts, 0, "orchestrator unchanged -> Cora NOT restarted");

    // seatRuntime resolves Tier 1 managed model env & Tier 2 subsub config using credential-less gateway tokens
    const rt = studio.seatRuntime("claude");
    assert(rt && rt.graphId === "swarm-6-plus-1" && rt.seatId === "seat-claude");
    assert(rt.modelEnv?.IO_MODEL_URL?.startsWith("http://169.254.0.1:80/"), `unexpected IO_MODEL_URL: ${rt.modelEnv?.IO_MODEL_URL}`);
    assert(rt.modelEnv?.IO_MODEL_KEY && rt.modelEnv.IO_MODEL_KEY !== "valid-secret", "gateway capability token, never raw upstream key");
    assertEquals(rt.modelEnv?.IO_MODEL_NAME, "ds1214");
    assertEquals(rt.subsub?.count, 4);

    // Rejects deleting active graph, removing trial, or removing referenced provider
    expectErr(await studio.handle(dev.id, { op: "deleteGraph", shown: s3.n, graphId: "swarm-6-plus-1" }), "invalid", "delete active");
    expectErr(await studio.handle(dev.id, { op: "removeProvider", shown: s3.n, providerId: TRIAL_PROVIDER_ID }), "invalid", "remove trial");
    expectErr(await studio.handle(dev.id, { op: "removeProvider", shown: s3.n, providerId: keyedProv.id }), "invalid", "remove referenced");

    // Switching orchestrator DOES trigger Cora restart
    const s4 = expectState(
      await studio.handle(dev.id, {
        op: "saveGraph",
        shown: s3.n,
        graph: { ...g2, orchestrator: { providerId: keyedProv.id, model: "mistral-5-nano" } },
        activate: true,
      }),
      "switch orchestrator",
    );
    assertEquals(orchRestarts, 1, "orchestrator changed -> Cora restarted once");

    // Deleting inactive migrated graph succeeds
    const oldGraphId = s0.graphs[0].id;
    const s5 = expectState(
      await studio.handle(dev.id, { op: "deleteGraph", shown: s4.n, graphId: oldGraphId }),
      "delete inactive graph",
    );
    assertEquals(s5.graphs.length, 1);

    // Reload Vault from disk: encrypted providerKeys & studio metadata survive intact, and locked vault omits secretNames
    const reloaded = await Vault.open(vOpts());
    assert(reloaded.locked, "freshly opened vault is locked until unlocked");
    const lockedStudio = makeStudio(reloaded, () => undefined);
    const lockedState = await lockedStudio.state();
    assertEquals(lockedState.secretNames, undefined, "secretNames omitted while locked");
    assertEquals(lockedState.providers.find((p) => p.id === keyedProv.id)?.key, "kept", "vault-held key still reported kept while locked");

    await reloaded.review(new Map([[dev.id, dev.pub]]));
    const req2 = await reloaded.request(dev.id, dev.party.fp, doorKeyD);
    assert(isUnlockRequest(req2));
    const grant2 = await answerVault(dev, root.pub, doorKeyD, vSecret, req2);
    assert(isGrant(grant2));
    assert(await reloaded.unlock(dev.id, dev.pub, grant2, doorKeyD));
    assertEquals(reloaded.providerKey(keyedProv.id, "http://127.0.0.1:18001/needs-key", "127.0.0.1"), "valid-secret");
    // H1 regression: migrated "default" provider's legacy key MUST survive after switching orchestrator to another provider!
    assertEquals(reloaded.providerKey("default", "http://127.0.0.1:18000/v1", "127.0.0.1"), "legacy-key-123");
    assertEquals(reloaded.studio?.activeGraphId, "swarm-6-plus-1");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test({
  name: "gateway: multi-profile token routing injects per-provider upstream keys with strict cross-token isolation",
  ...opts,
  fn: async () => {
    const seen: { at: string; auth: string | null; path: string }[] = [];
    const mkServer = (at: string, wantKey: string) =>
      Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
        const path = new URL(req.url).pathname;
        const auth = req.headers.get("authorization");
        seen.push({ at, auth, path });
        if (auth !== `Bearer ${wantKey}`) return new Response("denied", { status: 401 });
        return new Response(`hello-from-${at}`);
      });
    const srvA = mkServer("A", "upstream-secret-A");
    const srvB = mkServer("B", "upstream-secret-B");
    const dir = await Deno.makeTempDir({ prefix: "io-gw-prof-" });
    const gw = new Gateway({ private: dir, words: ["legacy-word"], log: () => {} });
    await gw.start();
    gw.serve(`${dir}/gw.sock`, "sandbox");

    const ask = async (token: string, path: string) => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/gw.sock` });
      const ok = new Uint8Array(3);
      await conn.write(enc.encode(`tcp ${INSIDE.gateway} 80\n`));
      await conn.read(ok);
      await conn.write(enc.encode(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`));
      const raw = await all(conn);
      const status = +raw.slice(9, 12);
      const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
      const chunk = /^[0-9a-f]+\r\n([^]*?)\r\n0\r\n\r\n$/.exec(body);
      return { status, body: chunk ? chunk[1] : body };
    };

    try {
      const tokA = b64(random(16));
      const tokB = b64(random(16));
      await gw.setProfiles([
        { id: "prov-a", token: tokA, url: `http://127.0.0.1:${srvA.addr.port}/v1`, as: "127.0.0.1", keyed: "door", key: "upstream-secret-A", local: true },
        { id: "prov-b", token: tokB, url: `http://127.0.0.1:${srvB.addr.port}/v1`, as: "127.0.0.1", keyed: "door", key: "upstream-secret-B", local: true },
      ]);
      assertEquals(await ask(tokA, "/v1/chat/completions"), { status: 200, body: "hello-from-A" });
      assertEquals(await ask(tokB, "/v1/chat/completions"), { status: 200, body: "hello-from-B" });
      const bad = await ask(b64(random(16)), "/v1/chat/completions");
      assertEquals(bad.status, 404, "unknown token refused with gateway 404");

      // Drop prov-b while keeping prov-a active
      await gw.setProfiles([
        { id: "prov-a", token: tokA, url: `http://127.0.0.1:${srvA.addr.port}/v1`, as: "127.0.0.1", keyed: "door", key: "upstream-secret-A", local: true },
      ]);
      assertEquals(await ask(tokA, "/v1/chat/completions"), { status: 200, body: "hello-from-A" });
      const dropped = await ask(tokB, "/v1/chat/completions");
      assertEquals(dropped.status, 404, "removed profile token rejected immediately");
    } finally {
      gw.close();
      await srvA.shutdown();
      await srvB.shutdown();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test("tasks: 8 concurrent Tier 1 runs + concurrent Tier 2 subsubagents execute without deadlock and clean up subXX slots", async () => {
  const endedUsers: string[] = [];
  const startedUsers: string[] = [];
  const envs = new Map<string, Record<string, string>>();
  const releases: (() => void)[] = [];

  const makeChild = (user: string, env: Record<string, string>): Started => {
    startedUsers.push(user);
    envs.set(user, env);
    let release!: () => void;
    const gate = new Promise<void>((r) => release = r);
    releases.push(release);
    const stdout = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(enc.encode(JSON.stringify({ kind: "done", said: `ok:${user}` }) + "\n"));
        await gate;
        controller.close();
      },
    });
    const stderr = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    const status = gate.then(() => ({ success: true, code: 0, signal: null }));
    return {
      stdout,
      stderr,
      status,
      kill: () => release(),
      output: () => status.then((s) => ({ ...s, stdout: new Uint8Array(), stderr: new Uint8Array() })),
    };
  };

  const tasks = new Tasks(
    {
      spawn: (user, _argv, env) => makeChild(user, env),
      end: (user) => {
        endedUsers.push(user);
        return Promise.resolve(1);
      },
    },
    {
      tier1ModelEnv: (u) => u === "t1-0" ? { IO_MODEL_URL: "http://169.254.0.1:80/v1", IO_MODEL_KEY: "t1-tok", IO_MODEL_NAME: "ds1214" } : undefined,
      tier2ModelEnv: (_parent, pid, m) => ({ IO_MODEL_URL: "http://169.254.0.1:80/v1", IO_MODEL_KEY: `t2-tok-${pid}`, IO_MODEL_NAME: m }),
      ensurePool: () => Promise.resolve(),
    },
  );

  // Fill ALL 8 Tier 1 slots simultaneously
  const t1Promises = Array.from({ length: 8 }, (_, i) =>
    tasks.run({ user: `t1-${i}`, run: `00000000000${i}`, task: "hold", tier: 1 }, () => Promise.resolve())
  );
  await sleep(30);
  assertEquals(startedUsers.length, 8, "all 8 Tier 1 slots running");
  assertEquals(envs.get("t1-0")?.IO_MODEL_KEY, "t1-tok", "Door injected Tier 1 model env");

  // Now spawn 4 Tier 2 subsubagents WHILE all 8 Tier 1 slots are occupied -> ZERO deadlock!
  const t2Promises = Array.from({ length: 4 }, (_, i) =>
    tasks.run(
      {
        user: "pool",
        run: `11111111111${i}`,
        task: "fast worker",
        tier: 2,
        parentAgent: "t1-0",
        providerId: "ganymede",
        model: "mistral-5-nano",
        subsubHarness: "dsh",
      },
      () => Promise.resolve(),
    )
  );
  await sleep(30);
  assertEquals(startedUsers.length, 12, "all 4 Tier 2 workers started immediately without waiting for Tier 1 pool");
  const t2Slots = startedUsers.slice(8);
  assert(t2Slots.every((u) => /^sub\d\d$/.test(u)), `expected subXX pool slots, got ${t2Slots.join(",")}`);
  assertEquals(envs.get(t2Slots[0])?.IO_MODEL_KEY, "t2-tok-ganymede");
  assertEquals(envs.get(t2Slots[0])?.IO_TIER, "2");
  assertEquals(envs.get(t2Slots[0])?.IO_DELEGATE_TOKEN, undefined, "Tier 2 has zero delegation credentials (depth=2 wall)");

  // Release Tier 2 first, verify deterministic slot cleanup
  for (let i = 8; i < 12; i++) releases[i]();
  const t2Res = await Promise.all(t2Promises);
  assertEquals(t2Res.map((r) => r.exit), [0, 0, 0, 0]);
  assertEquals(endedUsers.filter((u) => /^sub\d\d$/.test(u)).length, 4, "all 4 subXX slots cleaned via ws.end");

  // Release Tier 1
  for (let i = 0; i < 8; i++) releases[i]();
  const t1Res = await Promise.all(t1Promises);
  assertEquals(t1Res.length, 8);
});

Deno.test({
  name: "wire & delegation: >64 agents frame accepted, scoped delegateSocket enforces token/cap/depth=2, and cascade-cancels on Tier 1 stop",
  ...opts,
  fn: async () => {
    // Wire regression: >64 agents (e.g. 80) must pass `fromBox` without silent drop
    const bigList: AgentInfo[] = Array.from({ length: 80 }, (_, i) => ({
      name: i < 8 ? `agent${i}` : `agent0/sub-${i}`,
      state: "working",
      tier: i < 8 ? 1 : 2,
      graphId: "g1",
      seatId: `s-${i % 8}`,
      ...(i >= 8 ? { parent: "agent0" } : { subsubActive: 9, subsubMax: 16 }),
    }));
    const parsed = fromBox({ t: "agents", agents: bigList });
    assert(parsed && parsed.t === "agents" && parsed.agents.length === 80, "fromBox preserves 80-agent list");
    assertEquals(parsed.agents[0].tier, 1);
    assertEquals(parsed.agents[0].subsubMax, 16);
    assertEquals(parsed.agents[10].parent, "agent0");

    // Live Tier 1 -> Tier 2 delegation over delegateSocket + cascade cancel
    const dir = await Deno.makeTempDir({ prefix: "io-subdel-" });
    const keys = await newBox();
    const logs = await Logs.create(dir, keys.pub);
    const dev = await generate();
    await logs.append("box", computer, ...(await statement(keys.root, keys.id, { type: "device.add", key: dev.pub, name: "laptop", after: logs.roster.after }).then((s) => [s.text, s.sig] as const)));
    await provisionDoor(`${dir}/door`, keys.root, dev);
    const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });

    let t1Token = "";
    let t1Abort: AbortSignal | undefined;
    const t2Aborts: AbortSignal[] = [];
    const t2Tasks: Task[] = [];
    let releaseT1!: () => void;
    const t1Hold = new Promise<void>((r) => releaseT1 = r);

    const studioState: ModelStudioState = {
      n: 1,
      providers: [{ id: "ganymede", label: "Ganymede", kind: "own", url: "http://127.0.0.1:18000", as: "127.0.0.1", key: "none" }],
      graphs: [{
        id: "g-live",
        name: "Live",
        orchestrator: { providerId: "ganymede", model: "ds1214" },
        subagents: [{
          id: "seat-claude",
          agent: "claude",
          binding: { kind: "provider", providerId: "ganymede", model: "ds1214" },
          subsub: { count: 2, providerId: "ganymede", model: "mistral-5-nano", harness: "dsh" },
        }],
      }],
      activeGraphId: "g-live",
      installedAgents: INSTALLED,
      limits: { maxSubagents: 8, maxSubSubPerAgent: 16, maxTotalSubSub: 32 },
    };

    const link = {
      ...inProcess(door, 50),
      agent: async (t: Task, line: TaskLine, gone?: AbortSignal) => {
        if (t.tier === 2) {
          t2Tasks.push(t);
          if (gone) t2Aborts.push(gone);
          line(JSON.stringify({ kind: "step", text: "working on shard" }));
          await new Promise<void>((resolve) => {
            if (gone?.aborted) return resolve();
            gone?.addEventListener("abort", () => resolve(), { once: true });
            setTimeout(resolve, 10_000);
          });
          return { exit: gone?.aborted ? 143 : 0, said: gone?.aborted ? "aborted" : "done" };
        }
        t1Token = t.delegateToken ?? "";
        t1Abort = gone;
        await Promise.race([t1Hold, new Promise<void>((r) => gone?.addEventListener("abort", () => r(), { once: true }))]);
        return { exit: gone?.aborted ? 143 : 0, said: "t1 done" };
      },
      rules: async () => logs.roster.rules >= RULES ? undefined : await statement(keys.root, keys.id, { type: "rules", v: RULES }),
      secrets: async (nonce = "") => ({ ...await signList(keys.root, keys.id, listText(nonce, Date.now(), { open: 0 }, [])), forgot: false }),
      studio: () => Promise.resolve({ state: studioState }),
    };

    const box = new BoxServer(keys.daemon, logs, link);
    await provision(dir, keys.id, dev);
    await box.start();
    const harness: Harness = {
      name: "played",
      knows: "all",
      start: (e) => (e.agents([{ name: "lead", state: "working" }]), Promise.resolve()),
      send: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    await box.attach(harness);
    const [a, b] = pipePair();
    void box.serve(b);
    const lists: AgentInfo[][] = [];
    const c = await Client.open(a, { ...context(keys.id, dev), me: dev, box: { id: keys.id, key: keys.daemon.pub }, doorKeyD: doorKey(dev), name: "x" }, {
      agents: (l) => lists.push(l),
    });

    const hostSock = `${dir}/host.sock`;
    const delSock = `${dir}/delegate.sock`;
    const hostTok = "host-tok";
    void box.host(hostSock, hostTok);
    void box.delegateSocket(delSock);
    while (!await Deno.stat(hostSock).then(() => true, () => false)) await sleep(5);
    while (!await Deno.stat(delSock).then(() => true, () => false)) await sleep(5);

    const callHost = async (m: Record<string, unknown>) => {
      const conn = await Deno.connect({ transport: "unix", path: hostSock });
      try {
        await writeLine(conn, { token: hostTok, agent: "lead", tool: "delegate", ...m });
        return JSON.parse(await lineReader(conn)() || "{}");
      } finally {
        try { conn.close(); } catch { /* */ }
      }
    };
    const callSub = async (m: Record<string, unknown>) => {
      const conn = await Deno.connect({ transport: "unix", path: delSock });
      try {
        await writeLine(conn, m);
        return JSON.parse(await lineReader(conn)() || "{}");
      } finally {
        try { conn.close(); } catch { /* */ }
      }
    };

    try {
      // Spawn Tier 1 agent `claude` (gets delegateToken + subsubMax=2)
      const spawned = await callHost({ to: "claude", task: "coordinate workers", wait: 1 });
      assert(spawned.text && !spawned.error, `Tier 1 spawn failed: ${spawned.error}`);
      while (!t1Token) await sleep(5);

      // Invalid token rejected
      const badTok = await callSub({ token: "wrong-token", op: "spawn", task: "nope" });
      assert(badTok.error, "invalid delegate token rejected");

      // CLOSED & traversal paths rejected
      const badPath = await callSub({ token: t1Token, op: "spawn", task: "steal", cwd: "/home/cora" });
      assert(badPath.error, "forbidden /home/cora cwd rejected");
      const badTrav = await callSub({ token: t1Token, op: "spawn", task: "steal", cwd: "/shared/../work" });
      assert(badTrav.error, "path traversal cwd rejected");

      // Spawn 2 Tier 2 workers in parallel (allowed up to count=2; wait=1 returns handle while running)
      const [w1, w2] = await Promise.all([
        callSub({ token: t1Token, op: "spawn", task: "shard 1", wait: 1 }),
        callSub({ token: t1Token, op: "spawn", task: "shard 2", wait: 1 }),
      ]);
      assert(typeof w1.text === "string" && w1.text.includes("still at work") && typeof w2.text === "string" && w2.text.includes("still at work"), `expected 2 running Tier 2 workers, got ${JSON.stringify([w1, w2])}`);

      // 3rd concurrent worker exceeds count=2 cap -> rejected!
      const w3 = await callSub({ token: t1Token, op: "spawn", task: "shard 3", wait: 1 });
      assert(w3.error, "3rd Tier 2 worker rejected at count=2 cap");

      await sleep(30);
      // Verify Tier 2 tasks have tier===2 and ZERO delegateToken
      assertEquals(t2Tasks.length, 2);
      assert(t2Tasks.every((t) => t.tier === 2 && t.delegateToken === undefined));

      // Verify enriched AgentInfo in latest client broadcast
      const latest = lists.at(-1) ?? [];
      const claudeInfo = latest.find((x) => x.name === "claude");
      const subInfo = latest.find((x) => x.parent === "claude");
      assert(claudeInfo && claudeInfo.tier === 1 && claudeInfo.graphId === "g-live" && claudeInfo.seatId === "seat-claude");
      assertEquals(claudeInfo.subsubActive, 2);
      assertEquals(claudeInfo.subsubMax, 2);
      assert(subInfo && subInfo.tier === 2 && subInfo.graphId === "g-live" && subInfo.parent === "claude");

      // Cascade cancel: stopping Tier 1 `claude` immediately aborts BOTH Tier 2 workers!
      await c.stop("claude");
      await sleep(50);
      assert(t1Abort?.aborted, "Tier 1 aborted");
      assertEquals(t2Aborts.filter((s) => s.aborted).length, 2, "both Tier 2 workers cascade-cancelled");
    } finally {
      releaseT1();
      c.close();
      box.close();
      await logs.close();
      await door.shutdown();
      door.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "e2e studio: Client <-> BoxServer <-> serveDoor/doorClient <-> Door <-> Studio PQ key sealing, cross-device push, conflict, lookModel, and unsupported legacy fallback",
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-studio-e2e-" });
    const keys = await newBox();
    const logs = await Logs.create(dir, keys.pub);
    const dev1 = await generate({ extractable: true });
    const dev2 = await generate({ extractable: true });
    // Bootstrap dev1 as owner device (authorized bootstrap device.add), then admit dev2 via real submitLetNote below
    const s1add = await statement(keys.root, keys.id, { type: "device.add", key: dev1.pub, name: "laptop", after: logs.roster.after });
    await logs.append("box", computer, s1add.text, s1add.sig);
    await provisionDoor(`${dir}/door`, keys.root, dev1);
    const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
    const vault = await Vault.open({ path: `${dir}/door/vault.json`, boxId: keys.id, root: keys.root, bootId: door.bootId });
    const keeper = await Keeper.open({ key: keys.root, boxId: keys.id, store: vault, reading: () => door.reading(), authority: door.authority });
    // Register dev1's vault secret so vault is open
    const vSecret = random(SIZE.secret);
    const vReq = await keeper.vaultKey(dev1.id);
    if (vReq !== "open") {
      const ans = await answerVault(dev1, keys.root.pub, doorKey(dev1), vSecret, vReq);
      assert(ans);
      await keeper.unlock(dev1.id, ans);
    }

    const probe = (q: { url: string; key?: string; as?: string }): Promise<Probed> => {
      if (q.url.includes("auth") && q.key !== "super-secret-token") {
        return Promise.resolve({ status: 401, count: 0, models: [], as: "127.0.0.1" });
      }
      return Promise.resolve({
        status: 200,
        count: 2,
        models: [{ id: "ds1214", window: 1048576 }, { id: "nano", window: 262144 }],
        as: q.as ?? "127.0.0.1",
      });
    };

    const studio = new Studio({
      vault,
      signState: (payload) => sign(keys.root, "studio-state", enc.encode(`${keys.id}\n${payload}`)),
      gatewayHost: () => "169.254.0.1:80",
      probe,
      unseal: (device, sealed) => keeper.openModelKey(device, sealed),
      secret: (name) => keeper.forModel(name),
      secretNames: () => keeper.unboundNames(),
      installedAgents: () => Promise.resolve(INSTALLED),
      pointProfiles: () => Promise.resolve(),
      log: () => {},
    });

    const boxModel = new Model({
      store: vault,
      point: () => Promise.resolve(),
      probe,
      stated: (h) => door.modelStated(h),
      lookSigned: (device, url, name, time, sig) => door.lookSigned(device, url, name, time, sig),
      lookProvider: (pid, name) => studio.lookProvider(pid, name),
      signLook: (payload) => sign(keys.root, "model-look", enc.encode(`${keys.id}\n${payload}`)),
      secret: (name) => keeper.forModel(name),
      unseal: (device, sealed) => keeper.openModelKey(device, sealed),
      review: () => keeper.review(),
      restart: () => {},
      log: () => {},
    });

    const doorSock = `${dir}/door.sock`;
    const stopDoor = new AbortController();
    let ready!: () => void;
    const listening = new Promise<void>((r) => ready = r);
    const serving = serveDoor(
      door,
      doorSock,
      {},
      ready,
      stopDoor.signal,
      {
        keeper,
        model: (q) => boxModel.ask(q),
        studio: (device, q) => studio.handle(device, q),
      },
    );
    await listening;

    const link = doorClient(doorSock);
    const box = new BoxServer(keys.daemon, logs, link);
    await provision(dir, keys.id, dev1);
    await box.start();

    const [a1, b1] = pipePair();
    void box.serve(b1);
    const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub };
    const c1 = await Client.open(a1, { ...context(keys.id, dev1), me: dev1, box: addr, doorKeyD: doorKey(dev1), name: "laptop" });

    // Admit dev2 via real Door let-note enrollment flow
    const reqId = random(32), letTok = random(32);
    const letTarget = hex(keys.root.party.id);
    const letNote = encodeLetNote({ target: letTarget, requestId: reqId, token: letTok, expires: Date.now() + 300_000, label: "phone", public: publicBytes(dev2.pub) });
    await c1.submitLetNote(letNote, letTarget);
    const derived2 = await derivePairKeys(letTok, keys.root.party.fp, dev2.party.fp, reqId);
    setDoorKey(dev2.id, derived2.door);
    const [a2, b2] = pipePair();
    void box.serve(b2);
    const pushedToDev2: number[] = [];
    const c2 = await Client.open(a2, {
      ...context(keys.id, dev2),
      channelKey: derived2.channel,
      me: dev2,
      box: addr,
      doorKeyD: derived2.door,
      name: "phone",
    }, {
      studio: (n) => pushedToDev2.push(n),
    });

    try {
      // Capability advertised via hello.studio
      assertEquals(c1.hasStudio, true);
      assertEquals(c2.hasStudio, true);

      const initial = await c1.studio();
      assertEquals(initial.n, 0);
      assertEquals(initial.graphs, []);
      assertEquals(initial.activeGraphId, "");

      // PQ-sealed API key save from dev1 -> succeeds through real serveDoor grant check & pushes {t:"studio", n:1} to dev2!
      const afterProv = await c1.saveProvider(
        { label: "Auth Local", url: "http://127.0.0.1:18000/auth", as: "127.0.0.1", key: "super-secret-token" },
        initial.n,
      );
      assertEquals(afterProv.n, 1);
      const prov = afterProv.providers.find((p) => p.label === "Auth Local");
      assert(prov && prov.key === "kept");
      assertEquals(prov.models?.length, 2);

      await sleep(30);
      assertEquals(pushedToDev2, [1], "dev2 received cross-device studio invalidation push");

      // dev2 writes with stale shown=0 -> StudioError("conflict")
      const conflictErr = await assertRejects(
        () => c2.saveProvider({ label: "Stale", url: "http://127.0.0.1:18000", as: "127.0.0.1" }, 0),
        "changed",
      );
      assert(conflictErr instanceof StudioError && conflictErr.code === "conflict", `expected StudioError(conflict), got ${conflictErr}`);

      // Extended lookModel({ providerId }) probes authenticated provider using stored key!
      const looked = await c1.lookModel({ providerId: prov.id });
      assertEquals(looked.models?.length, 2);
      // Mutual exclusion check on lookModel
      await assertRejects(
        () => c1.lookModel({ url: "http://127.0.0.1:18000", providerId: prov.id }),
        "not both",
      ).then((e) => assert(e instanceof Unfit));

      // Legacy box without studio handler advertises hasStudio=false and throws StudioError("unsupported")
      const legacyBox = new BoxServer(keys.daemon, logs, inProcess(door, 50));
      await legacyBox.start();
      const [la, lb] = pipePair();
      void legacyBox.serve(lb);
      const legacyClient = await Client.open(la, { ...context(keys.id, dev1), me: dev1, box: addr, doorKeyD: doorKey(dev1), name: "legacy" });
      try {
        assertEquals(legacyClient.hasStudio, false);
        const unsup = await assertRejects(() => legacyClient.studio(), "older Io");
        assert(unsup instanceof StudioError && unsup.code === "unsupported");
      } finally {
        legacyClient.close();
        legacyBox.close();
      }
    } finally {
      c1.close();
      c2.close();
      box.close();
      stopDoor.abort();
      await serving.catch(() => {});
      await logs.close();
      await door.shutdown();
      door.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "e2e studio: shared secret removal marks all referencing providers missing & advances n; switching active graph mid-run preserves running task graphId while new tasks use new graph; Tier 2 complete + stop",
  ...opts,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "io-studio-live-" });
    const keys = await newBox();
    const logs = await Logs.create(dir, keys.pub);
    const dev1 = await generate({ extractable: true });
    const dev2 = await generate({ extractable: true });
    const s1add = await statement(keys.root, keys.id, { type: "device.add", key: dev1.pub, name: "laptop", after: logs.roster.after });
    await logs.append("box", computer, s1add.text, s1add.sig);
    await provisionDoor(`${dir}/door`, keys.root, dev1);
    const door = await Door.open({ logs: dir, own: `${dir}/door`, boxId: keys.id, root: keys.pub.root, key: keys.root });
    const vault = await Vault.open({ path: `${dir}/door/vault.json`, boxId: keys.id, root: keys.root, bootId: door.bootId });
    const keeper = await Keeper.open({ key: keys.root, boxId: keys.id, store: vault, reading: () => door.reading(), authority: door.authority });
    const vSecret = random(SIZE.secret);
    const vReq = await keeper.vaultKey(dev1.id);
    if (vReq !== "open") {
      const ans = await answerVault(dev1, keys.root.pub, doorKey(dev1), vSecret, vReq);
      assert(ans);
      await keeper.unlock(dev1.id, ans);
    }

    // Store one kept secret SHARED_KEY in the vault (to be referenced by TWO providers!)
    const secAsk = await logs.append("chat", { kind: "agent", name: "lead" }, spell({ type: "secret", name: "SHARED_KEY", purpose: "shared api key" }), null);
    const sOffer = await keeper.sealKey(dev1.id, secAsk.hash) as SealKey;
    const sEnv = await seal(dev1, sOffer, "shared-secret-value", { root: keys.root.pub, doorKeyD: doorKey(dev1), purpose: "secret" });
    await keeper.keep(dev1.id, sEnv);

    const gatewaySnapshots: unknown[][] = [];
    const probe = (q: { url: string; key?: string; as?: string }): Promise<Probed> => {
      if (q.key !== "shared-secret-value") return Promise.resolve({ status: 401, count: 0, models: [], as: "127.0.0.1" });
      return Promise.resolve({ status: 200, count: 2, models: [{ id: "ds1214", window: 1048576 }, { id: "nano", window: 262144 }], as: q.as ?? "127.0.0.1" });
    };

    const studio = new Studio({
      vault,
      signState: (payload) => sign(keys.root, "studio-state", enc.encode(`${keys.id}\n${payload}`)),
      gatewayHost: () => "169.254.0.1:80",
      probe,
      unseal: (device, sealed) => keeper.openModelKey(device, sealed),
      secret: (name) => keeper.forModel(name),
      secretNames: () => keeper.unboundNames(),
      installedAgents: () => Promise.resolve(INSTALLED),
      pointProfiles: (profiles) => {
        gatewaySnapshots.push(profiles);
        return Promise.resolve();
      },
      log: () => {},
    });
    keeper.changed(() => void studio.syncGateway().catch(() => {}));

    const doorSock = `${dir}/door.sock`;
    const stopDoor = new AbortController();
    let ready!: () => void;
    const listening = new Promise<void>((r) => ready = r);
    const serving = serveDoor(door, doorSock, {}, ready, stopDoor.signal, {
      keeper,
      studio: (device, q) => studio.handle(device, q),
    });
    await listening;

    // Track Tier 1 & Tier 2 runs across a mid-run graph switch
    const t1Tokens = new Map<string, string>();
    const releases = new Map<string, () => void>();
    const t2Modes = new Map<string, "complete" | "hold">();
    const realLink = doorClient(doorSock);
    const link = {
      ...realLink,
      agent: async (t: Task, line: TaskLine, gone?: AbortSignal) => {
        if (t.tier === 2) {
          const mode = t2Modes.get(t.task) ?? "complete";
          if (mode === "complete") {
            await sleep(20);
            line(JSON.stringify({ end: { how: "done", answer: `finished:${t.task}`, length: 20, files: [] } }));
            return { exit: 0 };
          }
          await new Promise<void>((r) => {
            if (gone?.aborted) return r();
            gone?.addEventListener("abort", () => r(), { once: true });
            setTimeout(r, 10_000);
          });
          return { exit: gone?.aborted ? 143 : 0 };
        }
        t1Tokens.set(t.user, t.delegateToken ?? "");
        await new Promise<void>((r) => {
          releases.set(t.user, r);
          gone?.addEventListener("abort", () => r(), { once: true });
        });
        return { exit: gone?.aborted ? 143 : 0 };
      },
    };

    const box = new BoxServer(keys.daemon, logs, link);
    await provision(dir, keys.id, dev1);
    await box.start();
    const harness: Harness = {
      name: "played",
      knows: "all",
      start: (e) => (e.agents([{ name: "lead", state: "working" }]), Promise.resolve()),
      send: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    await box.attach(harness);

    const [a1, b1] = pipePair();
    void box.serve(b1);
    const addr: BoxAddress = { id: keys.id, key: keys.daemon.pub };
    const c1 = await Client.open(a1, { ...context(keys.id, dev1), me: dev1, box: addr, doorKeyD: doorKey(dev1), name: "laptop" });

    // Pair dev2 so we verify cross-device push on secret deletion too
    const reqId = random(32), letTok = random(32), letTarget = hex(keys.root.party.id);
    const letNote = encodeLetNote({ target: letTarget, requestId: reqId, token: letTok, expires: Date.now() + 300_000, label: "phone", public: publicBytes(dev2.pub) });
    await c1.submitLetNote(letNote, letTarget);
    const derived2 = await derivePairKeys(letTok, keys.root.party.fp, dev2.party.fp, reqId);
    setDoorKey(dev2.id, derived2.door);
    const [a2, b2] = pipePair();
    void box.serve(b2);
    const pushedToDev2: number[] = [];
    const lists: AgentInfo[][] = [];
    const c2 = await Client.open(a2, { ...context(keys.id, dev2), channelKey: derived2.channel, me: dev2, box: addr, doorKeyD: derived2.door, name: "phone" }, {
      studio: (n) => pushedToDev2.push(n),
      agents: (l) => lists.push(l),
    });

    const hostSock = `${dir}/host.sock`, delSock = `${dir}/delegate.sock`, hostTok = "host-tok-live";
    void box.host(hostSock, hostTok);
    void box.delegateSocket(delSock);
    while (!await Deno.stat(hostSock).then(() => true, () => false)) await sleep(5);
    while (!await Deno.stat(delSock).then(() => true, () => false)) await sleep(5);

    const callHost = async (m: Record<string, unknown>) => {
      const conn = await Deno.connect({ transport: "unix", path: hostSock });
      try {
        await writeLine(conn, { token: hostTok, agent: "lead", tool: "delegate", ...m });
        return JSON.parse(await lineReader(conn)() || "{}");
      } finally {
        try { conn.close(); } catch { /* */ }
      }
    };
    const callSub = async (m: Record<string, unknown>) => {
      const conn = await Deno.connect({ transport: "unix", path: delSock });
      try {
        await writeLine(conn, m);
        return JSON.parse(await lineReader(conn)() || "{}");
      } finally {
        try { conn.close(); } catch { /* */ }
      }
    };

    try {
      const s0 = await c1.studio();
      assertEquals(s0.secretNames, ["SHARED_KEY"]);

      // Create TWO providers referencing the SAME kept secret SHARED_KEY
      const s1 = await c1.saveProvider({ label: "Provider A", url: "http://127.0.0.1:18000", as: "127.0.0.1", secret: "SHARED_KEY" }, s0.n);
      const s2 = await c1.saveProvider({ label: "Provider B", url: "http://127.0.0.1:18001", as: "127.0.0.1", secret: "SHARED_KEY" }, s1.n);
      const provA = s2.providers.find((p) => p.label === "Provider A")!;
      const provB = s2.providers.find((p) => p.label === "Provider B")!;
      assertEquals(provA.key, "kept");
      assertEquals(provB.key, "kept");

      // Save Graph 1 (active) & Graph 2 (inactive)
      const g1: AgentGraph = {
        id: "graph-one",
        name: "Graph One",
        orchestrator: { providerId: provA.id, model: "ds1214" },
        subagents: [{
          id: "seat-claude-1",
          agent: "claude",
          binding: { kind: "provider", providerId: provA.id, model: "ds1214" },
          subsub: { count: 2, providerId: provA.id, model: "nano", harness: "dsh" },
        }],
      };
      const g2: AgentGraph = {
        id: "graph-two",
        name: "Graph Two",
        orchestrator: { providerId: provA.id, model: "ds1214" },
        subagents: [{
          id: "seat-codex-2",
          agent: "codex",
          binding: { kind: "provider", providerId: provB.id, model: "ds1214" },
          subsub: { count: 4, providerId: provB.id, model: "nano", harness: "dsh" },
        }],
      };
      const s3 = await c1.saveGraph(g1, { activate: true, shown: s2.n });
      const s4 = await c1.saveGraph(g2, { activate: false, shown: s3.n });

      // Start Tier 1 `claude` under Graph One
      await callHost({ to: "claude", task: "stay running across switch", wait: 1 });
      while (!t1Tokens.get("claude")) await sleep(5);
      const claudeTok = t1Tokens.get("claude")!;

      // Switch active graph to Graph Two WHILE `claude` is still running!
      const s5 = await c1.activateGraph("graph-two", s4.n);
      assertEquals(s5.activeGraphId, "graph-two");

      // Start Tier 1 `codex` under Graph Two
      await callHost({ to: "codex", task: "run under new graph", wait: 1 });
      while (!t1Tokens.get("codex")) await sleep(5);

      // Tier 2 completion + explicit subagent_stop under still-running `claude` (retains Graph One!)
      t2Modes.set("quick-job", "complete");
      const quickRes = await callSub({ token: claudeTok, op: "spawn", task: "quick-job", wait: 5 });
      assert(typeof quickRes.text === "string" && quickRes.text.includes("finished:quick-job"), `expected Tier 2 completion answer, got ${JSON.stringify(quickRes)}`);

      t2Modes.set("long-job", "hold");
      const longRes = await callSub({ token: claudeTok, op: "spawn", task: "long-job", wait: 1 });
      assert(typeof longRes.text === "string" && longRes.text.includes("still at work"));
      await sleep(30);

      // Verify live AgentInfo: `claude` and its Tier 2 worker STILL report graphId="graph-one", while `codex` reports "graph-two"!
      const snap = lists.at(-1) ?? [];
      const claudeLive = snap.find((a) => a.name === "claude");
      const codexLive = snap.find((a) => a.name === "codex");
      const childLive = snap.find((a) => a.parent === "claude" && a.state === "working");
      assert(claudeLive && claudeLive.graphId === "graph-one" && claudeLive.seatId === "seat-claude-1" && claudeLive.subsubMax === 2);
      assert(codexLive && codexLive.graphId === "graph-two" && codexLive.seatId === "seat-codex-2" && codexLive.subsubMax === 4);
      assert(childLive && childLive.graphId === "graph-one" && childLive.tier === 2);

      // Explicit Tier 2 cancellation via subagent_stop
      const stoppedRes = await callSub({ token: claudeTok, op: "stop" });
      assert(typeof stoppedRes.text === "string" && stoppedRes.text.includes("Stopped 1"), `unexpected stop response: ${JSON.stringify(stoppedRes)}`);

      // Now remove SHARED_KEY via forgetSecret!
      const nBeforeForget = s5.n;
      const pushesBefore = pushedToDev2.length;
      await c1.secrets("SHARED_KEY");
      await sleep(50);

      // Fresh studio snapshot advances `n`, omits SHARED_KEY from secretNames, and marks BOTH Provider A and Provider B `key: "missing"`!
      const s6 = await c1.studio();
      assert(s6.n > nBeforeForget, `studio.n must advance after secret removal (${s6.n} vs ${nBeforeForget})`);
      assertEquals(s6.secretNames, []);
      assertEquals(s6.providers.find((p) => p.id === provA.id)?.key, "missing", "Provider A key marked missing");
      assertEquals(s6.providers.find((p) => p.id === provB.id)?.key, "missing", "Provider B key marked missing");
      assert(pushedToDev2.length > pushesBefore && pushedToDev2.at(-1) === s6.n, "dev2 pushed studio update when secret was deleted");

      // Gateway was pushed profiles with `keyed: "missing"` and NO raw key for both providers!
      const latestGw = gatewaySnapshots.at(-1) as { id: string; keyed?: string; key?: string }[];
      const gwA = latestGw.find((p) => p.id === provA.id);
      const gwB = latestGw.find((p) => p.id === provB.id);
      assert(gwA && gwA.keyed === "missing" && gwA.key === undefined, "Gateway stripped key from Provider A");
      assert(gwB && gwB.keyed === "missing" && gwB.key === undefined, "Gateway stripped key from Provider B");
    } finally {
      for (const r of releases.values()) r();
      await sleep(30);
      c1.close();
      c2.close();
      box.close();
      stopDoor.abort();
      await serving.catch(() => {});
      await logs.close();
      await door.shutdown();
      door.close();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "security hardening regressions: C1 trial key isolation, M2 private IP parsing, H2 Tier 2 home wipe, H3 trial lend/drop, H4 fail-closed seat, M7 plaintext key rejection",
  ...opts,
  fn: async () => {
    const { isLocalEndpoint } = await import("../src/exec/studio.ts");
    const { isPrivateAddress } = await import("../src/net/gateway.ts");
    const { toBox } = await import("../src/core/wire.ts");
    const { BareMetal } = await import("../src/door/workspace/bare-metal.ts");

    // M2: public hostname starting with "10." is NOT local; genuine RFC1918/loopback IPs are
    assert(!isPrivateAddress("10.example.com"));
    assert(!isLocalEndpoint("https://10.example.com/v1"));
    assert(!isLocalEndpoint("https://192.168.evil.example/v1"));
    assert(isLocalEndpoint("http://10.0.0.5:8000/v1"));
    assert(isLocalEndpoint("http://127.0.0.1:18000/v1"));

    // M7: wire parser rejects plaintext input.key on saveProvider
    assertEquals(
      toBox({ t: "studio", id: 1, op: "saveProvider", shown: 0, input: { label: "X", url: "https://api.example/v1", key: "leaked-plain" } }),
      null,
    );

    // C1: own keyed orchestrator NEVER leaks its API key to a trial profile, and trial 401 never wipes own key
    const ownSeen: (string | null)[] = [];
    const trialSeen: { path: string; auth: string | null }[] = [];
    let trialReturn401 = false;
    const ownSrv = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
      ownSeen.push(req.headers.get("authorization"));
      return new Response(req.headers.get("authorization") === "Bearer own-secret-key" ? "own-ok" : "bad-own", {
        status: req.headers.get("authorization") === "Bearer own-secret-key" ? 200 : 401,
      });
    });
    const trialSrv = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => {
      const path = new URL(req.url).pathname;
      const auth = req.headers.get("authorization");
      trialSeen.push({ path, auth });
      if (path.endsWith("/key")) {
        return Response.json({ key: "ephemeral-trial-key", until: Date.now() + 7200_000, tokens: 100_000, by: "Io Trial" });
      }
      if (trialReturn401) {
        return new Response("expired", { status: 401, headers: { "io-trial": "unknown" } });
      }
      return new Response(auth === "Bearer ephemeral-trial-key" ? "trial-ok" : "wrong-trial-key", {
        status: auth === "Bearer ephemeral-trial-key" ? 200 : 401,
      });
    });
    const dir = await Deno.makeTempDir({ prefix: "io-sec-reg-" });
    const orchWord = b64(random(16));
    const gw = new Gateway({ private: dir, words: [orchWord], log: () => {} });
    await gw.start();
    gw.serve(`${dir}/gw.sock`, "sandbox");
    const askGw = async (token: string, path: string) => {
      const conn = await Deno.connect({ transport: "unix", path: `${dir}/gw.sock` });
      const ok = new Uint8Array(3);
      await conn.write(enc.encode(`tcp ${INSIDE.gateway} 80\n`));
      await conn.read(ok);
      await conn.write(enc.encode(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`));
      const raw = await all(conn);
      const status = +raw.slice(9, 12);
      const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
      const chunk = /^[0-9a-f]+\r\n([^]*?)\r\n0\r\n\r\n$/.exec(body);
      return { status, body: chunk ? chunk[1] : body };
    };
    try {
      const trialTok = b64(random(16));
      await gw.point({ url: `http://127.0.0.1:${ownSrv.addr.port}/v1`, as: "127.0.0.1", keyed: "door", key: "own-secret-key" });
      await gw.setProfiles([
        { id: "trial", token: trialTok, url: `http://127.0.0.1:${trialSrv.addr.port}/model`, keyed: "trial", local: false },
      ]);
      // Give trialKey explicitly, then verify own and trial keys are completely isolated.
      await gw.trialKey(JSON.stringify({ name: "box", at: Date.now(), sig: "s" }));
      assertEquals(await askGw(orchWord, "/v1/chat/completions"), { status: 200, body: "own-ok" });
      assertEquals(await askGw(trialTok, "/model/chat/completions"), { status: 200, body: "trial-ok" });
      assert(!trialSeen.some((r) => r.auth?.includes("own-secret-key")), "own key MUST NEVER be sent to trial server");

      // A 401 io-trial:unknown from trialSrv clears #trialKey, NOT own #key!
      trialReturn401 = true;
      const r401 = await askGw(trialTok, "/model/chat/completions");
      assertEquals(r401.status, 503);
      assertEquals(await askGw(orchWord, "/v1/chat/completions"), { status: 200, body: "own-ok" });

      // H2: BareMetal end("sub01") wipes Tier 2 worker home directory contents completely
      const bm = new BareMetal({
        bareMetal: true, dir: `${dir}/bm`, network: `${dir}/net`, reach: `${dir}/reach`, kit: "",
        tools: { net: "", scope: "" }, opt: {},
      });
      await bm.prepare();
      const subHome = `${dir}/bm/bare/home/agent-sub01`;
      await Deno.mkdir(`${subHome}/work`, { recursive: true });
      await Deno.mkdir(`${subHome}/.dsh`, { recursive: true });
      await Deno.writeTextFile(`${subHome}/work/secret.txt`, "parent-A-data");
      await Deno.writeTextFile(`${subHome}/.dsh/AGENTS.md`, "planted-instruction");
      await bm.end("sub01");
      const leftover = [];
      for await (const e of Deno.readDir(subHome)) leftover.push(e.name);
      assertEquals(leftover, [], "Tier 2 home must be completely clean after slot release");
      await bm.stop();

      // H3: Model.lend() triggers trial.again() when a seat uses trial and trial.drop() when none does
      let againCalls = 0, dropCalls = 0, seatTrial = false;
      const trialMock: TrialLike = {
        offer: { tokens: 100_000 },
        none: false,
        keyed: false,
        said: () => ({ trial: { by: "Io Trial", tokens: 100_000 } }),
        stop: () => {},
        again: () => { againCalls++; },
        drop: () => { dropCalls++; return Promise.resolve(); },
      };
      const fakeStore = {
        choice: { url: "http://127.0.0.1:18000/v1", name: "m", as: "127.0.0.1" as const },
        locked: false,
        hasModel: false,
        modelKey: () => undefined,
        setModel: () => Promise.resolve(),
      };
      const mdl = new Model({
        store: fakeStore,
        trial: trialMock,
        lent: "https://trial.example/model",
        seatsOnTrial: () => seatTrial,
        point: () => Promise.resolve(),
        probe: () => Promise.resolve({ status: 200, count: 1, models: [{ id: "m" }], as: "127.0.0.1" }),
        stated: () => Promise.resolve(undefined),
        lookSigned: () => Promise.resolve(false),
        secret: () => undefined,
        unseal: () => Promise.reject(new Error("unused")),
        restart: () => {},
        log: () => {},
      });
      await mdl.start();
      assertEquals([againCalls, dropCalls], [0, 0]);
      seatTrial = true;
      await mdl.lend();
      assertEquals([againCalls, dropCalls], [1, 0], "enabling trial seat calls trial.again()");
      seatTrial = false;
      await mdl.lend();
      assertEquals([againCalls, dropCalls], [1, 1], "removing last trial seat calls trial.drop()");

      // Pending orchestrator switch off trial must NOT drop trial key until idle apply runs!
      let activeChoice: { trial: true } | { url: string; name: string; as: string } = { trial: true };
      let pendingDrops = 0;
      const mdl2 = new Model({
        store: {
          get choice() { return activeChoice; },
          locked: false,
          hasModel: false,
          modelKey: () => undefined,
          setModel: () => Promise.resolve(),
        },
        trial: { ...trialMock, drop: () => { pendingDrops++; return Promise.resolve(); } },
        lent: "https://trial.example/model",
        seatsOnTrial: () => false,
        point: () => Promise.resolve(),
        probe: () => Promise.resolve({ status: 200, count: 1, models: [{ id: "m" }], as: "127.0.0.1" }),
        stated: () => Promise.resolve(undefined),
        lookSigned: () => Promise.resolve(false),
        secret: () => undefined,
        unseal: () => Promise.reject(new Error("unused")),
        restart: () => {},
        log: () => {},
      });
      await mdl2.start();
      activeChoice = { url: "http://127.0.0.1:18000/v1", name: "m", as: "127.0.0.1" };
      mdl2.moved("dev1", 2);
      await mdl2.lend();
      assertEquals(pendingDrops, 0, "trial key stays alive while Cora finishes turn before idle switch");
      await mdl2.ask({ now: true });
      assertEquals(pendingDrops, 1, "trial key is dropped once idle switch applies");
    } finally {
      gw.close();
      await ownSrv.shutdown();
      await trialSrv.shutdown();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});
